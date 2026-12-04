package api_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"packplace/internal/api"
	"packplace/internal/coord"
	"packplace/internal/market"
	"packplace/internal/pgtest"
	"packplace/internal/secret"
	"packplace/internal/sign"
	"packplace/internal/store"
	"packplace/internal/testkit"
)

func TestMain(m *testing.M) {
	code := m.Run()
	pgtest.Shutdown()
	os.Exit(code)
}

type clock struct {
	mu sync.Mutex
	t  int64
}

func (c *clock) Now() int64 { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	c.t += d.Milliseconds()
	c.mu.Unlock()
}

const bootstrap = "bootstrap-token-0123456789"

type env struct {
	t     *testing.T
	ctx   context.Context
	srv   *httptest.Server
	c     *coord.Coordinator
	live  *market.Live
	st    *store.SQLStore
	demo  *market.DemoProviders
	clock *clock
	wfKey *sign.Key
	cfg   api.Config
}

type tenant struct {
	id, admin string
	ws        map[string]string
}

func newEnv(t *testing.T, st *store.SQLStore, withDemo bool) *env {
	ctx := context.Background()
	clk := &clock{t: time.Date(2026, 12, 3, 9, 0, 0, 0, time.UTC).UnixMilli()}
	st.Now = clk.Now
	key, _ := secret.New("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
	live := market.NewLive(st, key)
	live.Now = clk.Now
	prov := &market.Combined{Live: live}
	var demo *market.DemoProviders
	if withDemo {
		demo = market.NewDemoProviders(clk.Now)
		prov.Demo = demo
	}
	c := coord.New(st, prov, clk.Now)
	c.LicenseOff = true
	wf, _ := sign.Generate()
	wfs, err := sign.SignedWorkflows(wf)
	if err != nil {
		t.Fatal(err)
	}
	for _, w := range wfs {
		c.Workflows = append(c.Workflows, coord.WorkflowRow{ID: w.ID, Version: w.Version, Definition: string(w.Definition), Signature: w.Signature})
	}
	cfg := api.Config{BootstrapToken: bootstrap, WorkflowKey: wf.Public()}
	srv := httptest.NewServer(api.New(c, live, cfg).Handler())
	t.Cleanup(srv.Close)
	return &env{t: t, ctx: ctx, srv: srv, c: c, live: live, st: st, demo: demo, clock: clk, wfKey: wf, cfg: cfg}
}

type resp struct {
	status int
	body   []byte
}

func (r resp) json(t *testing.T) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(r.body, &m); err != nil {
		t.Fatalf("не JSON-объект: %s", r.body)
	}
	return m
}

func (r resp) errCode(t *testing.T) string {
	t.Helper()
	e, _ := r.json(t)["error"].(map[string]any)
	s, _ := e["code"].(string)
	return s
}

func (e *env) do(method, path, token string, body any) resp {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		rd = bytes.NewReader(raw)
	}
	req, _ := http.NewRequest(method, e.srv.URL+path, rd)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return resp{res.StatusCode, b}
}

func (e *env) must(method, path, token string, body any) map[string]any {
	e.t.Helper()
	r := e.do(method, path, token, body)
	if r.status != 200 {
		e.t.Fatalf("%s %s → %d %s", method, path, r.status, r.body)
	}
	var m map[string]any
	_ = json.Unmarshal(r.body, &m)
	return m
}

func (e *env) newTenant(name string, stations ...string) *tenant {
	e.t.Helper()
	o := e.must("POST", "/v1/orgs", bootstrap, map[string]any{"name": name, "inn": "7700000000", "adminName": "Owner"})
	tn := &tenant{id: o["orgId"].(string), admin: o["adminToken"].(string), ws: map[string]string{}}
	if len(o["signingKey"].(string)) != 64 {
		e.t.Fatal("signingKey — 32 байта hex")
	}
	for _, s := range stations {
		code := e.must("POST", "/v1/registration-codes", tn.admin, map[string]any{})["code"].(string)
		reg := e.must("POST", "/v1/register", "", map[string]any{"code": code, "name": s})
		tn.ws[reg["workstationId"].(string)] = reg["token"].(string)
	}
	return tn
}

func (e *env) run(t *testing.T) {
	t.Helper()
}

func eachEnv(t *testing.T, demo bool, fn func(t *testing.T, e *env)) {
	for _, b := range testkit.Backends() {
		t.Run(b.Name, func(t *testing.T) {
			st := b.Open(t, context.Background())
			t.Cleanup(func() { st.Close() })
			fn(t, newEnv(t, st, demo))
		})
	}
}

func TestAuthAndRoles(t *testing.T) {
	eachEnv(t, true, func(t *testing.T, e *env) {
		if r := e.do("GET", "/v1/state", "", nil); r.status != 401 || r.errCode(t) != "auth.required" {
			t.Fatalf("%d %s", r.status, r.body)
		}
		if r := e.do("GET", "/v1/state", "мусор", nil); r.status != 401 {
			t.Fatal(r.status)
		}
		if r := e.do("POST", "/v1/orgs", "", map[string]any{"name": "x"}); r.status != 401 {
			t.Fatal("создание организации без токена", r.status)
		}
		if r := e.do("POST", "/v1/orgs", "не-тот", map[string]any{"name": "x"}); r.status != 403 {
			t.Fatal("создание организации с чужим токеном", r.status)
		}
		a := e.newTenant("Acme", "Пост 1")
		ws := a.ws["WS1"]
		// Место не раздаёт коды регистрации и не отзывает места.
		if r := e.do("POST", "/v1/registration-codes", ws, map[string]any{}); r.status != 403 || r.errCode(t) != "auth.forbidden" {
			t.Fatalf("%d %s", r.status, r.body)
		}
		if r := e.do("POST", "/v1/workstations/WS1/revoke", ws, map[string]any{}); r.status != 403 {
			t.Fatal(r.status)
		}
		// Администратор не собирает заказы: у него нет рабочего места.
		if r := e.do("POST", "/v1/leases/match", a.admin, map[string]any{"barcode": "1", "instanceId": "i"}); r.status != 403 {
			t.Fatal(r.status)
		}
		// Подписант — отдельная роль; место сборщика ею не является.
		if r := e.do("GET", "/v1/gismt/auth-key", ws, nil); r.status != 403 {
			t.Fatal("сборщик получил доступ подписанта", r.status)
		}
		if r := e.do("POST", "/v1/tokens", a.admin, map[string]any{"role": "owner"}); r.status != 422 {
			t.Fatal("выдать токен владельца нельзя:", r.status)
		}
		// Регистрация по неверному коду.
		if r := e.do("POST", "/v1/register", "", map[string]any{"code": "000000", "name": "x"}); r.status != 422 || r.errCode(t) != "registration.invalid" {
			t.Fatalf("%d %s", r.status, r.body)
		}
	})
}

func TestAssemblyOverHTTP(t *testing.T) {
	eachEnv(t, true, func(t *testing.T, e *env) {
		a := e.newTenant("Acme", "Пост 1", "Пост 2")
		e.must("POST", "/v1/sync-now", a.admin, nil)
		p1 := market.P(1)
		tok := a.ws["WS1"]

		lease := e.must("POST", "/v1/leases/match", tok, map[string]any{"barcode": p1.Barcode, "instanceId": "I1", "accepts": "any"})
		oid, lid := lease["orderId"].(string), lease["leaseId"].(string)
		if oid != "wb:4419237301" || lease["needsKiz"] != true || lease["stickerCode"] != "*19237301" {
			t.Fatalf("%v", lease)
		}
		// Ошибки — код и параметры, статус по таблице API.md.
		if r := e.do("POST", "/v1/leases/match", tok, map[string]any{"barcode": "0000000000000", "instanceId": "I9"}); r.status != 404 || r.errCode(t) != "product.unknown" {
			t.Fatalf("%d %s", r.status, r.body)
		}
		if r := e.do("POST", "/v1/orders/"+oid+"/items", tok, map[string]any{"leaseId": lid, "barcode": market.P(4).Barcode}); r.status != 409 || r.errCode(t) != "item.notInOrder" && r.errCode(t) != "kiz.pending" {
			t.Fatalf("%d %s", r.status, r.body)
		}
		if r := e.do("POST", "/v1/orders/"+oid+"/complete", tok, map[string]any{"leaseId": lid}); r.status != 409 || r.errCode(t) != "order.incomplete" {
			t.Fatalf("%d %s", r.status, r.body)
		}
		if r := e.do("POST", "/v1/leases/match", tok, map[string]any{"instanceId": "x"}); r.status != 422 {
			t.Fatal("пустой штрихкод:", r.status)
		}
		code := market.KizFor(1, 0)
		kiz := map[string]any{"leaseId": lid, "kizId": "K1", "cis": market.CIS(code), "gtin": p1.GTIN, "raw": code, "op": "I1:2"}
		after := e.must("POST", "/v1/orders/"+oid+"/kiz", tok, kiz)
		if after["complete"] != true {
			t.Fatal(after)
		}
		// Повтор того же шага с тем же op — тот же результат, а не kiz.used.
		if again := e.must("POST", "/v1/orders/"+oid+"/kiz", tok, kiz); again["complete"] != true {
			t.Fatal(again)
		}
		e.must("POST", "/v1/orders/"+oid+"/sticker-printed", tok, map[string]any{"op": "I1:3"})
		done := e.must("POST", "/v1/orders/"+oid+"/complete", tok, map[string]any{"leaseId": lid})
		if done["status"] != "assembled" {
			t.Fatal(done)
		}
		again := e.must("POST", "/v1/orders/"+oid+"/complete", tok, map[string]any{"leaseId": lid})
		if again["status"] != "assembled" {
			t.Fatal("повтор complete по той же аренде — тот же ответ")
		}
		ov := e.must("GET", "/v1/orders/"+oid, tok, nil)
		if ov["status"] != "assembled" || ov["stickerPrinted"] != true {
			t.Fatal(ov)
		}
		if st := e.must("GET", "/v1/orders/"+oid+"/sticker", tok, nil); st["code"] != "*19237301" || st["format"] != "model" {
			t.Fatal(st)
		}
		if lb := e.must("GET", "/v1/labels/*19237301", tok, nil); lb["orderId"] != oid {
			t.Fatal(lb)
		}
		if r := e.do("GET", "/v1/labels/нет", tok, nil); r.status != 404 {
			t.Fatal(r.status)
		}
		// Лимит организации: заказ в карточке места, настройка accepts=single.
		e.must("PATCH", "/v1/workstations/me", a.ws["WS2"], map[string]any{"accepts": "single", "warehouse": "MSK-1"})
		if r := e.do("PATCH", "/v1/workstations/me", a.ws["WS2"], map[string]any{"accepts": "bogus"}); r.status != 422 {
			t.Fatal(r.status)
		}
		next := e.must("POST", "/v1/leases/next", a.ws["WS2"], map[string]any{"instanceId": "N1"})
		if next["multi"] != false || len(next["order"].(map[string]any)["units"].([]any)) != 0 {
			t.Fatal(next)
		}
		batch := e.must("POST", "/v1/leases/batch", tok, map[string]any{"count": 3, "accepts": "any", "ttlMs": 3600 * 1000})
		leases := batch["leases"].([]any)
		if len(leases) != 3 || len(batch["stickers"].([]any)) != 3 {
			t.Fatal(batch)
		}
		if exp := leases[0].(map[string]any)["expiresAt"].(float64); int64(exp)-e.clock.Now() != 3600*1000 {
			t.Fatalf("ttlMs не применён: %v", exp-float64(e.clock.Now()))
		}
		// Консоль.
		state := e.must("GET", "/v1/state", tok, nil)
		for _, k := range []string{"org", "orders", "leases", "marking", "supplies", "outbox", "products", "counters", "heads", "workstations", "status"} {
			if _, ok := state[k]; !ok {
				t.Errorf("в /v1/state нет %q", k)
			}
		}
		if state["counters"].(map[string]any)["assembled"].(float64) != 1 {
			t.Fatal(state["counters"])
		}
		for _, m := range state["marking"].(map[string]any) {
			if _, leak := m.(map[string]any)["raw"]; leak {
				t.Fatal("криптохвост в /v1/state")
			}
		}
		// Состояние отдаёт организацию с языками.
		if org := state["org"].(map[string]any); org["lang"] != "ru" || org["inn"] != "7700000000" {
			t.Fatal(org)
		}
		sup := e.must("POST", "/v1/supplies", a.admin, map[string]any{"marketplace": "wb"})
		if len(sup["orders"].([]any)) != 1 {
			t.Fatal(sup)
		}
		sid := sup["id"].(string)
		if r := e.do("POST", "/v1/supplies/"+sid+"/close", tok, nil); r.status != 409 || r.errCode(t) != "supply.notAllScanned" {
			t.Fatalf("%d %s", r.status, r.body)
		}
		sc := e.must("POST", "/v1/supplies/"+sid+"/scan", tok, map[string]any{"code": "*19237301"})
		if sc["scanned"] != float64(1) || sc["total"] != float64(1) {
			t.Fatal(sc)
		}
		if closed := e.must("POST", "/v1/supplies/"+sid+"/close", tok, nil); closed["status"] != "closed" {
			t.Fatal(closed)
		}
		if r := e.do("POST", "/v1/orders/"+oid+"/review", tok, map[string]any{"action": "ack"}); r.status != 409 || r.errCode(t) != "order.notInReview" {
			t.Fatalf("%d %s", r.status, r.body)
		}
	})
}

func TestIsolationOverHTTP(t *testing.T) {
	eachEnv(t, true, func(t *testing.T, e *env) {
		a := e.newTenant("Acme", "A1")
		b := e.newTenant("Beta", "B1")
		e.must("POST", "/v1/sync-now", a.admin, nil)
		e.must("POST", "/v1/sync-now", b.admin, nil)
		p1 := market.P(1)

		la := e.must("POST", "/v1/leases/match", a.ws["WS1"], map[string]any{"barcode": p1.Barcode, "instanceId": "I"})
		lb := e.must("POST", "/v1/leases/match", b.ws["WS1"], map[string]any{"barcode": p1.Barcode, "instanceId": "I"})
		if la["leaseId"] == lb["leaseId"] {
			t.Fatal("общая аренда")
		}
		// Токен места A не завершает, не продлевает и не снимает аренду B.
		oid := lb["orderId"].(string)
		bLease := lb["leaseId"].(string)
		if r := e.do("POST", "/v1/leases/"+bLease+"/renew", a.ws["WS1"], nil); r.status != 409 || r.errCode(t) != "lease.expired" {
			t.Fatalf("продление аренды B токеном A: %d %s", r.status, r.body)
		}
		e.do("POST", "/v1/leases/"+bLease+"/release", a.ws["WS1"], map[string]any{"orderId": oid})
		if r := e.do("POST", "/v1/orders/"+oid+"/items", a.ws["WS1"], map[string]any{"leaseId": bLease, "barcode": p1.Barcode}); r.status == 200 {
			t.Fatalf("A добавил товар по аренде B: %s", r.body)
		}
		still := e.must("GET", "/v1/orders/"+oid, b.ws["WS1"], nil)
		if still["status"] != "leased" {
			t.Fatalf("аренда B пострадала от запросов A: %v", still["status"])
		}
		// Админ A не отзывает место B с тем же id и не видит его.
		e.must("POST", "/v1/workstations/WS1/revoke", a.admin, map[string]any{})
		if r := e.do("GET", "/v1/state", a.ws["WS1"], nil); r.status != 403 || r.errCode(t) != "workstation.revoked" {
			t.Fatalf("A1 должно быть отозвано: %d", r.status)
		}
		if r := e.do("GET", "/v1/state", b.ws["WS1"], nil); r.status != 200 {
			t.Fatalf("отзыв в A задел B: %d %s", r.status, r.body)
		}
		wsB := e.do("GET", "/v1/workstations", b.admin, nil)
		if strings.Contains(string(wsB.body), `"revoked":true`) {
			t.Fatal("в списке B отозванное место A")
		}
		// События: отмена в B не видна в потоке A.
		if _, err := e.c.CancelOrder(e.ctx, b.id, oid); err != nil {
			t.Fatal(err)
		}
		evA := e.do("GET", "/v1/events?after=0", a.admin, nil)
		if strings.Contains(string(evA.body), "order.cancelled") {
			t.Fatalf("событие B в потоке A: %s", evA.body)
		}
		evB := e.do("GET", "/v1/events?after=0", b.admin, nil)
		if !strings.Contains(string(evB.body), "order.cancelled") {
			t.Fatalf("нет события в B: %s", evB.body)
		}
		// Токен A не работает как токен администратора B и наоборот.
		if r := e.do("GET", "/v1/workstations", a.ws["WS1"], nil); r.status == 200 {
			t.Fatal("токен места открыл список мест")
		}
		// Журнал: запись A не находится поиском B.
		recs := e.do("GET", "/v1/journal/search?q=wb:4419237301", b.admin, nil)
		if strings.TrimSpace(string(recs.body)) != "[]" {
			t.Fatalf("%s", recs.body)
		}
	})
}

func TestKeysWorkflowsAndUsers(t *testing.T) {
	eachEnv(t, false, func(t *testing.T, e *env) {
		a := e.newTenant("Acme", "A1")
		ws := a.ws["WS1"]
		keys := e.must("GET", "/v1/keys", ws, nil)
		pub, err := sign.ParsePublic(keys["workflowKey"].(string))
		if err != nil || len(keys["orgKey"].(string)) != 64 {
			t.Fatal(err, keys)
		}
		r := e.do("GET", "/v1/workflows", ws, nil)
		var list []struct {
			ID         string
			Version    int
			Definition any
			Signature  string
		}
		if err := json.Unmarshal(r.body, &list); err != nil || len(list) == 0 {
			t.Fatalf("%v %s", err, r.body)
		}
		var fbs = -1
		for i, w := range list {
			if !sign.VerifyJSON(pub, w.Definition, w.Signature) {
				t.Fatalf("подпись определения %s не сходится", w.ID)
			}
			if w.ID == "fbs-packing" {
				fbs = i
			}
		}
		if fbs < 0 {
			t.Fatal("нет определения fbs-packing")
		}
		// Правка определения ломает подпись.
		def := list[fbs].Definition.(map[string]any)
		def["initial"] = "finish_order"
		if sign.VerifyJSON(pub, def, list[fbs].Signature) {
			t.Fatal("подделанное определение прошло проверку")
		}

		// Люди организации: PIN приходит хешем, а список виден месту.
		e.must("PUT", "/v1/users/U7", a.admin, map[string]any{"name": "Анна", "role": "supervisor", "lang": "ru", "pin": map[string]any{"salt": "s", "hash": "h"}, "cardVersion": 2})
		if r := e.do("PUT", "/v1/users/U8", ws, map[string]any{"name": "x", "role": "operator"}); r.status != 403 {
			t.Fatal("место правит людей:", r.status)
		}
		if r := e.do("PUT", "/v1/users/U8", a.admin, map[string]any{"name": "x", "role": "бог"}); r.status != 422 {
			t.Fatal(r.status)
		}
		var us []map[string]any
		_ = json.Unmarshal(e.do("GET", "/v1/users", ws, nil).body, &us)
		found := false
		for _, u := range us {
			if u["id"] == "U7" {
				found = true
				if u["role"] != "supervisor" || u["cardVersion"] != float64(2) || u["pin"].(map[string]any)["hash"] != "h" {
					t.Fatal(u)
				}
			}
		}
		if !found {
			t.Fatal("нет U7", us)
		}
		// PIN сохраняется, если в обновлении его нет.
		e.must("PUT", "/v1/users/U7", a.admin, map[string]any{"name": "Анна П.", "role": "supervisor", "cardVersion": 3})
		_ = json.Unmarshal(e.do("GET", "/v1/users", ws, nil).body, &us)
		for _, u := range us {
			if u["id"] == "U7" && (u["pin"] == nil || u["name"] != "Анна П.") {
				t.Fatal(u)
			}
		}
	})
}

func TestLocalTokenMode(t *testing.T) {
	eachEnv(t, true, func(t *testing.T, e *env) {
		const local = "pier-issued-token-abcdef"
		srv := httptest.NewServer(api.New(e.c, e.live, api.Config{LocalToken: local, WorkflowKey: e.wfKey.Public()}).Handler())
		defer srv.Close()
		call := func(method, path, tok string, body any) (int, map[string]any) {
			raw, _ := json.Marshal(body)
			req, _ := http.NewRequest(method, srv.URL+path, bytes.NewReader(raw))
			req.Header.Set("Authorization", "Bearer "+tok)
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			var m map[string]any
			_ = json.NewDecoder(res.Body).Decode(&m)
			return res.StatusCode, m
		}
		if st, _ := call("GET", "/v1/state", local, nil); st != 403 {
			t.Fatalf("до создания организации токен Pier ничего не открывает: %d", st)
		}
		st, o := call("POST", "/v1/orgs", local, map[string]any{"name": "Solo", "inn": "1"})
		if st != 200 || o["orgId"] == nil {
			t.Fatal(st, o)
		}
		if st, _ := call("POST", "/v1/orgs", local, map[string]any{"name": "Второй"}); st != 403 {
			t.Fatal("вторая организация в локальную базу:", st)
		}
		// Токен Pier — администратор единственной организации.
		st, code := call("POST", "/v1/registration-codes", local, map[string]any{})
		if st != 200 || len(code["code"].(string)) != 6 {
			t.Fatal(st, code)
		}
		if st, _ := call("GET", "/v1/state", "чужой-токен", nil); st != 401 {
			t.Fatal(st)
		}
	})
}

// sseEvent — разобранное событие потока.
type sseEvent struct{ id, typ, data string }

func readSSE(t *testing.T, srv *httptest.Server, token, lastID string, n int, trigger func()) []sseEvent {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", srv.URL+"/v1/events", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "text/event-stream")
	if lastID != "" {
		req.Header.Set("Last-Event-ID", lastID)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if ct := res.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("Content-Type %q", ct)
	}
	if trigger != nil {
		go func() { time.Sleep(200 * time.Millisecond); trigger() }()
	}
	var out []sseEvent
	cur := sseEvent{}
	sc := bufio.NewScanner(res.Body)
	for sc.Scan() {
		line := sc.Text()
		switch {
		case line == "":
			if cur.typ != "" {
				out = append(out, cur)
				if len(out) >= n {
					return out
				}
			}
			cur = sseEvent{}
		case strings.HasPrefix(line, "id: "):
			cur.id = line[4:]
		case strings.HasPrefix(line, "event: "):
			cur.typ = line[7:]
		case strings.HasPrefix(line, "data: "):
			cur.data = line[6:]
		}
	}
	return out
}

func TestSSEWithLastEventIDAndPolling(t *testing.T) {
	eachEnv(t, true, func(t *testing.T, e *env) {
		a := e.newTenant("Acme", "A1")
		e.must("POST", "/v1/sync-now", a.admin, nil)
		l := e.must("POST", "/v1/leases/match", a.ws["WS1"], map[string]any{"barcode": market.P(1).Barcode, "instanceId": "I"})
		oid := l["orderId"].(string)
		if _, err := e.c.CancelOrder(e.ctx, a.id, oid); err != nil {
			t.Fatal(err)
		}
		// Повторное подключение с Last-Event-ID=0 получает пропущенное.
		got := readSSE(t, e.srv, a.ws["WS1"], "0", 2, nil)
		var cancelled *sseEvent
		for i := range got {
			if got[i].typ == "order.cancelled" {
				cancelled = &got[i]
			}
		}
		if cancelled == nil {
			t.Fatalf("нет order.cancelled: %+v", got)
		}
		var d map[string]any
		_ = json.Unmarshal([]byte(cancelled.data), &d)
		if d["orderId"] != oid || d["workstation"] != "WS1" || d["wasStatus"] != "leased" || d["stickerPrinted"] != false {
			t.Fatalf("%v", d)
		}
		// Подключение с id последнего события пропущенное не повторяет, а живое доставляет.
		poll := e.do("GET", "/v1/events?after=0", a.ws["WS1"], nil)
		var list []struct {
			ID   int64
			Type string
		}
		_ = json.Unmarshal(poll.body, &list)
		last := list[len(list)-1].ID
		live := readSSE(t, e.srv, a.ws["WS1"], itoa(last), 1, func() {
			_, _ = e.c.CancelOrder(e.ctx, a.id, "wb:4419237302")
		})
		if len(live) != 1 || live[0].typ == "" {
			t.Fatalf("%+v", live)
		}
		hasCancel := false
		for _, ev := range live {
			if ev.typ == "order.cancelled" && strings.Contains(ev.data, "4419237302") {
				hasCancel = true
			}
		}
		if !hasCancel && live[0].typ != "changed" {
			t.Fatalf("%+v", live)
		}
		// Опрос after=<id> возвращает только новое.
		poll = e.do("GET", "/v1/events?after="+itoa(last), a.ws["WS1"], nil)
		var newer []map[string]any
		_ = json.Unmarshal(poll.body, &newer)
		for _, ev := range newer {
			if ev["id"].(float64) <= float64(last) {
				t.Fatalf("старое событие в опросе: %v", ev)
			}
		}
	})
}

func itoa(n int64) string { b, _ := json.Marshal(n); return string(b) }

func TestOrgUrgentSettings(t *testing.T) {
	eachEnv(t, false, func(t *testing.T, e *env) {
		a := e.newTenant("Acme", "WS1")
		o := e.must("PATCH", "/v1/orgs/me", a.admin, map[string]any{"urgentHours": 6, "urgentPolicy": "block"})
		s := o["settings"].(map[string]any)
		if s["urgentHours"] != float64(6) || s["urgentPolicy"] != "block" {
			t.Fatal(s)
		}
		// Частичное обновление не сбрасывает остальное, настройка переживает чтение.
		e.must("PATCH", "/v1/orgs/me", a.admin, map[string]any{"deferKizCheck": true})
		s = e.must("GET", "/v1/orgs/me", a.admin, nil)["settings"].(map[string]any)
		if s["urgentHours"] != float64(6) || s["urgentPolicy"] != "block" || s["deferKizCheck"] != true {
			t.Fatal(s)
		}
		for _, bad := range []map[string]any{{"urgentPolicy": "strict"}, {"urgentHours": -1}, {"urgentHours": 100000}} {
			if r := e.do("PATCH", "/v1/orgs/me", a.admin, bad); r.status != 422 || r.errCode(t) != "request.invalid" {
				t.Fatalf("%v → %d %s", bad, r.status, r.body)
			}
		}
		// Невалидное тело ничего не записало.
		s = e.must("GET", "/v1/orgs/me", a.admin, nil)["settings"].(map[string]any)
		if s["urgentPolicy"] != "block" {
			t.Fatal(s)
		}
	})
}
