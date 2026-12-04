package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"packplace/internal/coord"
)

// sqlTx — операции над данными одной организации. Каждый запрос всё равно
// содержит organization_id = $1: в PostgreSQL это не защита (её даёт RLS), а
// рабочий фильтр и индекс; в SQLite — единственная граница, поэтому здесь её
// нельзя забывать.
type sqlTx struct {
	tx  *sql.Tx
	s   *SQLStore
	org string
	ctx context.Context
}

func jsonOf(v any) (string, error) {
	b, err := json.Marshal(v)
	return string(b), err
}

func (t *sqlTx) exec(q string, args ...any) (sql.Result, error) {
	return t.tx.ExecContext(t.ctx, t.s.rebind(q), args...)
}

func (t *sqlTx) rows(q string, args ...any) (*sql.Rows, error) {
	return t.tx.QueryContext(t.ctx, t.s.rebind(q), args...)
}

func (t *sqlTx) row(q string, args ...any) *sql.Row {
	return t.tx.QueryRowContext(t.ctx, t.s.rebind(q), args...)
}

// args добавляет организацию первым параметром.
func (t *sqlTx) a(args ...any) []any { return append([]any{t.org}, args...) }

func b2i(b bool) int {
	if b {
		return 1
	}
	return 0
}

// one читает одну строку; нет строки — (false, nil).
func one(r *sql.Row, dest ...any) (bool, error) {
	err := r.Scan(dest...)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// ---------- организация ----------

func (t *sqlTx) Org() (*coord.Org, error) {
	var o coord.Org
	var settings, counters string
	ok, err := one(t.row(`SELECT id,name,inn,lang,settings,counters,org_key FROM organizations WHERE id = $1`, t.org),
		&o.ID, &o.Name, &o.INN, &o.Lang, &settings, &counters, &o.OrgKey)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, ErrNoOrg
	}
	_ = json.Unmarshal([]byte(settings), &o.Settings)
	_ = json.Unmarshal([]byte(counters), &o.Counters)
	return &o, nil
}

func (t *sqlTx) SaveOrg(o *coord.Org) error {
	settings, _ := jsonOf(o.Settings)
	counters, _ := jsonOf(o.Counters)
	_, err := t.exec(`UPDATE organizations SET name=$2, inn=$3, lang=$4, settings=$5, counters=$6 WHERE id=$1`, t.org, o.Name, o.INN, o.Lang, settings, counters)
	return err
}

// ---------- заказы ----------

const orderCols = `seq, updated_at, data`

func scanOrders(rows *sql.Rows, err error) ([]*coord.Order, error) {
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*coord.Order
	for rows.Next() {
		var seq, upd int64
		var data string
		if err := rows.Scan(&seq, &upd, &data); err != nil {
			return nil, err
		}
		var o coord.Order
		if err := json.Unmarshal([]byte(data), &o); err != nil {
			return nil, err
		}
		o.Seq, o.UpdatedAt = seq, upd
		out = append(out, &o)
	}
	return out, rows.Err()
}

func (t *sqlTx) Order(id string) (*coord.Order, error) {
	os, err := scanOrders(t.rows(`SELECT `+orderCols+` FROM mp_orders WHERE organization_id=$1 AND id=$2`, t.org, id))
	if err != nil || len(os) == 0 {
		return nil, err
	}
	return os[0], nil
}

func (t *sqlTx) OrdersByBarcode(barcode string) ([]*coord.Order, error) {
	return scanOrders(t.rows(`SELECT `+orderCols+` FROM mp_orders WHERE organization_id=$1 AND id IN
		(SELECT order_id FROM mp_order_items WHERE organization_id=$1 AND barcode=$2) ORDER BY seq`, t.org, barcode))
}

func (t *sqlTx) OrdersByStatus(statuses ...string) ([]*coord.Order, error) {
	args := t.a()
	for _, s := range statuses {
		args = append(args, s)
	}
	return scanOrders(t.rows(`SELECT `+orderCols+` FROM mp_orders WHERE organization_id=$1 AND status IN (`+inList(2, len(statuses))+`) ORDER BY seq`, args...))
}

func (t *sqlTx) OrderByStickerCode(code string) (*coord.Order, error) {
	if code == "" {
		return nil, nil
	}
	os, err := scanOrders(t.rows(`SELECT `+orderCols+` FROM mp_orders WHERE organization_id=$1 AND sticker_code=$2 ORDER BY seq LIMIT 1`, t.org, code))
	if err != nil || len(os) == 0 {
		return nil, err
	}
	return os[0], nil
}

func (t *sqlTx) RecentOrders(since int64) ([]*coord.Order, error) {
	return scanOrders(t.rows(`SELECT `+orderCols+` FROM mp_orders WHERE organization_id=$1 AND
		(status NOT IN ('shipped','cancelled') OR updated_at >= $2) ORDER BY seq`, t.org, since))
}

func (t *sqlTx) PutOrder(o *coord.Order) error {
	var seq int64
	exists, err := one(t.row(`SELECT seq FROM mp_orders WHERE organization_id=$1 AND id=$2`, t.org, o.ID), &seq)
	if err != nil {
		return err
	}
	if !exists {
		if err := t.row(`SELECT COALESCE(MAX(seq),0)+1 FROM mp_orders WHERE organization_id=$1`, t.org).Scan(&seq); err != nil {
			return err
		}
	}
	o.Seq = seq
	o.UpdatedAt = t.s.now()
	code := ""
	if o.Sticker != nil {
		code = o.Sticker.Code
	}
	data, err := jsonOf(o)
	if err != nil {
		return err
	}
	if _, err := t.exec(`INSERT INTO mp_orders (organization_id,id,marketplace,external_id,status,lease_id,sticker_code,seq,updated_at,data)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
		ON CONFLICT (organization_id,id) DO UPDATE SET status=excluded.status, lease_id=excluded.lease_id,
		sticker_code=excluded.sticker_code, updated_at=excluded.updated_at, data=excluded.data`,
		t.org, o.ID, o.Marketplace, o.ExternalID, o.Status, string(o.Lease), code, seq, o.UpdatedAt, data); err != nil {
		return err
	}
	if !exists {
		for i, it := range o.Items {
			if _, err := t.exec(`INSERT INTO mp_order_items (organization_id,order_id,pos,barcode,qty) VALUES ($1,$2,$3,$4,$5)`, t.org, o.ID, i, it.Barcode, it.Qty); err != nil {
				return err
			}
		}
	}
	return nil
}

// ---------- аренды ----------

func scanDocs[T any](rows *sql.Rows, err error) ([]*T, error) {
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*T
	for rows.Next() {
		var data string
		if err := rows.Scan(&data); err != nil {
			return nil, err
		}
		v := new(T)
		if err := json.Unmarshal([]byte(data), v); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

func first[T any](list []*T, err error) (*T, error) {
	if err != nil || len(list) == 0 {
		return nil, err
	}
	return list[0], nil
}

func (t *sqlTx) Lease(id string) (*coord.Lease, error) {
	return first(scanDocs[coord.Lease](t.rows(`SELECT data FROM mp_leases WHERE organization_id=$1 AND id=$2`, t.org, id)))
}

func (t *sqlTx) Leases() ([]*coord.Lease, error) {
	return scanDocs[coord.Lease](t.rows(`SELECT data FROM mp_leases WHERE organization_id=$1 ORDER BY id`, t.org))
}

func (t *sqlTx) LeaseByInstance(ws, instance string) (*coord.Lease, error) {
	return first(scanDocs[coord.Lease](t.rows(`SELECT data FROM mp_leases WHERE organization_id=$1 AND workstation_id=$2 AND instance_id=$3`, t.org, ws, instance)))
}

func (t *sqlTx) PutLease(l *coord.Lease) error {
	data, _ := jsonOf(l)
	_, err := t.exec(`INSERT INTO mp_leases (organization_id,id,order_id,workstation_id,instance_id,expires_at,data) VALUES ($1,$2,$3,$4,$5,$6,$7)
		ON CONFLICT (organization_id,id) DO UPDATE SET instance_id=excluded.instance_id, expires_at=excluded.expires_at, data=excluded.data`,
		t.org, l.ID, l.OrderID, l.Workstation, l.InstanceID, l.ExpiresAt, data)
	return err
}

func (t *sqlTx) DeleteLease(id string) error {
	_, err := t.exec(`DELETE FROM mp_leases WHERE organization_id=$1 AND id=$2`, t.org, id)
	return err
}

// ---------- маркировка ----------

func (t *sqlTx) Marking(id string) (*coord.Marking, error) {
	return first(scanDocs[coord.Marking](t.rows(`SELECT data FROM marking_codes WHERE organization_id=$1 AND id=$2`, t.org, id)))
}

func (t *sqlTx) MarkingByCIS(cis string) ([]*coord.Marking, error) {
	return scanDocs[coord.Marking](t.rows(`SELECT data FROM marking_codes WHERE organization_id=$1 AND cis=$2 ORDER BY at_ms`, t.org, cis))
}

func (t *sqlTx) MarkingByOrder(orderID string) ([]*coord.Marking, error) {
	return scanDocs[coord.Marking](t.rows(`SELECT data FROM marking_codes WHERE organization_id=$1 AND order_id=$2`, t.org, orderID))
}

func (t *sqlTx) MarkingDeferred() ([]*coord.Marking, error) {
	return scanDocs[coord.Marking](t.rows(`SELECT data FROM marking_codes WHERE organization_id=$1 AND chk='deferred' ORDER BY at_ms LIMIT 100`, t.org))
}

func (t *sqlTx) MarkingRecent(since int64) ([]*coord.Marking, error) {
	return scanDocs[coord.Marking](t.rows(`SELECT data FROM marking_codes WHERE organization_id=$1 AND (status IN ('reserved','quarantine') OR at_ms >= $2) ORDER BY at_ms`, t.org, since))
}

func (t *sqlTx) PutMarking(m *coord.Marking) error {
	data, _ := jsonOf(m)
	_, err := t.exec(`INSERT INTO marking_codes (organization_id,id,cis,order_id,status,chk,at_ms,data) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
		ON CONFLICT (organization_id,id) DO UPDATE SET cis=excluded.cis, order_id=excluded.order_id, status=excluded.status,
		chk=excluded.chk, at_ms=excluded.at_ms, data=excluded.data`,
		t.org, m.ID, m.CIS, m.OrderID, m.Status, m.Check, m.At, data)
	return err
}

func (t *sqlTx) DeleteMarking(id string) error {
	_, err := t.exec(`DELETE FROM marking_codes WHERE organization_id=$1 AND id=$2`, t.org, id)
	return err
}

func (t *sqlTx) KizCheck(cis string) (*coord.KizCheck, int64, error) {
	var res string
	var at int64
	ok, err := one(t.row(`SELECT result, at_ms FROM kiz_checks WHERE organization_id=$1 AND cis=$2`, t.org, cis), &res, &at)
	if err != nil || !ok {
		return nil, 0, err
	}
	var c coord.KizCheck
	return &c, at, json.Unmarshal([]byte(res), &c)
}

func (t *sqlTx) PutKizCheck(cis string, c coord.KizCheck, at int64) error {
	res, _ := jsonOf(c)
	_, err := t.exec(`INSERT INTO kiz_checks (organization_id,cis,result,at_ms) VALUES ($1,$2,$3,$4)
		ON CONFLICT (organization_id,cis) DO UPDATE SET result=excluded.result, at_ms=excluded.at_ms`, t.org, cis, res, at)
	return err
}

// ---------- товары ----------

func (t *sqlTx) Product(barcode string) (coord.Product, error) {
	var data string
	ok, err := one(t.row(`SELECT data FROM products WHERE organization_id=$1 AND barcode=$2`, t.org, barcode), &data)
	if err != nil || !ok {
		return nil, err
	}
	var p coord.Product
	return p, json.Unmarshal([]byte(data), &p)
}

func (t *sqlTx) Products() (map[string]coord.Product, error) {
	rows, err := t.rows(`SELECT barcode, data FROM products WHERE organization_id=$1`, t.org)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]coord.Product{}
	for rows.Next() {
		var bc, data string
		if err := rows.Scan(&bc, &data); err != nil {
			return nil, err
		}
		var p coord.Product
		if err := json.Unmarshal([]byte(data), &p); err != nil {
			return nil, err
		}
		out[bc] = p
	}
	return out, rows.Err()
}

func (t *sqlTx) PutProduct(barcode string, p coord.Product) error {
	data, _ := jsonOf(p)
	_, err := t.exec(`INSERT INTO products (organization_id,barcode,data) VALUES ($1,$2,$3)
		ON CONFLICT (organization_id,barcode) DO UPDATE SET data=excluded.data`, t.org, barcode, data)
	return err
}

// ---------- поставки ----------

func (t *sqlTx) Supply(id string) (*coord.Supply, error) {
	return first(scanDocs[coord.Supply](t.rows(`SELECT data FROM mp_supplies WHERE organization_id=$1 AND id=$2`, t.org, id)))
}

func (t *sqlTx) OpenSupply(mp string) (*coord.Supply, error) {
	return first(scanDocs[coord.Supply](t.rows(`SELECT data FROM mp_supplies WHERE organization_id=$1 AND marketplace=$2 AND status='open' ORDER BY id LIMIT 1`, t.org, mp)))
}

func (t *sqlTx) Supplies() ([]*coord.Supply, error) {
	return scanDocs[coord.Supply](t.rows(`SELECT data FROM mp_supplies WHERE organization_id=$1 ORDER BY id`, t.org))
}

func (t *sqlTx) PutSupply(s *coord.Supply) error {
	data, _ := jsonOf(s)
	_, err := t.exec(`INSERT INTO mp_supplies (organization_id,id,marketplace,status,data) VALUES ($1,$2,$3,$4,$5)
		ON CONFLICT (organization_id,id) DO UPDATE SET status=excluded.status, data=excluded.data`, t.org, s.ID, s.Marketplace, s.Status, data)
	return err
}

// ---------- очередь ----------

func (t *sqlTx) Task(key string) (*coord.Task, error) {
	return first(scanDocs[coord.Task](t.rows(`SELECT data FROM outbox WHERE organization_id=$1 AND task_key=$2`, t.org, key)))
}

func (t *sqlTx) Tasks(statuses ...string) ([]*coord.Task, error) {
	if len(statuses) > 0 {
		args := t.a()
		for _, s := range statuses {
			args = append(args, s)
		}
		return scanDocs[coord.Task](t.rows(`SELECT data FROM outbox WHERE organization_id=$1 AND status IN (`+inList(2, len(statuses))+`) ORDER BY created_at, task_key`, args...))
	}
	open, err := scanDocs[coord.Task](t.rows(`SELECT data FROM outbox WHERE organization_id=$1 AND status <> 'completed' ORDER BY created_at, task_key`, t.org))
	if err != nil {
		return nil, err
	}
	done, err := scanDocs[coord.Task](t.rows(`SELECT data FROM outbox WHERE organization_id=$1 AND status = 'completed' ORDER BY updated_at DESC LIMIT 200`, t.org))
	return append(open, done...), err
}

func (t *sqlTx) PutTask(k *coord.Task) error {
	data, _ := jsonOf(k)
	_, err := t.exec(`INSERT INTO outbox (organization_id,task_key,status,next_at,created_at,updated_at,data) VALUES ($1,$2,$3,$4,$5,$6,$7)
		ON CONFLICT (organization_id,task_key) DO UPDATE SET status=excluded.status, next_at=excluded.next_at, updated_at=excluded.updated_at, data=excluded.data`,
		t.org, k.Key, k.Status, k.NextAt, k.CreatedAt, k.UpdatedAt, data)
	return err
}

// ---------- стикеры ----------

func (t *sqlTx) Sticker(orderID string) (*coord.Sticker, error) {
	return first(scanDocs[coord.Sticker](t.rows(`SELECT data FROM mp_labels WHERE organization_id=$1 AND order_id=$2`, t.org, orderID)))
}

func (t *sqlTx) PutSticker(orderID string, s coord.Sticker) error {
	data, _ := jsonOf(s)
	_, err := t.exec(`INSERT INTO mp_labels (organization_id,order_id,code,format,version,data) VALUES ($1,$2,$3,$4,$5,$6)
		ON CONFLICT (organization_id,order_id) DO UPDATE SET code=excluded.code, format=excluded.format, version=excluded.version, data=excluded.data`,
		t.org, orderID, s.Code, s.Format, s.Version, data)
	return err
}

// ---------- рабочие места и люди ----------

func (t *sqlTx) workstations(q string, args ...any) ([]*coord.Workstation, error) {
	rows, err := t.rows(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*coord.Workstation
	for rows.Next() {
		var data string
		var seen int64
		var revoked int
		if err := rows.Scan(&data, &seen, &revoked); err != nil {
			return nil, err
		}
		w := new(coord.Workstation)
		if err := json.Unmarshal([]byte(data), w); err != nil {
			return nil, err
		}
		w.LastSeen, w.Revoked = seen, revoked == 1
		out = append(out, w)
	}
	return out, rows.Err()
}

func (t *sqlTx) Workstation(id string) (*coord.Workstation, error) {
	return first(t.workstations(`SELECT data,last_seen,revoked FROM workstations WHERE organization_id=$1 AND id=$2`, t.org, id))
}

func (t *sqlTx) Workstations() ([]*coord.Workstation, error) {
	return t.workstations(`SELECT data,last_seen,revoked FROM workstations WHERE organization_id=$1 ORDER BY registered_at, id`, t.org)
}

func (t *sqlTx) PutWorkstation(w *coord.Workstation) error {
	data, _ := jsonOf(w)
	_, err := t.exec(`INSERT INTO workstations (organization_id,id,name,registered_at,last_seen,revoked,data) VALUES ($1,$2,$3,$4,$5,$6,$7)
		ON CONFLICT (organization_id,id) DO UPDATE SET name=excluded.name, last_seen=excluded.last_seen, revoked=excluded.revoked, data=excluded.data`,
		t.org, w.ID, w.Name, w.RegisteredAt, w.LastSeen, b2i(w.Revoked), data)
	return err
}

func (t *sqlTx) PutUser(u coord.User) error {
	salt, hash := "", ""
	if u.Pin != nil {
		salt, hash = u.Pin.Salt, u.Pin.Hash
	}
	if _, err := t.exec(`INSERT INTO users (organization_id,id,name,role,lang,pin_salt,pin_hash,card_version,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
		ON CONFLICT (organization_id,id) DO UPDATE SET name=excluded.name, role=excluded.role, lang=excluded.lang,
		pin_salt=excluded.pin_salt, pin_hash=excluded.pin_hash, card_version=excluded.card_version`,
		t.org, u.ID, u.Name, u.Role, u.Lang, salt, hash, u.CardVersion, t.s.now()); err != nil {
		return err
	}
	_, err := t.exec(`INSERT INTO memberships (organization_id,user_id,role) VALUES ($1,$2,$3)
		ON CONFLICT (organization_id,user_id) DO UPDATE SET role=excluded.role`, t.org, u.ID, u.Role)
	return err
}

func (t *sqlTx) users(q string, args ...any) ([]coord.User, error) {
	rows, err := t.rows(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []coord.User
	for rows.Next() {
		var u coord.User
		var salt, hash string
		if err := rows.Scan(&u.ID, &u.Name, &u.Role, &u.Lang, &salt, &hash, &u.CardVersion); err != nil {
			return nil, err
		}
		if salt != "" || hash != "" {
			u.Pin = &coord.Pin{Salt: salt, Hash: hash}
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

func (t *sqlTx) User(id string) (*coord.User, error) {
	us, err := t.users(`SELECT id,name,role,lang,pin_salt,pin_hash,card_version FROM users WHERE organization_id=$1 AND id=$2`, t.org, id)
	if err != nil || len(us) == 0 {
		return nil, err
	}
	return &us[0], nil
}

func (t *sqlTx) Users() ([]coord.User, error) {
	return t.users(`SELECT id,name,role,lang,pin_salt,pin_hash,card_version FROM users WHERE organization_id=$1 ORDER BY created_at, id`, t.org)
}

func (t *sqlTx) PutRegistration(r coord.Registration) error {
	_, err := t.exec(`INSERT INTO registration_codes (code_hash,organization_id,expires_at) VALUES ($1,$2,$3)`, r.CodeHash, t.org, r.ExpiresAt)
	return err
}

func (t *sqlTx) ConsumeRegistration(codeHash string, now int64) (bool, error) {
	var exp int64
	ok, err := one(t.row(`SELECT expires_at FROM registration_codes WHERE organization_id=$1 AND code_hash=$2`, t.org, codeHash), &exp)
	if err != nil || !ok {
		return false, err
	}
	_, err = t.exec(`DELETE FROM registration_codes WHERE organization_id=$1 AND code_hash=$2`, t.org, codeHash)
	return exp >= now, err
}

func (t *sqlTx) PutToken(hash, role, subject, name string, at int64) error {
	_, err := t.exec(`INSERT INTO api_tokens (token_hash,organization_id,role,subject,name,created_at) VALUES ($1,$2,$3,$4,$5,$6)`, hash, t.org, role, subject, name, at)
	return err
}

func (t *sqlTx) RevokeTokensOf(subject string) error {
	_, err := t.exec(`UPDATE api_tokens SET revoked=1 WHERE organization_id=$1 AND subject=$2`, t.org, subject)
	return err
}

// ---------- интеграции ----------

func (t *sqlTx) integrations(q string, args ...any) ([]coord.IntegrationRow, error) {
	rows, err := t.rows(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []coord.IntegrationRow
	for rows.Next() {
		var r coord.IntegrationRow
		var en int
		if err := rows.Scan(&r.Kind, &en, &r.Config, &r.UpdatedAt); err != nil {
			return nil, err
		}
		r.Enabled = en == 1
		out = append(out, r)
	}
	return out, rows.Err()
}

func (t *sqlTx) Integration(kind string) (*coord.IntegrationRow, error) {
	rs, err := t.integrations(`SELECT kind,enabled,config,updated_at FROM integrations WHERE organization_id=$1 AND kind=$2`, t.org, kind)
	if err != nil || len(rs) == 0 {
		return nil, err
	}
	return &rs[0], nil
}

func (t *sqlTx) Integrations() ([]coord.IntegrationRow, error) {
	return t.integrations(`SELECT kind,enabled,config,updated_at FROM integrations WHERE organization_id=$1 ORDER BY kind`, t.org)
}

func (t *sqlTx) PutIntegration(r coord.IntegrationRow) error {
	if r.Config == "" {
		r.Config = "{}"
	}
	_, err := t.exec(`INSERT INTO integrations (organization_id,kind,enabled,config,updated_at) VALUES ($1,$2,$3,$4,$5)
		ON CONFLICT (organization_id,kind) DO UPDATE SET enabled=excluded.enabled, config=excluded.config, updated_at=excluded.updated_at`,
		t.org, r.Kind, b2i(r.Enabled), r.Config, r.UpdatedAt)
	return err
}

func (t *sqlTx) Secret(kind string) (*coord.SecretRow, error) {
	var r coord.SecretRow
	var warned int
	ok, err := one(t.row(`SELECT kind,ciphertext,expires_at,warned,updated_at FROM external_tokens WHERE organization_id=$1 AND kind=$2`, t.org, kind),
		&r.Kind, &r.Ciphertext, &r.ExpiresAt, &warned, &r.UpdatedAt)
	if err != nil || !ok {
		return nil, err
	}
	r.Warned = warned == 1
	return &r, nil
}

func (t *sqlTx) PutSecret(r coord.SecretRow) error {
	_, err := t.exec(`INSERT INTO external_tokens (organization_id,kind,ciphertext,expires_at,warned,updated_at) VALUES ($1,$2,$3,$4,$5,$6)
		ON CONFLICT (organization_id,kind) DO UPDATE SET ciphertext=excluded.ciphertext, expires_at=excluded.expires_at, warned=excluded.warned, updated_at=excluded.updated_at`,
		t.org, r.Kind, r.Ciphertext, r.ExpiresAt, b2i(r.Warned), r.UpdatedAt)
	return err
}

func (t *sqlTx) DeleteSecret(kind string) error {
	_, err := t.exec(`DELETE FROM external_tokens WHERE organization_id=$1 AND kind=$2`, t.org, kind)
	return err
}

// ---------- события ----------

func (t *sqlTx) AddEvent(typ string, data any) error {
	raw, err := jsonOf(data)
	if err != nil {
		return err
	}
	if typ == "changed" {
		// Много изменений подряд — одно событие: консоли нужно знать «перечитай».
		if _, err := t.exec(`DELETE FROM events WHERE organization_id=$1 AND type='changed'`, t.org); err != nil {
			return err
		}
	}
	var seq int64
	if err := t.row(`UPDATE organizations SET event_seq = event_seq + 1 WHERE id=$1 RETURNING event_seq`, t.org).Scan(&seq); err != nil {
		return err
	}
	_, err = t.exec(`INSERT INTO events (organization_id,seq,type,data,at_ms) VALUES ($1,$2,$3,$4,$5)`, t.org, seq, typ, raw, t.s.now())
	return err
}

func (t *sqlTx) Events(after int64, limit int) ([]coord.Event, error) {
	rows, err := t.rows(`SELECT seq,type,data,at_ms FROM events WHERE organization_id=$1 AND seq>$2 ORDER BY seq LIMIT $3`, t.org, after, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []coord.Event
	for rows.Next() {
		var e coord.Event
		var data string
		if err := rows.Scan(&e.Seq, &e.Type, &data, &e.At); err != nil {
			return nil, err
		}
		e.Data = json.RawMessage(data)
		out = append(out, e)
	}
	return out, rows.Err()
}

// ---------- журнал ----------

func (t *sqlTx) Head(ws, shift string) (*coord.Head, error) {
	hs, err := t.heads(`SELECT workstation_id,shift,hash,cnt,at_ms FROM audit_heads WHERE organization_id=$1 AND workstation_id=$2 AND shift=$3`, t.org, ws, shift)
	if err != nil || len(hs) == 0 {
		return nil, err
	}
	return &hs[0], nil
}

func (t *sqlTx) Heads(ws string) ([]coord.Head, error) {
	return t.heads(`SELECT workstation_id,shift,hash,cnt,at_ms FROM audit_heads WHERE organization_id=$1 AND workstation_id=$2 ORDER BY shift`, t.org, ws)
}

func (t *sqlTx) heads(q string, args ...any) ([]coord.Head, error) {
	rows, err := t.rows(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []coord.Head
	for rows.Next() {
		var h coord.Head
		if err := rows.Scan(&h.Workstation, &h.Shift, &h.Hash, &h.Count, &h.At); err != nil {
			return nil, err
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

func (t *sqlTx) PutHead(h coord.Head) error {
	_, err := t.exec(`INSERT INTO audit_heads (organization_id,workstation_id,shift,hash,cnt,at_ms) VALUES ($1,$2,$3,$4,$5,$6)
		ON CONFLICT (organization_id,workstation_id,shift) DO UPDATE SET hash=excluded.hash, cnt=excluded.cnt, at_ms=excluded.at_ms`,
		t.org, h.Workstation, h.Shift, h.Hash, h.Count, h.At)
	return err
}

func (t *sqlTx) AppendAudit(recs []coord.AuditRecord) error {
	for _, r := range recs {
		if _, err := t.exec(`INSERT INTO audit_log (organization_id,workstation_id,shift,seq,prev,hash,rec_at,search_text,record) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
			t.org, r.Workstation, r.Shift, r.Seq, r.Prev, r.Hash, r.At, r.SearchText, r.Record); err != nil {
			return err
		}
	}
	return nil
}

func likeEscape(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

func (t *sqlTx) SearchAudit(terms []string, limit int) ([]string, error) {
	var conds []string
	args := t.a()
	for i, term := range terms {
		conds = append(conds, fmt.Sprintf(`search_text LIKE $%d ESCAPE '\'`, i+2))
		args = append(args, "%"+likeEscape(term)+"%")
	}
	args = append(args, limit)
	rows, err := t.rows(`SELECT record FROM audit_log WHERE organization_id=$1 AND (`+strings.Join(conds, " OR ")+`) ORDER BY rec_at, workstation_id, seq LIMIT $`+fmt.Sprint(len(terms)+2), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var r string
		if err := rows.Scan(&r); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (t *sqlTx) PutShift(id, ws, operator string, at int64) error {
	_, err := t.exec(`INSERT INTO shifts (organization_id,id,workstation_id,operator,started_at,last_at) VALUES ($1,$2,$3,$4,$5,$5)
		ON CONFLICT (organization_id,workstation_id,id) DO UPDATE SET last_at=excluded.last_at`, t.org, id, ws, operator, at)
	return err
}

func (t *sqlTx) SyncSeen(eventID string, at int64) (bool, error) {
	res, err := t.exec(`INSERT INTO sync_events (organization_id,event_id,at_ms) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, t.org, eventID, at)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n == 0, nil
}

func (t *sqlTx) Prune(before int64) error {
	for _, q := range []string{
		`DELETE FROM events WHERE organization_id=$1 AND at_ms < $2 AND type <> 'changed'`,
		`DELETE FROM sync_events WHERE organization_id=$1 AND at_ms < $2`,
		`DELETE FROM license_activations WHERE organization_id=$1 AND expires_at < $2`,
		`DELETE FROM kiz_checks WHERE organization_id=$1 AND at_ms < $2`,
	} {
		if _, err := t.exec(q, t.org, before); err != nil {
			return err
		}
	}
	return nil
}

// ---------- определения и лицензия ----------

func (t *sqlTx) PutWorkflow(id string, version int, definition, signature string, at int64) error {
	if _, err := t.exec(`INSERT INTO workflow_versions (organization_id,workflow_id,version,definition,signature,created_at) VALUES ($1,$2,$3,$4,$5,$6)
		ON CONFLICT (organization_id,workflow_id,version) DO UPDATE SET definition=excluded.definition, signature=excluded.signature`,
		t.org, id, version, definition, signature, at); err != nil {
		return err
	}
	_, err := t.exec(`INSERT INTO workflows (organization_id,id,version) VALUES ($1,$2,$3)
		ON CONFLICT (organization_id,id) DO UPDATE SET version=excluded.version`, t.org, id, version)
	return err
}

func (t *sqlTx) Workflows() ([]coord.WorkflowRow, error) {
	rows, err := t.rows(`SELECT v.workflow_id, v.version, v.definition, v.signature FROM workflows w
		JOIN workflow_versions v ON v.organization_id=w.organization_id AND v.workflow_id=w.id AND v.version=w.version
		WHERE w.organization_id=$1 ORDER BY w.id`, t.org)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []coord.WorkflowRow
	for rows.Next() {
		var w coord.WorkflowRow
		if err := rows.Scan(&w.ID, &w.Version, &w.Definition, &w.Signature); err != nil {
			return nil, err
		}
		out = append(out, w)
	}
	return out, rows.Err()
}

func (t *sqlTx) License() (*coord.LicenseRow, error) {
	var l coord.LicenseRow
	ok, err := one(t.row(`SELECT license, signature FROM licenses WHERE organization_id=$1`, t.org), &l.License, &l.Signature)
	if err != nil || !ok {
		return nil, err
	}
	return &l, nil
}

func (t *sqlTx) PutLicense(l coord.LicenseRow, at int64) error {
	_, err := t.exec(`INSERT INTO licenses (organization_id,license,signature,updated_at) VALUES ($1,$2,$3,$4)
		ON CONFLICT (organization_id) DO UPDATE SET license=excluded.license, signature=excluded.signature, updated_at=excluded.updated_at`, t.org, l.License, l.Signature, at)
	return err
}

func (t *sqlTx) Activations(now int64) ([]coord.Activation, error) {
	rows, err := t.rows(`SELECT workstation_id, shift, expires_at FROM license_activations WHERE organization_id=$1 AND expires_at > $2`, t.org, now)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []coord.Activation
	for rows.Next() {
		var a coord.Activation
		if err := rows.Scan(&a.Workstation, &a.Shift, &a.ExpiresAt); err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (t *sqlTx) PutActivation(a coord.Activation, _ int64) error {
	_, err := t.exec(`INSERT INTO license_activations (organization_id,workstation_id,shift,expires_at) VALUES ($1,$2,$3,$4)
		ON CONFLICT (organization_id,workstation_id) DO UPDATE SET shift=excluded.shift, expires_at=excluded.expires_at`, t.org, a.Workstation, a.Shift, a.ExpiresAt)
	return err
}

func (t *sqlTx) DeleteActivations(ws string) error {
	_, err := t.exec(`DELETE FROM license_activations WHERE organization_id=$1 AND workstation_id=$2`, t.org, ws)
	return err
}

// ---------- возвраты и документы ----------

func (t *sqlTx) Return(id string) (*coord.Return, error) {
	return first(scanDocs[coord.Return](t.rows(`SELECT data FROM mp_returns WHERE organization_id=$1 AND id=$2`, t.org, id)))
}

func (t *sqlTx) OpenReturnByInstance(instance string) (*coord.Return, error) {
	return first(scanDocs[coord.Return](t.rows(`SELECT data FROM mp_returns WHERE organization_id=$1 AND instance_id=$2 AND status='open' LIMIT 1`, t.org, instance)))
}

func (t *sqlTx) Returns() ([]*coord.Return, error) {
	return scanDocs[coord.Return](t.rows(`SELECT data FROM mp_returns WHERE organization_id=$1 ORDER BY id`, t.org))
}

func (t *sqlTx) PutReturn(r *coord.Return) error {
	data, _ := jsonOf(r)
	_, err := t.exec(`INSERT INTO mp_returns (organization_id,id,order_id,instance_id,status,at_ms,data) VALUES ($1,$2,$3,$4,$5,$6,$7)
		ON CONFLICT (organization_id,id) DO UPDATE SET status=excluded.status, data=excluded.data`, t.org, r.ID, r.OrderID, r.InstanceID, r.Status, r.At, data)
	return err
}

func (t *sqlTx) Document(id string) (*coord.Document, error) {
	return first(scanDocs[coord.Document](t.rows(`SELECT data FROM documents WHERE organization_id=$1 AND id=$2`, t.org, id)))
}

func (t *sqlTx) Documents() ([]*coord.Document, error) {
	return scanDocs[coord.Document](t.rows(`SELECT data FROM documents WHERE organization_id=$1 ORDER BY created_at DESC, id DESC LIMIT 500`, t.org))
}

func (t *sqlTx) PutDocument(d *coord.Document) error {
	data, _ := jsonOf(d)
	if _, err := t.exec(`INSERT INTO documents (organization_id,id,type,status,created_at,data) VALUES ($1,$2,$3,$4,$5,$6)
		ON CONFLICT (organization_id,id) DO UPDATE SET status=excluded.status, data=excluded.data`, t.org, d.ID, d.Type, d.Status, d.CreatedAt, data); err != nil {
		return err
	}
	if d.Signature == "" {
		return nil
	}
	_, err := t.exec(`INSERT INTO signatures (organization_id,document_id,signature,signed_by,signed_at) VALUES ($1,$2,$3,$4,$5)
		ON CONFLICT (organization_id,document_id) DO UPDATE SET signature=excluded.signature`, t.org, d.ID, d.Signature, d.SignedBy, d.SignedAt)
	return err
}

func (t *sqlTx) EventSeq() (int64, error) {
	var n int64
	return n, t.row(`SELECT event_seq FROM organizations WHERE id=$1`, t.org).Scan(&n)
}
