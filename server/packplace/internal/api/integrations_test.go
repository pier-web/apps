package api_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"packplace/internal/coord"
	"packplace/internal/market"
)

func TestWildberriesTokenIsEncryptedAndPolled(t *testing.T) {
	eachEnv(t, false, func(t *testing.T, e *env) {
		var mu sync.Mutex
		var auth []string
		cancelled := false
		wb := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			auth = append(auth, r.Header.Get("Authorization"))
			c := cancelled
			mu.Unlock()
			switch r.URL.Path {
			case "/api/v3/orders/new":
				io.WriteString(w, `{"orders":[{"id":501,"createdAt":"2026-12-03T05:00:00Z","skus":["4607000000042"],"article":"MUG","requiredMeta":[]},{"id":502,"createdAt":"2026-12-03T05:05:00Z","skus":["4607000000042"],"article":"MUG"}]}`)
			case "/api/v3/orders/stickers":
				io.WriteString(w, `{"stickers":[{"orderId":501,"file":"AAAA","barcode":"*501"},{"orderId":502,"file":"AAAA","barcode":"*502"}]}`)
			case "/api/v3/orders/status":
				s := "waiting"
				if c {
					s = "canceled"
				}
				io.WriteString(w, `{"orders":[{"id":501,"supplierStatus":"new","wbStatus":"`+s+`"},{"id":502,"supplierStatus":"new","wbStatus":"waiting"}]}`)
			default:
				w.WriteHeader(204)
			}
		}))
		defer wb.Close()
		e.live.WBBase = wb.URL
		a := e.newTenant("Acme", "A1")
		const tokenText = "wb-super-secret-token-123"
		if r := e.do("PUT", "/v1/integrations/wb", a.ws["WS1"], map[string]any{"enabled": true, "token": tokenText}); r.status != 403 {
			t.Fatal("место настраивает интеграции:", r.status)
		}
		e.must("PUT", "/v1/integrations/wb", a.admin, map[string]any{"enabled": true, "token": tokenText})

		// Секрет лежит шифртекстом и в ответах API не появляется.
		var ct string
		_ = e.st.View(e.ctx, a.id, func(tx coord.Tx) error {
			s, _ := tx.Secret("wb")
			ct = s.Ciphertext
			return nil
		})
		if ct == "" || strings.Contains(ct, tokenText) {
			t.Fatalf("токен в базе: %q", ct)
		}
		list := e.do("GET", "/v1/integrations", a.ws["WS1"], nil)
		if strings.Contains(string(list.body), tokenText) || strings.Contains(string(list.body), ct) {
			t.Fatalf("секрет в GET /v1/integrations: %s", list.body)
		}
		if w := list.json(t)["wb"].(map[string]any); w["enabled"] != true {
			t.Fatal(w)
		}

		e.must("POST", "/v1/sync-now", a.admin, nil)
		mu.Lock()
		for _, h := range auth {
			if h != tokenText {
				t.Fatalf("Authorization %q", h)
			}
		}
		mu.Unlock()
		st := e.must("GET", "/v1/state", a.admin, nil)
		if len(st["orders"].(map[string]any)) != 2 {
			t.Fatalf("%v", st["orders"])
		}
		if wbState := e.must("GET", "/v1/integrations", a.admin, nil)["wb"].(map[string]any)["state"]; wbState != "online" {
			t.Fatal(wbState)
		}
		// Предзагрузка стикеров: к моменту скана товара стикер уже у координатора.
		l := e.must("POST", "/v1/leases/match", a.ws["WS1"], map[string]any{"barcode": "4607000000042", "instanceId": "I"})
		if l["stickerCode"] != "*501" {
			t.Fatal(l)
		}
		// Отмена на площадке → SSE order.cancelled.
		mu.Lock()
		cancelled = true
		mu.Unlock()
		e.must("POST", "/v1/sync-now", a.admin, nil)
		ev := e.do("GET", "/v1/events?after=0", a.admin, nil)
		if !strings.Contains(string(ev.body), `"orderId":"wb:501"`) || !strings.Contains(string(ev.body), `"workstation":"WS1"`) {
			t.Fatalf("%s", ev.body)
		}
		// Выключили интеграцию — опрос прекращается.
		e.must("PUT", "/v1/integrations/wb", a.admin, map[string]any{"enabled": false})
		mu.Lock()
		n := len(auth)
		mu.Unlock()
		e.must("POST", "/v1/sync-now", a.admin, nil)
		mu.Lock()
		defer mu.Unlock()
		if len(auth) != n {
			t.Fatal("отключённая интеграция опрошена")
		}
	})
}

func TestGismtTokenStaysOnServer(t *testing.T) {
	eachEnv(t, false, func(t *testing.T, e *env) {
		var mu sync.Mutex
		var bearers []string
		var signed string
		gis := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/auth/key"):
				io.WriteString(w, `{"uuid":"UU-1","data":"TO-SIGN"}`)
			case strings.HasSuffix(r.URL.Path, "/auth/simpleSignIn"):
				var b struct{ UUID, Data string }
				json.NewDecoder(r.Body).Decode(&b)
				mu.Lock()
				signed = b.UUID + "/" + b.Data
				mu.Unlock()
				io.WriteString(w, `{"token":"gis-token-777"}`)
			case strings.HasSuffix(r.URL.Path, "/cises/info"):
				mu.Lock()
				bearers = append(bearers, r.Header.Get("Authorization"))
				mu.Unlock()
				io.WriteString(w, `[{"cisInfo":{"status":"INTRODUCED","ownerInn":"7700000000"}}]`)
			}
		}))
		defer gis.Close()
		e.live.GismtBase = gis.URL
		a := e.newTenant("Acme", "A1")
		// Каталог без демо: заказ даёт тест через координатор.
		if err := e.st.Update(e.ctx, a.id, func(tx coord.Tx) error {
			_ = tx.PutProduct("4607000000011", coord.Product{"barcode": "4607000000011", "gtin": "04607000000011", "marked": true})
			return tx.PutOrder(&coord.Order{ID: "wb:1", Marketplace: "wb", ExternalID: "1", CreatedAt: "2026-12-03T05:00:00Z", Status: "new", Items: []coord.OrderItem{{Barcode: "4607000000011", Qty: 1}}, Units: []coord.Unit{}, Ops: []string{}})
		}); err != nil {
			t.Fatal(err)
		}
		signer := e.must("POST", "/v1/tokens", a.admin, map[string]any{"role": "signer", "name": "Подписант"})["token"].(string)
		e.must("PUT", "/v1/integrations/gismt", a.admin, map[string]any{"enabled": true})

		if st := e.must("GET", "/v1/gismt/status", a.ws["WS1"], nil); st["state"] != "none" {
			t.Fatal(st)
		}
		// Без токена ГИС МТ проверка КИЗ недоступна, а не «код плохой».
		l := e.must("POST", "/v1/leases/match", a.ws["WS1"], map[string]any{"barcode": "4607000000011", "instanceId": "I"})
		kiz := func(id string) resp {
			code := market.MakeKiz("04607000000011", id)
			return e.do("POST", "/v1/orders/wb:1/kiz", a.ws["WS1"], map[string]any{"leaseId": l["leaseId"], "kizId": "K" + id, "cis": market.CIS(code), "gtin": "04607000000011", "raw": code})
		}
		if r := kiz("S0"); r.status != 503 || r.errCode(t) != "kiz.checkUnavailable" {
			t.Fatalf("%d %s", r.status, r.body)
		}
		if r := e.do("GET", "/v1/gismt/auth-key", a.ws["WS1"], nil); r.status != 403 {
			t.Fatal("место сборщика получило данные для подписи:", r.status)
		}
		key := e.must("GET", "/v1/gismt/auth-key", signer, nil)
		if key["uuid"] != "UU-1" || key["data"] != "TO-SIGN" {
			t.Fatal(key)
		}
		in := e.must("POST", "/v1/gismt/sign-in", signer, map[string]any{"uuid": "UU-1", "signature": "CADES-SIG"})
		exp := int64(in["expiresAt"].(float64))
		if exp-e.clock.Now() != 10*3600*1000 {
			t.Fatalf("токен живёт 10 часов, а %d мс", exp-e.clock.Now())
		}
		mu.Lock()
		if signed != "UU-1/CADES-SIG" {
			t.Fatal(signed)
		}
		mu.Unlock()
		// Ответы API токен ГИС МТ не содержат; в базе он шифртекстом.
		for _, tok := range []string{signer, a.ws["WS1"], a.admin} {
			for _, path := range []string{"/v1/gismt/status", "/v1/integrations", "/v1/state"} {
				if r := e.do("GET", path, tok, nil); strings.Contains(string(r.body), "gis-token-777") {
					t.Fatalf("токен ГИС МТ в %s", path)
				}
			}
		}
		var ct string
		_ = e.st.View(e.ctx, a.id, func(tx coord.Tx) error { s, _ := tx.Secret("gismt"); ct = s.Ciphertext; return nil })
		if ct == "" || strings.Contains(ct, "gis-token-777") {
			t.Fatal("токен ГИС МТ не зашифрован")
		}
		if st := e.must("GET", "/v1/gismt/status", a.ws["WS1"], nil); st["state"] != "online" || int64(st["expiresAt"].(float64)) != exp || int64(st["warnAt"].(float64)) != exp-3600*1000 {
			t.Fatal(st)
		}
		// Проверка идёт с серверным токеном.
		if r := kiz("S1"); r.status != 200 {
			t.Fatalf("%d %s", r.status, r.body)
		}
		mu.Lock()
		if len(bearers) != 1 || bearers[0] != "Bearer gis-token-777" {
			t.Fatal(bearers)
		}
		mu.Unlock()

		// За час до истечения — предупреждение в SSE; повторно не шлётся.
		e.clock.Advance(9*time.Hour + 30*time.Minute)
		for i := 0; i < 2; i++ {
			if err := e.live.WarnExpiring(e.ctx, a.id); err != nil {
				t.Fatal(err)
			}
		}
		ev := e.do("GET", "/v1/events?after=0", a.admin, nil)
		if n := strings.Count(string(ev.body), "gismt.expiring"); n != 1 {
			t.Fatalf("gismt.expiring %d раз: %s", n, ev.body)
		}
		// Истёк — Degraded: kiz.checkUnavailable.
		e.clock.Advance(time.Hour)
		if st := e.must("GET", "/v1/gismt/status", a.ws["WS1"], nil); st["state"] != "degraded" {
			t.Fatal(st)
		}
		l2 := e.must("POST", "/v1/leases/match", a.ws["WS1"], map[string]any{"barcode": "4607000000011", "instanceId": "I2"})
		_ = l2
	})
}
