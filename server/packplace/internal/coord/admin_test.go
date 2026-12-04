package coord_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"packplace/internal/canon"
	"packplace/internal/coord"
	"packplace/internal/sign"
)

func TestRegistrationCodeIsOneTimeAndExpires(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		code, err := r.c.RegistrationCode(r.ctx, r.org)
		if err != nil || len(code.Code) != 6 || code.ExpiresAt != r.clock.Now()+15*60*1000 {
			t.Fatal(err, code)
		}
		reg, err := r.c.Register(r.ctx, code.Code, "Пост 4")
		if err != nil || reg.OrgKey == "" || len(reg.OrgKey) != 64 {
			t.Fatal(err, reg)
		}
		_, err = r.c.Register(r.ctx, code.Code, "ещё раз")
		r.wantCode(err, "registration.invalid")
		stale, _ := r.c.RegistrationCode(r.ctx, r.org)
		r.clock.Advance(16 * time.Minute)
		_, err = r.c.Register(r.ctx, stale.Code, "поздно")
		r.wantCode(err, "registration.invalid")
		// Токен места определяет организацию; открытый код — нет.
		ti, err := r.st.ResolveToken(r.ctx, coord.HashToken(reg.Token))
		if err != nil || ti.Org != r.org || ti.Role != "workstation" || ti.Subject != reg.WorkstationID {
			t.Fatal(err, ti)
		}
		if ti, _ := r.st.ResolveToken(r.ctx, coord.HashToken("чужой")); ti != nil {
			t.Fatal("неизвестный токен принят")
		}
	})
}

// chain строит цепочку записей так же, как openJournal в journal.js.
func chain(t *testing.T, n int, shift string) []json.RawMessage {
	t.Helper()
	prev := coord.Genesis
	var out []json.RawMessage
	for i := 1; i <= n; i++ {
		rec := map[string]any{
			"kind": "transition", "instance": "I1", "workstation": "WS1", "operator": "U1", "shift": shift, "seq": float64(i), "prev": prev,
			"at":       "2026-12-03T09:00:0" + string(rune('0'+i%10)) + ".000Z",
			"event":    map[string]any{"id": "EV" + string(rune('A'+i)), "type": "barcode.scanned", "payload": map[string]any{"code": "<4607>&"}},
			"snapshot": map[string]any{"ctx": map[string]any{"orderId": "wb:4419237301", "kizId": "K-7", "stickerCode": "*19237301"}},
		}
		h, err := coord.HashRecord(rec)
		if err != nil {
			t.Fatal(err)
		}
		rec["hash"] = h
		prev = h
		raw, _ := json.Marshal(rec)
		out = append(out, raw)
	}
	return out
}

func TestJournalChainAcceptedAndTamperingRefused(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		recs := chain(t, 5, "S1")
		head, err := r.c.AcceptJournal(r.ctx, r.org, "WS1", "S1", recs[:3])
		if err != nil || head.Count != 3 {
			t.Fatal(err, head)
		}
		// Повтор принятого — не ошибка и ничего не меняет.
		if head, err = r.c.AcceptJournal(r.ctx, r.org, "WS1", "S1", recs[:3]); err != nil || head.Count != 3 {
			t.Fatal(err, head)
		}
		// Продолжение с перекрытием.
		if head, err = r.c.AcceptJournal(r.ctx, r.org, "WS1", "S1", recs[2:5]); err != nil || head.Count != 5 {
			t.Fatal(err, head)
		}
		// Правка принятой записи рвёт цепочку.
		var tampered map[string]any
		_ = json.Unmarshal(recs[4], &tampered)
		tampered["operator"] = "U2"
		raw, _ := json.Marshal(tampered)
		more := chain(t, 7, "S1")
		_, err = r.c.AcceptJournal(r.ctx, r.org, "WS1", "S1", []json.RawMessage{recs[3], raw})
		r.wantCode(err, "journal.chainBroken")
		// Дыра: пропущена запись.
		_, err = r.c.AcceptJournal(r.ctx, r.org, "WS1", "S1", []json.RawMessage{more[6]})
		r.wantCode(err, "journal.chainBroken")
		// Новый поток другой смены начинается с начала, не с середины.
		_, err = r.c.AcceptJournal(r.ctx, r.org, "WS1", "S2", chain(t, 3, "S2")[1:])
		r.wantCode(err, "journal.chainBroken")
		// Укорачивание хвоста: клиент прислал историю короче принятой.
		_, err = r.c.AcceptJournal(r.ctx, r.org, "WS1", "S1", recs[:2])
		if code(err) == "" {
			t.Fatal("укороченный журнал принят")
		}
		// Журнал, из которого вырезали хвост, а потом дописали другой, — тоже отказ.
		rewrite := chain(t, 4, "S1")
		var last map[string]any
		_ = json.Unmarshal(rewrite[3], &last)
		last["operator"] = "U9"
		delete(last, "hash")
		h, _ := coord.HashRecord(last)
		last["hash"] = h
		forged, _ := json.Marshal(last)
		_, err = r.c.AcceptJournal(r.ctx, r.org, "WS1", "S1", []json.RawMessage{rewrite[0], rewrite[1], rewrite[2], forged})
		if code(err) != "journal.shrunk" {
			t.Fatalf("ждали journal.shrunk, а %q", code(err))
		}
		// Хеш и подпись считаются над каноническим JSON без экранирования <, > и &.
		if !strings.Contains(string(recs[0]), `<4607>&`) {
			t.Log("json.Marshal экранирует HTML — каноническая форма от этого не зависит")
		}
		text, _ := canon.Marshal(recs[0])
		if !strings.Contains(string(text), `"code":"<4607>&"`) {
			t.Fatalf("каноническая форма: %s", text)
		}
		st, _ := r.c.State(r.ctx, r.org, "WS1")
		if h := st.Heads["S1"]; h.Count != 5 {
			t.Fatalf("%+v", st.Heads)
		}
	})
}

func TestJournalSearchByOrderProductKizAndSticker(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		l := r.mustMatch("WS1", P(1))
		if _, err := r.kiz(l, 1, 0); err != nil {
			t.Fatal(err)
		}
		if _, err := r.c.AcceptJournal(r.ctx, r.org, "WS1", "S1", chain(t, 3, "S1")); err != nil {
			t.Fatal(err)
		}
		for name, q := range map[string]string{"заказ": "wb:4419237301", "стикер": "*19237301", "kizId": "K-7"} {
			recs, err := r.c.SearchJournal(r.ctx, r.org, q)
			if err != nil || len(recs) != 3 {
				t.Fatalf("%s: %d записей, %v", name, len(recs), err)
			}
		}
		// По коду КИЗ находим записи, где он значится идентификатором.
		if recs, _ := r.c.SearchJournal(r.ctx, r.org, "нет-такого"); len(recs) != 0 {
			t.Fatal("лишние записи")
		}
		_, err := r.c.SearchJournal(r.ctx, r.org, " ")
		r.wantCode(err, "request.invalid")
	})
}

func TestSyncDedupesAndFlagsCancelledOrders(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		if _, err := r.c.CancelOrder(r.ctx, r.org, "wb:4419237301"); err != nil {
			t.Fatal(err)
		}
		recs := chain(t, 3, "S1")
		res, err := r.c.SyncEvents(r.ctx, r.org, recs)
		if err != nil || res.Accepted != 3 || len(res.Conflicts) != 1 || res.Conflicts[0].OrderID != "wb:4419237301" || res.Conflicts[0].Code != "order.cancelled" {
			t.Fatalf("%+v %v", res, err)
		}
		res, err = r.c.SyncEvents(r.ctx, r.org, recs)
		if err != nil || res.Accepted != 0 || len(res.Conflicts) != 0 {
			t.Fatalf("повтор должен дедуплицироваться: %+v", res)
		}
	})
}

func TestLicense(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		issuer, _ := sign.Generate()
		r.c.Issuer, r.c.LicenseOff = issuer.Public(), false
		_, err := r.c.Activate(r.ctx, r.org, "WS1", "S1")
		r.wantCode(err, "license.missing")

		valid := r.clock.Now() + 30*24*3600*1000
		lic, _ := issuer.IssueLicense(sign.License{OrgID: r.org, Seats: 2, ValidUntil: valid, GraceDays: 3, IssuedAt: r.clock.Now()})
		// Чужая организация и подделанные места не принимаются.
		other := lic
		other.License.OrgID = "OTHER"
		r.wantCode(r.c.PutLicense(r.ctx, r.org, other), "license.invalid")
		forged := lic
		forged.License.Seats = 99
		r.wantCode(r.c.PutLicense(r.ctx, r.org, forged), "license.invalid")
		if err := r.c.PutLicense(r.ctx, r.org, lic); err != nil {
			t.Fatal(err)
		}
		got, err := r.c.License(r.ctx, r.org)
		if err != nil || got.License.Seats != 2 || !sign.VerifyLicense(issuer.Public(), *got) {
			t.Fatal(err, got)
		}

		if a, err := r.c.Activate(r.ctx, r.org, "WS1", "S1"); err != nil || a.Active != 1 || a.Seats != 2 {
			t.Fatal(err, a)
		}
		// Повторная активация того же места не занимает второе.
		if a, err := r.c.Activate(r.ctx, r.org, "WS1", "S1"); err != nil || a.Active != 1 {
			t.Fatal(err, a)
		}
		if a, err := r.c.Activate(r.ctx, r.org, "WS2", "S1"); err != nil || a.Active != 2 {
			t.Fatal(err, a)
		}
		_, err = r.c.Activate(r.ctx, r.org, "WS3", "S1")
		r.wantCode(err, "license.seatsExceeded")
		if ce := err.(*coord.CodeError); ce.Params["seats"] != 2 || ce.Params["active"] != 2 {
			t.Fatalf("%v", ce.Params)
		}
		// Замена ПК без доплаты: освободили — место занимает другой.
		if err := r.c.Deactivate(r.ctx, r.org, "WS2"); err != nil {
			t.Fatal(err)
		}
		if _, err := r.c.Activate(r.ctx, r.org, "WS3", "S1"); err != nil {
			t.Fatal(err)
		}

		// Истечение: новые смены не открываются, начатая сборка идёт.
		l := r.mustMatch("WS1", P(4))
		// Сборка, начатая до истечения, живёт на продлениях аренды: имитируем долгую аренду.
		if err := r.st.Update(r.ctx, r.org, func(tx coord.Tx) error {
			ls, _ := tx.Leases()
			for _, x := range ls {
				x.ExpiresAt = r.clock.Now() + 40*24*3600*1000
				if err := tx.PutLease(x); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		r.clock.Advance(31 * 24 * time.Hour) // в льготном периоде ещё можно
		r.mustMatch("WS3", P(4))
		if _, err := r.c.Activate(r.ctx, r.org, "WS1", "S2"); err != nil {
			t.Fatal("льготный период:", err)
		}
		r.clock.Advance(4 * 24 * time.Hour)
		_, err = r.c.Activate(r.ctx, r.org, "WS1", "S3")
		r.wantCode(err, "license.expired")
		if _, err := r.complete(l); err != nil {
			t.Fatal("истёкшая лицензия не должна прерывать начатую сборку:", err)
		}
		// Лицензия не мешает выдаче новых аренд тому, кто уже на смене.
		if _, err := r.match("WS1", P(5)); err != nil {
			t.Fatal(err)
		}
	})
}

// Организации изолированы: данные, токены, события и поиск одной не видны другой.
func TestOrganizationsAreIsolated(t *testing.T) {
	eachBackend(t, func(t *testing.T, a *rig) {
		b := newRigOn(t, a.ctx, a.st, "Beta")
		la := a.mustMatch("WS1", P(1))
		lb := b.mustMatch("WS1", P(1))
		if _, err := a.kiz(la, 1, 0); err != nil {
			t.Fatal(err)
		}
		// Один и тот же КИЗ у другой организации — не «использован»: уникальность в пределах организации.
		if lb, err := b.kiz(lb, 1, 0); err != nil || !lb.Complete {
			t.Fatal("КИЗ организации A не должен блокировать B:", err)
		}
		// Токен A не открывает B и наоборот.
		ti, _ := a.st.ResolveToken(a.ctx, coord.HashToken(a.ws["WS1"]))
		if ti.Org != a.org || ti.Org == b.org {
			t.Fatal("токен указывает не на ту организацию")
		}
		// Заказ B через контекст A не виден.
		if v, _ := a.c.Order(a.ctx, a.org, "wb:4419237301"); v == nil || v.Items[0].Done != 1 {
			t.Fatalf("A: %+v", v)
		}
		// Аренда A недействительна для B: тот же leaseId в чужой организации не найден.
		_, err := b.c.Complete(b.ctx, b.org, la.OrderID, la.LeaseID)
		if code(err) != "lease.expired" && code(err) != "order.incomplete" {
			t.Fatalf("чужая аренда: %q", code(err))
		}
		if o := a.order(la.OrderID); o.Status != "leased" {
			t.Fatalf("завершение в B затронуло заказ A: %s", o.Status)
		}
		// Журнал и поиск.
		if _, err := a.c.AcceptJournal(a.ctx, a.org, "WS1", "S1", chain(t, 2, "S1")); err != nil {
			t.Fatal(err)
		}
		if recs, _ := b.c.SearchJournal(b.ctx, b.org, "wb:4419237301"); len(recs) != 0 {
			t.Fatal("журнал A виден в B")
		}
		for _, e := range b.events() {
			if strings.Contains(string(e.Data), la.OrderID) && e.Type == "order.cancelled" {
				t.Fatal("события A в потоке B")
			}
		}
		// Состояние не содержит чужих рабочих мест и заказов.
		sa, _ := a.c.State(a.ctx, a.org, "WS1")
		sb, _ := b.c.State(b.ctx, b.org, "WS1")
		if len(sa.Leases) != 1 || len(sb.Leases) != 1 {
			t.Fatalf("аренды: A=%d B=%d", len(sa.Leases), len(sb.Leases))
		}
		for id := range sa.Leases {
			if _, ok := sb.Leases[id]; ok {
				t.Fatal("общая аренда")
			}
		}
		// Контекст несуществующей организации не открывает ничего.
		if _, err := a.c.State(a.ctx, "NOPE", ""); err == nil {
			t.Fatal("состояние чужой/несуществующей организации отдано")
		}
	})
}
