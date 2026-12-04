package coord_test

import (
	"strings"
	"testing"
	"time"

	"packplace/internal/coord"
	"packplace/internal/market"
)

func (r *rig) assembleP1() *coord.Order {
	l := r.mustMatch("WS1", P(1))
	l, err := r.kiz(l, 1, 0)
	if err != nil {
		r.t.Fatal(err)
	}
	if _, err := r.complete(l); err != nil {
		r.t.Fatal(err)
	}
	return r.order(l.OrderID)
}

func TestReturnFlowAndDocument(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		// Заказ, который ещё не собран, вернуть нельзя; чужой стикер — неизвестная посылка.
		_, err := r.c.OpenReturn(r.ctx, r.org, "*19237302", "WS1", "ret-0")
		r.wantCode(err, "return.notShipped")
		_, err = r.c.OpenReturn(r.ctx, r.org, "нет", "WS1", "ret-0")
		r.wantCode(err, "return.unknownParcel")

		order := r.assembleP1()
		v, err := r.c.OpenReturn(r.ctx, r.org, order.Sticker.Code, "WS1", "ret-1")
		if err != nil || v.Status != "open" || len(v.Expected) != 1 || v.ExternalID != "4419237301" {
			t.Fatal(err, v)
		}
		if again, _ := r.c.OpenReturn(r.ctx, r.org, order.Sticker.Code, "WS1", "ret-1"); again.ReturnID != v.ReturnID {
			t.Fatal("повтор по instanceId — тот же возврат")
		}
		if v, err = r.c.ReturnItem(r.ctx, r.org, v.ReturnID, P(1).Barcode, "a"); err != nil || !v.Items[0].InOrder || !v.NeedsKiz {
			t.Fatal(err, v)
		}
		// Товар не из заказа принимается с пометкой.
		if v, err = r.c.ReturnItem(r.ctx, r.org, v.ReturnID, P(4).Barcode, "b"); err != nil || v.Items[1].InOrder {
			t.Fatal(err)
		}
		if again, _ := r.c.ReturnItem(r.ctx, r.org, v.ReturnID, P(4).Barcode, "b"); len(again.Items) != 2 {
			t.Fatal("повтор op добавил позицию")
		}
		kz := market.KizFor(1, 0)
		req := coord.ReturnKizReq{ReturnID: v.ReturnID, KizID: "R1", CIS: market.CIS(kz), GTIN: P(1).GTIN, Raw: kz, Op: "c"}
		bad := req
		bad.GTIN = P(2).GTIN
		_, err = r.c.ReturnKiz(r.ctx, r.org, bad)
		r.wantCode(err, "kiz.wrongGtin")
		if v, err = r.c.ReturnKiz(r.ctx, r.org, req); err != nil || v.Items[0].KizMatches == nil || !*v.Items[0].KizMatches || v.NeedsKiz {
			t.Fatal(err, v)
		}
		if v, err = r.c.ReturnCondition(r.ctx, r.org, v.ReturnID, "good", "d"); err != nil || v.Status != "open" {
			t.Fatal(err, v)
		}
		if v, err = r.c.ReturnCondition(r.ctx, r.org, v.ReturnID, "wrongItem", "e"); err != nil || v.Status != "quarantine" {
			t.Fatal(err, v)
		}
		_, err = r.c.ReturnItem(r.ctx, r.org, v.ReturnID, P(1).Barcode, "f")
		r.wantCode(err, "return.notOpen")

		// Решения старшего.
		r.wantCode(r.c.ResolveReturn(r.ctx, r.org, v.ReturnID, 1, "restock"), "return.notGood")
		r.wantCode(r.c.ResolveReturn(r.ctx, r.org, v.ReturnID, 7, "restock"), "return.unknown")
		if err := r.c.ResolveReturn(r.ctx, r.org, v.ReturnID, 1, "writeOff"); err != nil {
			t.Fatal(err)
		}
		if err := r.c.ResolveReturn(r.ctx, r.org, v.ReturnID, 0, "restock"); err != nil {
			t.Fatal(err)
		}
		v, _ = r.c.Return(r.ctx, r.org, v.ReturnID)
		if v.Status != "resolved" || v.Items[0].DocumentID == "" {
			t.Fatalf("%+v", v)
		}

		// Документ: содержимое, подпись, отправка через очередь.
		docs, _ := r.c.Documents(r.ctx, r.org)
		if len(docs) != 1 || docs[0].Status != "draft" || docs[0].Type != "LP_RETURN" || docs[0].Title.Code != "doc.LP_RETURN" {
			t.Fatalf("%+v", docs)
		}
		id := docs[0].ID
		content, err := r.c.DocumentContent(r.ctx, r.org, id)
		want := `{"trade_participant_inn":"7700000000","return_type":"RETAIL_RETURN","products":[{"ki":"` + market.CIS(kz) + `","paid":false}]}`
		if err != nil || content != want {
			t.Fatalf("%s\n%s", content, want)
		}
		r.wantCode(r.c.SignDocument(r.ctx, r.org, id, "sig", content+" ", "U9"), "doc.contentMismatch")
		if err := r.c.SignDocument(r.ctx, r.org, id, "sig", content, "U9"); err != nil {
			t.Fatal(err)
		}
		r.wantCode(r.c.SignDocument(r.ctx, r.org, id, "sig", content, "U9"), "doc.notDraft")
		if _, err := r.c.RunOutbox(r.ctx, r.org); err != nil {
			t.Fatal(err)
		}
		if st := r.taskOf("gismt.sendDocument").Status; st != "unknown" {
			t.Fatalf("после отправки — unknown до проверки статуса, а %s", st)
		}
		docs, _ = r.c.Documents(r.ctx, r.org)
		if docs[0].Status != "sent" {
			t.Fatal(docs[0].Status)
		}
		r.clock.Advance(10 * time.Second)
		if _, err := r.c.RunOutbox(r.ctx, r.org); err != nil {
			t.Fatal(err)
		}
		docs, _ = r.c.Documents(r.ctx, r.org)
		if docs[0].Status != "accepted" || r.taskOf("gismt.sendDocument").Status != "completed" {
			t.Fatalf("%+v", docs[0])
		}
		if len(r.prov.Docs.Sent) != 1 {
			t.Fatalf("документ отправлен %d раз", len(r.prov.Docs.Sent))
		}
		if strings.Contains(strings.Join(docsSignatures(docs), ""), "sig") {
			t.Fatal("подпись в списке документов")
		}
	})
}

func docsSignatures(ds []*coord.Document) []string {
	var out []string
	for _, d := range ds {
		out = append(out, d.Signature)
	}
	return out
}

func TestReturnWithForeignKizIsMarkedNotMatching(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		order := r.assembleP1()
		v, err := r.c.OpenReturn(r.ctx, r.org, order.Sticker.Code, "WS1", "ret")
		if err != nil {
			t.Fatal(err)
		}
		if _, err = r.c.ReturnItem(r.ctx, r.org, v.ReturnID, P(1).Barcode, ""); err != nil {
			t.Fatal(err)
		}
		other := market.KizFor(1, 1)
		v, err = r.c.ReturnKiz(r.ctx, r.org, coord.ReturnKizReq{ReturnID: v.ReturnID, KizID: "R2", CIS: market.CIS(other), GTIN: P(1).GTIN, Raw: other})
		if err != nil || *v.Items[0].KizMatches {
			t.Fatal("подменённый экземпляр должен получить kizMatches=false", err)
		}
		// Пустой возврат закрывается как empty, непустой — в карантин.
		if err := r.c.CloseReturn(r.ctx, r.org, v.ReturnID); err != nil {
			t.Fatal(err)
		}
		if v, _ = r.c.Return(r.ctx, r.org, v.ReturnID); v.Status != "quarantine" {
			t.Fatal(v.Status)
		}
	})
}

func TestDocumentUnknownSendIsCheckedBeforeRetry(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		order := r.assembleP1()
		v, _ := r.c.OpenReturn(r.ctx, r.org, order.Sticker.Code, "WS1", "ret")
		_, _ = r.c.ReturnItem(r.ctx, r.org, v.ReturnID, P(1).Barcode, "")
		kz := market.KizFor(1, 0)
		_, _ = r.c.ReturnKiz(r.ctx, r.org, coord.ReturnKizReq{ReturnID: v.ReturnID, KizID: "R", CIS: market.CIS(kz), GTIN: P(1).GTIN, Raw: kz})
		_, _ = r.c.ReturnCondition(r.ctx, r.org, v.ReturnID, "good", "")
		if err := r.c.ResolveReturn(r.ctx, r.org, v.ReturnID, 0, "restock"); err != nil {
			t.Fatal(err)
		}
		docs, _ := r.c.Documents(r.ctx, r.org)
		content, _ := r.c.DocumentContent(r.ctx, r.org, docs[0].ID)
		_ = r.c.SignDocument(r.ctx, r.org, docs[0].ID, "sig", content, "U9")
		r.prov.Docs.FailNext = "definite"
		_, _ = r.c.RunOutbox(r.ctx, r.org)
		if st := r.taskOf("gismt.sendDocument"); st.Status != "failed" || st.Code != "http.400" {
			t.Fatalf("%+v", st)
		}
		r.clock.Advance(5 * time.Second)
		_, _ = r.c.RunOutbox(r.ctx, r.org)
		docs, _ = r.c.Documents(r.ctx, r.org)
		if docs[0].Status != "sent" || len(r.prov.Docs.Sent) != 1 {
			t.Fatalf("%+v", docs[0])
		}
	})
}
