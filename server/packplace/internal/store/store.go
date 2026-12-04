// Package store — SQL-хранилище координатора: один код для PostgreSQL и SQLite.
package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"

	"packplace/internal/coord"
)

var ErrNoOrg = coord.Err("auth.forbidden", "reason", "org.notFound")

type SQLStore struct {
	db   *sql.DB
	kind string
	mu   sync.Mutex // SQLite: одно соединение, транзакции по очереди
	// Now — часы для служебных отметок (updated_at); в тестах подменяются тем же
	// источником, что и часы координатора.
	Now func() int64
}

func (s *SQLStore) now() int64 {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now().UnixMilli()
}

func (s *SQLStore) Kind() string { return s.kind }
func (s *SQLStore) Close() error { return s.db.Close() }
func (s *SQLStore) DB() *sql.DB  { return s.db }

// OpenSQLite открывает локальную базу. Одно соединение: SQLite всё равно
// пишет по одному, а так транзакции организации не мешают друг другу и не
// ловят SQLITE_BUSY.
func OpenSQLite(ctx context.Context, path string) (*SQLStore, error) {
	dsn := "file:" + path + "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)"
	if path == ":memory:" {
		dsn = "file::memory:?cache=shared&_pragma=busy_timeout(5000)"
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	s := &SQLStore{db: db, kind: "sqlite"}
	if err := s.migrate(ctx, db, false, ""); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

// OpenPostgres: migrateURL — владелец схемы (создаёт таблицы, роль, политики),
// appURL — роль packplace_app, под которой работает сервер. Если migrateURL
// пуст, миграции не запускаются (схема уже на месте).
func OpenPostgres(ctx context.Context, appURL, migrateURL, appPassword string) (*SQLStore, error) {
	if migrateURL != "" {
		mdb, err := sql.Open("pgx", migrateURL)
		if err != nil {
			return nil, err
		}
		err = (&SQLStore{db: mdb, kind: "postgres"}).migrate(ctx, mdb, true, appPassword)
		mdb.Close()
		if err != nil {
			return nil, fmt.Errorf("миграции: %w", err)
		}
	}
	db, err := sql.Open("pgx", appURL)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(20)
	db.SetConnMaxLifetime(30 * time.Minute)
	s := &SQLStore{db: db, kind: "postgres"}
	if err := s.checkRole(ctx); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

// checkRole: если приложение подключено суперпользователем или ролью с BYPASSRLS,
// RLS молча не работает — лучше не стартовать.
func (s *SQLStore) checkRole(ctx context.Context) error {
	var bad bool
	err := s.db.QueryRowContext(ctx, `SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user`).Scan(&bad)
	if err != nil {
		return err
	}
	if bad {
		return errors.New("роль приложения — суперпользователь или с BYPASSRLS: row-level security не действует; подключайтесь ролью packplace_app")
	}
	return nil
}

func (s *SQLStore) migrate(ctx context.Context, db *sql.DB, pg bool, appPassword string) error {
	stmts := append([]string{}, baseDDL...)
	if pg {
		stmts = append(stmts, pgOnly()...)
	}
	for _, st := range stmts {
		if _, err := db.ExecContext(ctx, st); err != nil {
			return fmt.Errorf("%w\n%s", err, st)
		}
	}
	if pg && appPassword != "" {
		var q string
		if err := db.QueryRowContext(ctx, `SELECT format('ALTER ROLE `+appRole+` PASSWORD %L', $1::text)`, appPassword).Scan(&q); err != nil {
			return err
		}
		if _, err := db.ExecContext(ctx, q); err != nil {
			return err
		}
	}
	return nil
}

var placeholder = regexp.MustCompile(`\$(\d+)`)

// rebind: SQLite понимает нумерованные параметры как ?NNN.
func (s *SQLStore) rebind(q string) string {
	if s.kind == "postgres" {
		return q
	}
	return placeholder.ReplaceAllString(q, "?$1")
}

func (s *SQLStore) begin(ctx context.Context, org string, lock bool) (*sqlTx, func(error) error, error) {
	if s.kind == "sqlite" {
		s.mu.Lock()
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		if s.kind == "sqlite" {
			s.mu.Unlock()
		}
		return nil, nil, err
	}
	finish := func(e error) error {
		if e != nil {
			_ = tx.Rollback()
		} else {
			e = tx.Commit()
		}
		if s.kind == "sqlite" {
			s.mu.Unlock()
		}
		return e
	}
	t := &sqlTx{tx: tx, s: s, org: org, ctx: ctx}
	if s.kind == "postgres" {
		if _, err := tx.ExecContext(ctx, `SELECT set_config('app.org_id', $1, true)`, org); err != nil {
			return nil, nil, finish(err)
		}
	}
	if lock {
		// Строка организации — замок: изменения одной организации идут по очереди.
		res, err := t.exec(`UPDATE organizations SET rev = rev + 1 WHERE id = $1`, org)
		if err != nil {
			return nil, nil, finish(err)
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return nil, nil, finish(ErrNoOrg)
		}
	}
	return t, finish, nil
}

func (s *SQLStore) Update(ctx context.Context, org string, fn func(coord.Tx) error) error {
	t, finish, err := s.begin(ctx, org, true)
	if err != nil {
		return err
	}
	return finish(fn(t))
}

func (s *SQLStore) View(ctx context.Context, org string, fn func(coord.Tx) error) error {
	t, finish, err := s.begin(ctx, org, false)
	if err != nil {
		return err
	}
	e := fn(t)
	// Чтение не меняет данные: откат дешевле фиксации.
	if e == nil {
		e = errRollbackOnly
	}
	if err := finish(e); err != nil && !errors.Is(err, errRollbackOnly) {
		return err
	}
	return nil
}

var errRollbackOnly = errors.New("rollback only")

func (s *SQLStore) CreateOrg(ctx context.Context, o coord.Org, fn func(coord.Tx) error) error {
	t, finish, err := s.begin(ctx, o.ID, false)
	if err != nil {
		return err
	}
	settings, _ := jsonOf(o.Settings)
	counters, _ := jsonOf(o.Counters)
	if _, err := t.exec(`INSERT INTO organizations (id,name,inn,lang,settings,counters,org_key,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
		o.ID, o.Name, o.INN, o.Lang, settings, counters, o.OrgKey, t.s.now()); err != nil {
		return finish(err)
	}
	return finish(fn(t))
}

func (s *SQLStore) ResolveToken(ctx context.Context, hash string) (*coord.TokenInfo, error) {
	q := `SELECT organization_id, role, subject, revoked FROM api_tokens WHERE token_hash = $1`
	if s.kind == "postgres" {
		q = `SELECT organization_id, role, subject, revoked FROM pp_resolve_token($1)`
	}
	if s.kind == "sqlite" {
		s.mu.Lock()
		defer s.mu.Unlock()
	}
	var ti coord.TokenInfo
	var revoked int
	err := s.db.QueryRowContext(ctx, s.rebind(q), hash).Scan(&ti.Org, &ti.Role, &ti.Subject, &revoked)
	ti.Revoked = revoked == 1
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return &ti, err
}

func (s *SQLStore) RegistrationOrg(ctx context.Context, codeHash string) (string, error) {
	q := `SELECT organization_id FROM registration_codes WHERE code_hash = $1`
	if s.kind == "postgres" {
		q = `SELECT pp_registration_org($1)`
	}
	if s.kind == "sqlite" {
		s.mu.Lock()
		defer s.mu.Unlock()
	}
	var org sql.NullString
	err := s.db.QueryRowContext(ctx, s.rebind(q), codeHash).Scan(&org)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return org.String, err
}

func (s *SQLStore) ListOrgs(ctx context.Context) ([]string, error) {
	q := `SELECT id FROM organizations ORDER BY id`
	if s.kind == "postgres" {
		q = `SELECT pp_list_orgs()`
	}
	if s.kind == "sqlite" {
		s.mu.Lock()
		defer s.mu.Unlock()
	}
	rows, err := s.db.QueryContext(ctx, q)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// TouchWorkstation пишет lastSeen без блокировки организации и без события changed.
func (s *SQLStore) TouchWorkstation(ctx context.Context, org, id string, at int64) error {
	t, finish, err := s.begin(ctx, org, false)
	if err != nil {
		return err
	}
	_, err = t.exec(`UPDATE workstations SET last_seen = $3 WHERE organization_id = $1 AND id = $2`, org, id, at)
	return finish(err)
}

func inList(start, n int) string {
	p := make([]string, n)
	for i := range p {
		p[i] = fmt.Sprintf("$%d", start+i)
	}
	return strings.Join(p, ",")
}

var _ coord.Store = (*SQLStore)(nil)
