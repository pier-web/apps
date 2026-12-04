package store

// Схема одна на оба варианта: типы выбраны так, чтобы DDL был общим (TEXT для
// JSON и строк, BIGINT для времени и счётчиков, SMALLINT для флагов). Всё
// специфичное для PostgreSQL — роль приложения, RLS, SECURITY DEFINER-функции —
// вынесено в pgOnly.

// orgTables — таблицы с organization_id: на каждую в PostgreSQL ставится политика RLS.
var orgTables = []string{
	"users", "memberships", "api_tokens", "registration_codes", "workstations", "devices", "shifts",
	"workflows", "workflow_versions", "audit_log", "audit_heads", "sync_events", "integrations",
	"external_tokens", "products", "mp_orders", "mp_order_items", "mp_leases", "mp_labels", "mp_supplies",
	"marking_codes", "kiz_checks", "mp_returns", "documents", "signatures", "outbox", "events", "licenses", "license_activations",
}

var baseDDL = []string{
	`CREATE TABLE IF NOT EXISTS organizations (
		id TEXT PRIMARY KEY, name TEXT NOT NULL, inn TEXT NOT NULL DEFAULT '', lang TEXT NOT NULL DEFAULT 'ru',
		settings TEXT NOT NULL, counters TEXT NOT NULL, org_key TEXT NOT NULL,
		rev BIGINT NOT NULL DEFAULT 0, event_seq BIGINT NOT NULL DEFAULT 0, created_at BIGINT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS users (
		organization_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, lang TEXT NOT NULL DEFAULT 'ru',
		pin_salt TEXT NOT NULL DEFAULT '', pin_hash TEXT NOT NULL DEFAULT '', card_version BIGINT NOT NULL DEFAULT 1,
		created_at BIGINT NOT NULL, PRIMARY KEY (organization_id, id))`,
	`CREATE TABLE IF NOT EXISTS memberships (
		organization_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (organization_id, user_id))`,
	// Токены хранятся хешем; ищутся без организации — через pp_resolve_token (PostgreSQL).
	`CREATE TABLE IF NOT EXISTS api_tokens (
		token_hash TEXT PRIMARY KEY, organization_id TEXT NOT NULL, role TEXT NOT NULL, subject TEXT NOT NULL,
		name TEXT NOT NULL DEFAULT '', created_at BIGINT NOT NULL, revoked SMALLINT NOT NULL DEFAULT 0)`,
	`CREATE TABLE IF NOT EXISTS registration_codes (
		code_hash TEXT PRIMARY KEY, organization_id TEXT NOT NULL, expires_at BIGINT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS workstations (
		organization_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, registered_at BIGINT NOT NULL,
		last_seen BIGINT NOT NULL DEFAULT 0, revoked SMALLINT NOT NULL DEFAULT 0, data TEXT NOT NULL,
		PRIMARY KEY (organization_id, id))`,
	`CREATE TABLE IF NOT EXISTS devices (
		organization_id TEXT NOT NULL, id TEXT NOT NULL, workstation_id TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL,
		PRIMARY KEY (organization_id, id))`,
	`CREATE TABLE IF NOT EXISTS shifts (
		organization_id TEXT NOT NULL, id TEXT NOT NULL, workstation_id TEXT NOT NULL, operator TEXT NOT NULL DEFAULT '',
		started_at BIGINT NOT NULL, last_at BIGINT NOT NULL, PRIMARY KEY (organization_id, workstation_id, id))`,
	`CREATE TABLE IF NOT EXISTS workflows (
		organization_id TEXT NOT NULL, id TEXT NOT NULL, version BIGINT NOT NULL, PRIMARY KEY (organization_id, id))`,
	`CREATE TABLE IF NOT EXISTS workflow_versions (
		organization_id TEXT NOT NULL, workflow_id TEXT NOT NULL, version BIGINT NOT NULL, definition TEXT NOT NULL,
		signature TEXT NOT NULL, created_at BIGINT NOT NULL, PRIMARY KEY (organization_id, workflow_id, version))`,
	`CREATE TABLE IF NOT EXISTS audit_log (
		organization_id TEXT NOT NULL, workstation_id TEXT NOT NULL, shift TEXT NOT NULL, seq BIGINT NOT NULL,
		prev TEXT NOT NULL, hash TEXT NOT NULL, rec_at TEXT NOT NULL DEFAULT '', search_text TEXT NOT NULL, record TEXT NOT NULL,
		PRIMARY KEY (organization_id, workstation_id, shift, seq))`,
	`CREATE TABLE IF NOT EXISTS audit_heads (
		organization_id TEXT NOT NULL, workstation_id TEXT NOT NULL, shift TEXT NOT NULL, hash TEXT NOT NULL,
		cnt BIGINT NOT NULL, at_ms BIGINT NOT NULL, PRIMARY KEY (organization_id, workstation_id, shift))`,
	`CREATE TABLE IF NOT EXISTS sync_events (
		organization_id TEXT NOT NULL, event_id TEXT NOT NULL, at_ms BIGINT NOT NULL, PRIMARY KEY (organization_id, event_id))`,
	`CREATE TABLE IF NOT EXISTS integrations (
		organization_id TEXT NOT NULL, kind TEXT NOT NULL, enabled SMALLINT NOT NULL, config TEXT NOT NULL DEFAULT '{}',
		updated_at BIGINT NOT NULL, PRIMARY KEY (organization_id, kind))`,
	// Токены площадок и ГИС МТ: только шифртекст (AES-GCM ключом сервера).
	`CREATE TABLE IF NOT EXISTS external_tokens (
		organization_id TEXT NOT NULL, kind TEXT NOT NULL, ciphertext TEXT NOT NULL, expires_at BIGINT NOT NULL DEFAULT 0,
		warned SMALLINT NOT NULL DEFAULT 0, updated_at BIGINT NOT NULL, PRIMARY KEY (organization_id, kind))`,
	`CREATE TABLE IF NOT EXISTS products (
		organization_id TEXT NOT NULL, barcode TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (organization_id, barcode))`,
	`CREATE TABLE IF NOT EXISTS mp_orders (
		organization_id TEXT NOT NULL, id TEXT NOT NULL, marketplace TEXT NOT NULL, external_id TEXT NOT NULL,
		status TEXT NOT NULL, lease_id TEXT NOT NULL DEFAULT '', sticker_code TEXT NOT NULL DEFAULT '',
		seq BIGINT NOT NULL, updated_at BIGINT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (organization_id, id))`,
	`CREATE INDEX IF NOT EXISTS mp_orders_status ON mp_orders (organization_id, status)`,
	`CREATE INDEX IF NOT EXISTS mp_orders_sticker ON mp_orders (organization_id, sticker_code)`,
	`CREATE TABLE IF NOT EXISTS mp_order_items (
		organization_id TEXT NOT NULL, order_id TEXT NOT NULL, pos BIGINT NOT NULL, barcode TEXT NOT NULL, qty BIGINT NOT NULL,
		PRIMARY KEY (organization_id, order_id, pos))`,
	`CREATE INDEX IF NOT EXISTS mp_order_items_barcode ON mp_order_items (organization_id, barcode)`,
	`CREATE TABLE IF NOT EXISTS mp_leases (
		organization_id TEXT NOT NULL, id TEXT NOT NULL, order_id TEXT NOT NULL, workstation_id TEXT NOT NULL,
		instance_id TEXT NOT NULL, expires_at BIGINT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (organization_id, id))`,
	`CREATE INDEX IF NOT EXISTS mp_leases_instance ON mp_leases (organization_id, workstation_id, instance_id)`,
	`CREATE TABLE IF NOT EXISTS mp_labels (
		organization_id TEXT NOT NULL, order_id TEXT NOT NULL, code TEXT NOT NULL, format TEXT NOT NULL, version BIGINT NOT NULL,
		data TEXT NOT NULL, PRIMARY KEY (organization_id, order_id))`,
	`CREATE TABLE IF NOT EXISTS mp_supplies (
		organization_id TEXT NOT NULL, id TEXT NOT NULL, marketplace TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL,
		PRIMARY KEY (organization_id, id))`,
	`CREATE TABLE IF NOT EXISTS marking_codes (
		organization_id TEXT NOT NULL, id TEXT NOT NULL, cis TEXT NOT NULL, order_id TEXT NOT NULL, status TEXT NOT NULL,
		chk TEXT NOT NULL DEFAULT '', at_ms BIGINT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (organization_id, id))`,
	`CREATE INDEX IF NOT EXISTS marking_codes_cis ON marking_codes (organization_id, cis)`,
	`CREATE INDEX IF NOT EXISTS marking_codes_order ON marking_codes (organization_id, order_id)`,
	`CREATE TABLE IF NOT EXISTS kiz_checks (
		organization_id TEXT NOT NULL, cis TEXT NOT NULL, result TEXT NOT NULL, at_ms BIGINT NOT NULL, PRIMARY KEY (organization_id, cis))`,
	`CREATE TABLE IF NOT EXISTS outbox (
		organization_id TEXT NOT NULL, task_key TEXT NOT NULL, status TEXT NOT NULL, next_at BIGINT NOT NULL,
		created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (organization_id, task_key))`,
	`CREATE INDEX IF NOT EXISTS outbox_status ON outbox (organization_id, status)`,
	`CREATE TABLE IF NOT EXISTS events (
		organization_id TEXT NOT NULL, seq BIGINT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, at_ms BIGINT NOT NULL,
		PRIMARY KEY (organization_id, seq))`,
	`CREATE TABLE IF NOT EXISTS mp_returns (
		organization_id TEXT NOT NULL, id TEXT NOT NULL, order_id TEXT NOT NULL, instance_id TEXT NOT NULL, status TEXT NOT NULL,
		at_ms BIGINT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (organization_id, id))`,
	`CREATE INDEX IF NOT EXISTS mp_returns_instance ON mp_returns (organization_id, instance_id)`,
	`CREATE TABLE IF NOT EXISTS documents (
		organization_id TEXT NOT NULL, id TEXT NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, created_at BIGINT NOT NULL,
		data TEXT NOT NULL, PRIMARY KEY (organization_id, id))`,
	`CREATE TABLE IF NOT EXISTS signatures (
		organization_id TEXT NOT NULL, document_id TEXT NOT NULL, signature TEXT NOT NULL, signed_by TEXT NOT NULL,
		signed_at BIGINT NOT NULL, PRIMARY KEY (organization_id, document_id))`,
	`CREATE TABLE IF NOT EXISTS licenses (
		organization_id TEXT PRIMARY KEY, license TEXT NOT NULL, signature TEXT NOT NULL, updated_at BIGINT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS license_activations (
		organization_id TEXT NOT NULL, workstation_id TEXT NOT NULL, shift TEXT NOT NULL, expires_at BIGINT NOT NULL,
		PRIMARY KEY (organization_id, workstation_id))`,
}

const appRole = "packplace_app"

// pgOnly — то, что делает изоляцию организаций делом базы, а не кода.
//
// Политика сравнивает organization_id с app.org_id, который сервер выставляет
// на каждую транзакцию (set_config(..., true)). current_setting(..., true)
// без выставленной переменной даёт NULL, а NULL = ничего: запрос без контекста
// видит ноль строк. WITH CHECK не даёт и записать строку в чужую организацию.
// FORCE не нужен: владелец схемы — другая роль (миграции), приложение
// подключается ролью packplace_app, которая не владелец, не суперпользователь
// и без BYPASSRLS; сервер проверяет это при старте.
func pgOnly() []string {
	var out []string
	out = append(out, `DO $$ BEGIN
		IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '`+appRole+`') THEN
			CREATE ROLE `+appRole+` LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
		END IF; END $$`)
	pol := func(table, col string) {
		out = append(out,
			"ALTER TABLE "+table+" ENABLE ROW LEVEL SECURITY",
			"DROP POLICY IF EXISTS org_isolation ON "+table,
			"CREATE POLICY org_isolation ON "+table+" USING ("+col+" = current_setting('app.org_id', true)) WITH CHECK ("+col+" = current_setting('app.org_id', true))")
	}
	pol("organizations", "id")
	for _, t := range orgTables {
		pol(t, "organization_id")
	}
	all := append([]string{"organizations"}, orgTables...)
	for _, t := range all {
		out = append(out, "GRANT SELECT, INSERT, UPDATE, DELETE ON "+t+" TO "+appRole)
	}
	out = append(out, "GRANT USAGE ON SCHEMA public TO "+appRole)
	// Поиск без организации (токен, код регистрации, обход организаций) — только
	// через узкие функции владельца, а не через ослабление политик.
	out = append(out,
		`DROP FUNCTION IF EXISTS pp_resolve_token(text)`,
		`CREATE FUNCTION pp_resolve_token(h text) RETURNS TABLE (organization_id text, role text, subject text, revoked smallint)
			LANGUAGE sql SECURITY DEFINER SET search_path = public AS
			$$ SELECT t.organization_id, t.role, t.subject, t.revoked FROM api_tokens t WHERE t.token_hash = h $$`,
		`CREATE OR REPLACE FUNCTION pp_registration_org(h text) RETURNS text
			LANGUAGE sql SECURITY DEFINER SET search_path = public AS
			$$ SELECT organization_id FROM registration_codes WHERE code_hash = h $$`,
		`CREATE OR REPLACE FUNCTION pp_list_orgs() RETURNS SETOF text
			LANGUAGE sql SECURITY DEFINER SET search_path = public AS
			$$ SELECT id FROM organizations ORDER BY id $$`,
		"REVOKE ALL ON FUNCTION pp_resolve_token(text), pp_registration_org(text), pp_list_orgs() FROM PUBLIC",
		"GRANT EXECUTE ON FUNCTION pp_resolve_token(text), pp_registration_org(text), pp_list_orgs() TO "+appRole,
	)
	return out
}
