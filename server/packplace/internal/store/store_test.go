package store_test

import (
	"context"
	"os"
	"strings"
	"testing"

	"packplace/internal/coord"
	"packplace/internal/pgtest"
	"packplace/internal/store"
	"packplace/internal/testkit"
)

func TestMain(m *testing.M) {
	code := m.Run()
	pgtest.Shutdown()
	os.Exit(code)
}

func seed(t *testing.T, ctx context.Context, st *store.SQLStore, id string) {
	t.Helper()
	err := st.CreateOrg(ctx, coord.Org{ID: id, Name: id, Lang: "ru", OrgKey: "k"}, func(tx coord.Tx) error {
		if err := tx.PutProduct("4600", coord.Product{"barcode": "4600", "gtin": "04600"}); err != nil {
			return err
		}
		if err := tx.PutOrder(&coord.Order{ID: "wb:1", Marketplace: "wb", ExternalID: "1", Status: "new", Items: []coord.OrderItem{{Barcode: "4600", Qty: 1}}}); err != nil {
			return err
		}
		return tx.PutToken(coord.HashToken("tok-"+id), "workstation", "WS1", "", 1)
	})
	if err != nil {
		t.Fatal(err)
	}
}

// Оба хранилища: код каждой операции фильтрует по организации.
func TestTxNeverCrossesOrganizations(t *testing.T) {
	for _, b := range testkit.Backends() {
		t.Run(b.Name, func(t *testing.T) {
			ctx := context.Background()
			st := b.Open(t, ctx)
			defer st.Close()
			seed(t, ctx, st, "AAA")
			seed(t, ctx, st, "BBB")
			if err := st.Update(ctx, "AAA", func(tx coord.Tx) error {
				o, _ := tx.Order("wb:1")
				o.Status = "leased"
				return tx.PutOrder(o)
			}); err != nil {
				t.Fatal(err)
			}
			_ = st.View(ctx, "BBB", func(tx coord.Tx) error {
				o, _ := tx.Order("wb:1")
				if o.Status != "new" {
					t.Fatal("запись A изменила заказ B")
				}
				os, _ := tx.OrdersByBarcode("4600")
				if len(os) != 1 {
					t.Fatalf("заказов B по штрихкоду: %d", len(os))
				}
				return nil
			})
			ti, _ := st.ResolveToken(ctx, coord.HashToken("tok-AAA"))
			if ti == nil || ti.Org != "AAA" {
				t.Fatal("токен A")
			}
			if err := st.Update(ctx, "NOPE", func(coord.Tx) error { return nil }); err == nil {
				t.Fatal("Update несуществующей организации прошёл")
			}
		})
	}
}

// Изоляция держится на RLS, а не на WHERE в коде: запросы без фильтра под ролью приложения.
func TestPostgresRowLevelSecurity(t *testing.T) {
	srv, why := pgtest.Start()
	if srv == nil {
		t.Skip(why)
	}
	ctx := context.Background()
	owner, app, err := srv.NewDB(ctx)
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.OpenPostgres(ctx, app, owner, pgtest.AppPassword)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	seed(t, ctx, st, "AAA")
	seed(t, ctx, st, "BBB")
	db := st.DB()

	count := func(q string, org string) int {
		t.Helper()
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		if org != "" {
			if _, err := tx.ExecContext(ctx, `SELECT set_config('app.org_id', $1, true)`, org); err != nil {
				t.Fatal(err)
			}
		}
		var n int
		if err := tx.QueryRowContext(ctx, q).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}

	// Без контекста организации — ни одной строки в каждой таблице.
	for _, tbl := range []string{"organizations", "mp_orders", "mp_order_items", "products", "api_tokens", "events", "audit_log"} {
		if n := count("SELECT count(*) FROM "+tbl, ""); n != 0 {
			t.Errorf("%s: без app.org_id видно %d строк", tbl, n)
		}
	}
	// С контекстом A — только A, хотя WHERE нет.
	if n := count("SELECT count(*) FROM mp_orders", "AAA"); n != 1 {
		t.Fatalf("mp_orders под A: %d строк, ждали 1", n)
	}
	if n := count("SELECT count(*) FROM mp_orders WHERE organization_id = 'BBB'", "AAA"); n != 0 {
		t.Fatalf("чужая организация видна напрямую: %d", n)
	}
	if n := count("SELECT count(*) FROM organizations", "AAA"); n != 1 {
		t.Fatalf("organizations под A: %d", n)
	}

	// Запись в чужую организацию отвергается политикой.
	tx, _ := db.BeginTx(ctx, nil)
	_, _ = tx.ExecContext(ctx, `SELECT set_config('app.org_id', 'AAA', true)`)
	_, err = tx.ExecContext(ctx, `INSERT INTO products (organization_id, barcode, data) VALUES ('BBB', 'x', '{}')`)
	tx.Rollback()
	if err == nil || !strings.Contains(err.Error(), "row-level security") {
		t.Fatalf("вставка в чужую организацию должна отвергаться RLS, получено %v", err)
	}
	// UPDATE и DELETE без WHERE задевают только свою организацию.
	tx, _ = db.BeginTx(ctx, nil)
	_, _ = tx.ExecContext(ctx, `SELECT set_config('app.org_id', 'AAA', true)`)
	if _, err := tx.ExecContext(ctx, `UPDATE mp_orders SET status = 'hacked'`); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM products`); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if n := count("SELECT count(*) FROM mp_orders WHERE status = 'new'", "BBB"); n != 1 {
		t.Fatal("UPDATE без WHERE под A изменил заказ B")
	}
	if n := count("SELECT count(*) FROM products", "BBB"); n != 1 {
		t.Fatal("DELETE без WHERE под A удалил товар B")
	}
	// Подмена контекста внутри транзакции — не наша забота, но set_config(true) не должен
	// пережить транзакцию: следующее обращение к пулу снова ничего не видит.
	if n := count("SELECT count(*) FROM mp_orders", ""); n != 0 {
		t.Fatalf("app.org_id пережил транзакцию: %d строк", n)
	}

	// Каждая таблица с organization_id под RLS — защита от забытой таблицы в новой миграции.
	rows, err := db.QueryContext(ctx, `SELECT c.relname FROM pg_class c
		JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped
		WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace AND NOT c.relrowsecurity`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var name string
		_ = rows.Scan(&name)
		t.Errorf("таблица %s с organization_id без row-level security", name)
	}
	rows.Close()

	// Роль приложения — не суперпользователь, не владелец, без BYPASSRLS.
	var super, bypass bool
	if err := db.QueryRowContext(ctx, `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`).Scan(&super, &bypass); err != nil || super || bypass {
		t.Fatalf("роль приложения привилегированная: super=%v bypass=%v err=%v", super, bypass, err)
	}
	// Сервер не стартует, если подключиться владельцем: RLS молча не работала бы.
	if bad, err := store.OpenPostgres(ctx, owner, "", ""); err == nil {
		bad.Close()
		t.Fatal("OpenPostgres принял привилегированную роль")
	}
}
