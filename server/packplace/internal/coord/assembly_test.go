package coord_test

import (
	"testing"
	"time"

	"packplace/internal/coord"

	"packplace/internal/market"
)

var P = market.P

func TestSingleMarkedItem(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		l := r.mustMatch("WS1", P(1))
		if l.OrderID != "wb:4419237301" {
			t.Fatalf("ближайший срок, затем старший: %s", l.OrderID)
		}
		if !l.NeedsKiz || l.Complete || l.StickerCode != "*19237301" {
			t.Fatalf("%+v", l)
		}
		l2, err := r.kiz(l, 1, 0)
		if err != nil || !l2.Complete || l2.NeedsKiz {
			t.Fatal(err, l2)
		}
		res, err := r.complete(l2)
		if err != nil || res.Status != "assembled" {
			t.Fatal(err, res)
		}
		if r.order(l.OrderID).Status != "assembled" {
			t.Fatal("статус")
		}
		if r.taskOf("mp.attachKiz") == nil || r.taskOf("mp.assembled") == nil {
			t.Fatal("нет задач очереди")
		}
	})
}

func TestUnmarkedItemNeedsNoKiz(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		l := r.mustMatch("WS1", P(4))
		if l.OrderID != "wb:4419237303" || l.NeedsKiz || !l.Complete {
			t.Fatalf("%+v", l)
		}
	})
}

func TestMultiItemOrder(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		l := r.mustMatch("WS1", P(3)) // самый ранний заказ с носками — Ozon 0001 (носки + 2 футболки)
		if l.OrderID != "ozon:0123456789-0001-1" || !l.NeedsKiz || !l.Multi {
			t.Fatalf("%+v", l)
		}
		l, err := r.kiz(l, 3, 0)
		if err != nil || l.Complete {
			t.Fatal(err)
		}
		_, err = r.add(l, P(4), "")
		r.wantCode(err, "item.notInOrder")
		if l, err = r.add(l, P(1), "op1"); err != nil {
			t.Fatal(err)
		}
		if l, err = r.kiz(l, 1, 0); err != nil {
			t.Fatal(err)
		}
		if l.Complete {
			t.Fatal("комплект неполный")
		}
		if l, err = r.add(l, P(1), "op2"); err != nil {
			t.Fatal(err)
		}
		_, err = r.kiz(l, 1, 0) // тот же КИЗ на второй экземпляр
		r.wantCode(err, "kiz.duplicateInOrder")
		if l, err = r.kiz(l, 1, 1); err != nil || !l.Complete {
			t.Fatal(err, l)
		}
		// Лишний экземпляр сверх состава.
		_, err = r.add(l, P(1), "op3")
		r.wantCode(err, "item.alreadyComplete")
		// Повтор того же шага с тем же op — тот же результат, ничего не меняется.
		again, err := r.add(l, P(1), "op2")
		if err != nil || len(again.Order.Units) != len(l.Order.Units) {
			t.Fatal(err)
		}
	})
}

func TestPendingKizBlocksNextItem(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		l := r.mustMatch("WS1", P(3))
		_, err := r.add(l, P(1), "")
		r.wantCode(err, "kiz.pending")
		_, err = r.complete(l)
		r.wantCode(err, "order.incomplete")
	})
}

func TestWrongGtinAndUsedKiz(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		l := r.mustMatch("WS1", P(1))
		_, err := r.kiz(l, 2, 0)
		r.wantCode(err, "kiz.wrongGtin")
		if l, err = r.kiz(l, 1, 0); err != nil {
			t.Fatal(err)
		}
		if _, err := r.complete(l); err != nil {
			t.Fatal(err)
		}
		l2 := r.mustMatch("WS1", P(1))
		_, err = r.kiz(l2, 1, 0)
		r.wantCode(err, "kiz.used")
	})
}

func TestQuarantineSurvivesRejection(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		l := r.mustMatch("WS1", P(6))
		var bad, alien string
		for _, k := range market.DemoKizList() {
			switch k.Status {
			case "notInCirculation":
				bad = k.Code
			case "foreignOwner":
				alien = k.Code
			}
		}
		_, err := r.attach(l, bad, "")
		r.wantCode(err, "kiz.notInCirculation")
		_, err = r.attach(l, alien, "")
		r.wantCode(err, "kiz.foreignOwner")
		st, err := r.c.State(r.ctx, r.org, "WS1")
		if err != nil {
			t.Fatal(err)
		}
		q := 0
		for _, m := range st.Marking {
			if m.Status == "quarantine" {
				q++
				if m.Raw != "" {
					t.Fatal("криптохвост в /state")
				}
			}
		}
		if q != 2 {
			t.Fatalf("в карантине %d кодов вместо 2: отказ откатил запись", q)
		}
		// Карантин не блокирует годный код и повторный скан плохого не «использует» его.
		if l, err = r.kiz(l, 6, 0); err != nil || !l.Complete {
			t.Fatal(err)
		}
	})
}

func TestKizCheckUnavailableAndDeferral(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		r.prov.Checker.SetOnline(false)
		l := r.mustMatch("WS1", P(1))
		_, err := r.kiz(l, 1, 0)
		r.wantCode(err, "kiz.checkUnavailable")
		if r.c.Status(r.org).Kiz != "degraded" {
			t.Fatal("ждали degraded")
		}
		// Отложенная проверка, если организация включила её явно.
		if _, err := r.c.UpdateSettings(r.ctx, r.org, func(o *coord.Org) { o.Settings.DeferKizCheck = true }); err != nil {
			t.Fatal(err)
		}
		l, err = r.kiz(l, 1, 0)
		if err != nil || l.Order.Units[0].Check != "deferred" {
			t.Fatal(err, l)
		}
		if _, err := r.complete(l); err != nil {
			t.Fatal(err)
		}
		// Заказ в поставку не закрывается, пока проверка отложена.
		l2 := r.mustMatch("WS1", P(4))
		if _, err := r.complete(l2); err != nil {
			t.Fatal(err)
		}
		sup, err := r.c.CreateSupply(r.ctx, r.org, "wb")
		if err != nil || len(sup.Orders) != 2 {
			t.Fatal(err, sup)
		}
		for _, id := range sup.Orders {
			if _, err := r.c.ScanForSupply(r.ctx, r.org, sup.ID, r.order(id).Sticker.Code); err != nil {
				t.Fatal(err)
			}
		}
		_, err = r.c.CloseSupply(r.ctx, r.org, sup.ID)
		r.wantCode(err, "supply.kizNotChecked")
		// ГИС МТ вернулась: фоновый проход перепроверяет код.
		r.prov.Checker.SetOnline(true)
		if err := r.c.SyncOrg(r.ctx, r.org); err != nil {
			t.Fatal(err)
		}
		if _, err := r.c.CloseSupply(r.ctx, r.org, sup.ID); err != nil {
			t.Fatal(err)
		}
	})
}

func TestKizCheckIsCached(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		l := r.mustMatch("WS1", P(1))
		if _, err := r.kiz(l, 1, 0); err != nil {
			t.Fatal(err)
		}
		// Результат проверки кешируется на смену: ГИС МТ может лечь, код уже проверен.
		r.prov.Checker.SetOnline(false)
		l2 := r.mustMatch("WS2", P(1))
		if _, err := r.kiz(l2, 1, 0); code(err) != "kiz.used" {
			t.Fatal(err)
		}
		other, err := r.kiz(l2, 1, 1)
		r.wantCode(err, "kiz.checkUnavailable")
		_ = other
	})
}

func TestTwoWorkstationsGetDifferentOrders(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		for round := 0; round < 3; round++ {
			// P(1) — три заказа (два WB и один Ozon).
			res := make([]*coord.LeaseResult, 3)
			errs := make([]error, 3)
			var wg = make(chan struct{})
			for i, ws := range []string{"WS1", "WS2", "WS3"} {
				go func() {
					res[i], errs[i] = r.match(ws, P(1))
					wg <- struct{}{}
				}()
			}
			for range res {
				<-wg
			}
			seen := map[string]bool{}
			for i := range res {
				if errs[i] != nil {
					t.Fatal(errs[i])
				}
				if seen[res[i].OrderID] {
					t.Fatalf("два места получили один заказ %s", res[i].OrderID)
				}
				seen[res[i].OrderID] = true
			}
			if _, err := r.match("WS1", P(1)); code(err) != "order.allLeased" {
				t.Fatal(err)
			}
			for _, l := range res {
				if err := r.c.Release(r.ctx, r.org, l.OrderID, l.LeaseID, "aborted"); err != nil {
					t.Fatal(err)
				}
			}
		}
	})
}

func TestOnlyMultiForSingleItemWorkstation(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		r.mustMatch("WS2", P(6)) // однотоварный wb:305 занят
		_, err := r.c.MatchAndLease(r.ctx, r.org, coord.LeaseReq{Barcode: P(6).Barcode, Workstation: "WS1", InstanceID: "x", Accepts: "single"})
		r.wantCode(err, "order.onlyMulti")
		if ce := err.(*coord.CodeError); ce.Params["count"] != 1 {
			t.Fatalf("%v", ce.Params)
		}
		// Место без ограничения берёт многотоварный.
		l := r.mustMatch("WS1", P(6))
		if l.OrderID != "ozon:0123456789-0005-1" {
			t.Fatal(l.OrderID)
		}
	})
}

func TestUnknownProductAndNoOrder(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		_, err := r.c.MatchAndLease(r.ctx, r.org, coord.LeaseReq{Barcode: "0000000000000", Workstation: "WS1", InstanceID: "z"})
		r.wantCode(err, "product.unknown")
	})
}

func TestMatchIdempotentByInstance(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		req := coord.LeaseReq{Barcode: P(1).Barcode, Workstation: "WS1", InstanceID: "inst-1"}
		a, err := r.c.MatchAndLease(r.ctx, r.org, req)
		if err != nil {
			t.Fatal(err)
		}
		b, err := r.c.MatchAndLease(r.ctx, r.org, req)
		if err != nil || a.LeaseID != b.LeaseID || a.OrderID != b.OrderID {
			t.Fatal(err, a, b)
		}
	})
}

func TestLeaseExpiry(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		a := r.mustMatch("WS1", P(5)) // чехол: wb:304 раньше
		if a.OrderID != "wb:4419237304" {
			t.Fatal(a.OrderID)
		}
		if err := r.c.MarkStickerPrinted(r.ctx, r.org, a.OrderID); err != nil {
			t.Fatal(err)
		}
		b := r.mustMatch("WS2", P(2))
		r.clock.Advance(11 * 60 * 1000 * 1e6) // 11 минут
		// Завершение по истёкшей аренде отклонено — ещё до фоновой уборки.
		_, err := r.complete(a)
		r.wantCode(err, "lease.expired")
		n, err := r.c.ExpireLeases(r.ctx, r.org)
		if err != nil || n != 2 {
			t.Fatal(err, n)
		}
		if st := r.order(a.OrderID); st.Status != "review" || st.Review.Reason != "lease.expired" {
			t.Fatalf("стикер напечатан — заказ к старшему: %+v", st)
		}
		if st := r.order(b.OrderID).Status; st != "new" {
			t.Fatalf("без стикера заказ возвращается в пул, а он %s", st)
		}
		_, err = r.complete(a)
		r.wantCode(err, "lease.expired")
		expired := 0
		for _, e := range r.events() {
			if e.Type == "lease.expired" {
				expired++
			}
		}
		if expired != 2 {
			t.Fatalf("событий lease.expired %d", expired)
		}
		// Старший возвращает заказ в пул со следующей версией стикера.
		if err := r.c.ResolveReview(r.ctx, r.org, a.OrderID, "return"); err != nil {
			t.Fatal(err)
		}
		if o := r.order(a.OrderID); o.Status != "new" || o.StickerPrinted || o.Sticker.Version != 2 {
			t.Fatalf("%+v", o)
		}
	})
}

func TestRenewKeepsLease(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		l := r.mustMatch("WS1", P(4))
		r.clock.Advance(9 * 60 * 1000 * 1e6)
		exp, err := r.c.Renew(r.ctx, r.org, l.LeaseID)
		if err != nil || exp <= l.ExpiresAt {
			t.Fatal(err, exp, l.ExpiresAt)
		}
		r.clock.Advance(9 * 60 * 1000 * 1e6)
		if _, err := r.complete(l); err != nil {
			t.Fatal("продлённая аренда жива:", err)
		}
		// Повтор завершения по той же аренде — тот же ответ, не ошибка.
		if res, err := r.complete(l); err != nil || res.Status != "assembled" {
			t.Fatal(err)
		}
		_, err = r.c.Renew(r.ctx, r.org, "нет-такой")
		r.wantCode(err, "lease.expired")
	})
}

func TestCancelBeforeAndAfter(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		l := r.mustMatch("WS1", P(1))
		info, err := r.c.CancelOrder(r.ctx, r.org, l.OrderID)
		if err != nil || info == nil || info.Workstation != "WS1" || info.WasStatus != "leased" || info.StickerPrinted {
			t.Fatalf("%+v %v", info, err)
		}
		if r.order(l.OrderID).Status != "cancelled" {
			t.Fatal("статус")
		}
		_, err = r.add(l, P(1), "")
		r.wantCode(err, "order.cancelled")
		if again, _ := r.c.CancelOrder(r.ctx, r.org, l.OrderID); again != nil {
			t.Fatal("повторная отмена")
		}
		// Отмена после сборки — заказ на разбор, стикер нужно снять.
		l2 := r.mustMatch("WS1", P(4))
		if _, err := r.complete(l2); err != nil {
			t.Fatal(err)
		}
		info, err = r.c.CancelOrder(r.ctx, r.org, l2.OrderID)
		if err != nil || info.WasStatus != "assembled" {
			t.Fatal(err, info)
		}
		if o := r.order(l2.OrderID); o.Review == nil || o.Review.Reason != "order.cancelledAfterAssembly" {
			t.Fatalf("%+v", o)
		}
		if err := r.c.ResolveReview(r.ctx, r.org, l2.OrderID, "ack"); err != nil {
			t.Fatal(err)
		}
	})
}

func TestMarketplaceCancellationViaSync(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		r.prov.MP(r.org, "wb").Cancel("4419237307")
		if err := r.c.SyncOrg(r.ctx, r.org); err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, e := range r.events() {
			if e.Type == "order.cancelled" {
				got = append(got, string(e.Data))
			}
		}
		if len(got) != 1 || got[0] != `{"orderId":"wb:4419237307","workstation":null,"stickerPrinted":false,"wasStatus":"new"}` {
			t.Fatalf("%v", got)
		}
	})
}

func TestSupplyClosesOnlyAfterEveryOrderScanned(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		for _, p := range []market.DemoProduct{P(4), P(5)} {
			if _, err := r.complete(r.mustMatch("WS1", p)); err != nil {
				t.Fatal(err)
			}
		}
		sup, err := r.c.CreateSupply(r.ctx, r.org, "wb")
		if err != nil || len(sup.Orders) != 2 {
			t.Fatal(err, sup)
		}
		if again, _ := r.c.CreateSupply(r.ctx, r.org, "wb"); again.ID != sup.ID {
			t.Fatal("открытая поставка одна")
		}
		sc, err := r.c.ScanForSupply(r.ctx, r.org, sup.ID, r.order(sup.Orders[0]).Sticker.Code)
		if err != nil || sc.Scanned != 1 || sc.Total != 2 {
			t.Fatal(err, sc)
		}
		_, err = r.c.ScanForSupply(r.ctx, r.org, sup.ID, r.order(sup.Orders[0]).Sticker.Code)
		r.wantCode(err, "supply.alreadyScanned")
		_, err = r.c.ScanForSupply(r.ctx, r.org, sup.ID, "чужой")
		r.wantCode(err, "supply.notInSupply")
		_, err = r.c.CloseSupply(r.ctx, r.org, sup.ID)
		r.wantCode(err, "supply.notAllScanned")
		if _, err := r.c.ScanForSupply(r.ctx, r.org, sup.ID, r.order(sup.Orders[1]).Sticker.Code); err != nil {
			t.Fatal(err)
		}
		closed, err := r.c.CloseSupply(r.ctx, r.org, sup.ID)
		if err != nil || closed.Status != "closed" {
			t.Fatal(err)
		}
		if r.order(sup.Orders[0]).Status != "shipped" {
			t.Fatal("заказ не отгружен")
		}
		_, err = r.c.CloseSupply(r.ctx, r.org, sup.ID)
		r.wantCode(err, "supply.notOpen")
		if r.taskOf("mp.closeSupply") == nil {
			t.Fatal("нет задачи закрытия поставки")
		}
	})
}

func TestRevokeReleasesLeases(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		l := r.mustMatch("WS1", P(4))
		if err := r.c.RevokeWorkstation(r.ctx, r.org, "WS1"); err != nil {
			t.Fatal(err)
		}
		if r.order(l.OrderID).Status != "new" {
			t.Fatal("аренда отозванного места не снята")
		}
		_, err := r.match("WS1", P(4))
		r.wantCode(err, "workstation.revoked")
		if ti, _ := r.st.ResolveToken(r.ctx, coord.HashToken(r.ws["WS1"])); ti == nil || !ti.Revoked {
			t.Fatal("токен отозванного места ещё действует")
		}
		var ev bool
		for _, e := range r.events() {
			ev = ev || e.Type == "workstation.revoked"
		}
		if !ev {
			t.Fatal("нет события workstation.revoked")
		}
	})
}

func TestLeaseNextAndAdopt(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		l, err := r.c.MatchAndLease(r.ctx, r.org, coord.LeaseReq{Workstation: "WS1", InstanceID: "n1"})
		if err != nil {
			t.Fatal(err)
		}
		// Самый ранний срок, однотоварный: wb:301; первый экземпляр ещё не набран.
		if l.OrderID != "wb:4419237301" || len(l.Order.Units) != 0 || l.Complete {
			t.Fatalf("%+v", l)
		}
		l, err = r.add(l, P(1), "n1:adopt")
		if err != nil || len(l.Order.Units) != 1 || !l.NeedsKiz {
			t.Fatal(err, l)
		}
		again, err := r.c.MatchAndLease(r.ctx, r.org, coord.LeaseReq{Workstation: "WS1", InstanceID: "n1"})
		if err != nil || again.LeaseID != l.LeaseID {
			t.Fatal("повтор по instanceId — та же аренда")
		}
		// Всё занято/нет заказов: 404 order.notFound или order.allLeased.
		for i := 0; i < 20; i++ {
			if _, err = r.c.MatchAndLease(r.ctx, r.org, coord.LeaseReq{Workstation: "WS2", InstanceID: r.instance()}); err != nil {
				break
			}
		}
		r.wantCode(err, "order.allLeased")
	})
}

func TestLeaseBatch(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		leases, stickers, err := r.c.LeaseBatch(r.ctx, r.org, "WS1", 5, "single", "", 0)
		if err != nil || len(leases) != 5 || len(stickers) != 5 {
			t.Fatal(err, len(leases), len(stickers))
		}
		seen := map[string]bool{}
		for _, l := range leases {
			if seen[l.OrderID] || l.Multi || len(l.Order.Units) != 0 {
				t.Fatalf("%+v", l)
			}
			seen[l.OrderID] = true
			if want := l.ExpiresAt - start; want != 2*3600*1000 {
				t.Fatalf("TTL пакета по умолчанию 2 часа, а %d мс", want)
			}
		}
		// Потолок TTL — 4 часа, минимум — обычные 10 минут.
		l2, _, err := r.c.LeaseBatch(r.ctx, r.org, "WS2", 1, "any", "", 100*time.Hour)
		if err != nil || l2[0].ExpiresAt-start != 4*3600*1000 {
			t.Fatal(err)
		}
		// Через 3 часа пакетная аренда продлевается на свой срок, а не на 10 минут.
		r.clock.Advance(90 * time.Minute)
		exp, err := r.c.Renew(r.ctx, r.org, leases[0].LeaseID)
		if err != nil || exp-r.clock.Now() != 2*3600*1000 {
			t.Fatal(err, exp-r.clock.Now())
		}
		// Работа без связи: заказ из пакета собирается обычными шагами.
		first := leases[0]
		got, err := r.add(first, P(1), first.LeaseID+":adopt")
		if err != nil && first.Order.Items[0].Barcode == P(1).Barcode {
			t.Fatal(err)
		}
		_ = got
	})
}

func TestOutboxLostAnswerIsReconciledNotRepeated(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		l := r.mustMatch("WS1", P(1))
		l, _ = r.kiz(l, 1, 0)
		if _, err := r.complete(l); err != nil {
			t.Fatal(err)
		}
		wb := r.prov.MP(r.org, "wb")
		wb.FailNextCall("lost")
		if _, err := r.c.RunOutbox(r.ctx, r.org); err != nil {
			t.Fatal(err)
		}
		if st := r.taskOf("mp.attachKiz").Status; st != "unknown" {
			t.Fatalf("ждали unknown, а %s", st)
		}
		r.clock.Advance(5 * time.Minute)
		if _, err := r.c.RunOutbox(r.ctx, r.org); err != nil {
			t.Fatal(err)
		}
		if st := r.taskOf("mp.attachKiz").Status; st != "completed" {
			t.Fatalf("ждали completed, а %s", st)
		}
		if n := wb.CallsOf("mp.attachKiz"); n != 1 {
			t.Fatalf("внешний вызов выполнен %d раз вместо одного", n)
		}
	})
}

func TestOutboxExecutingAfterCrashIsReconciledFirst(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		l := r.mustMatch("WS1", P(1))
		l, _ = r.kiz(l, 1, 0)
		if _, err := r.complete(l); err != nil {
			t.Fatal(err)
		}
		task := r.taskOf("mp.attachKiz")
		// Авария: вызов дошёл до площадки, а записать результат процесс не успел.
		ref := coord.TaskRef{Order: &coord.OrderView{ExternalID: "4419237301"}}
		if _, err := r.prov.MP(r.org, "wb").Perform(r.ctx, task.Type, task.Input, ref); err != nil {
			t.Fatal(err)
		}
		if err := r.st.Update(r.ctx, r.org, func(tx coord.Tx) error {
			x, _ := tx.Task(task.Key)
			x.Status, x.Attempts, x.UpdatedAt = "executing", 1, r.clock.Now()
			return tx.PutTask(x)
		}); err != nil {
			t.Fatal(err)
		}
		// Свежий executing — чужой проход ещё идёт, трогать нельзя.
		_, _ = r.c.RunOutbox(r.ctx, r.org)
		if st := r.taskOf("mp.attachKiz").Status; st != "executing" {
			t.Fatalf("свежий executing тронут: %s", st)
		}
		r.clock.Advance(coord.ExecutingStale + time.Second)
		if _, err := r.c.RunOutbox(r.ctx, r.org); err != nil {
			t.Fatal(err)
		}
		if st := r.taskOf("mp.attachKiz").Status; st != "completed" {
			t.Fatalf("ждали completed по сверке, а %s", st)
		}
		if n := r.prov.MP(r.org, "wb").CallsOf("mp.attachKiz"); n != 1 {
			t.Fatalf("повторный вызов после аварии: %d", n)
		}
	})
}

func TestOutboxBackoffAndSupervisor(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		l := r.mustMatch("WS1", P(1))
		l, _ = r.kiz(l, 1, 0)
		if _, err := r.complete(l); err != nil {
			t.Fatal(err)
		}
		wb := r.prov.MP(r.org, "wb")
		var prevDelay int64
		for i := 1; i <= 8; i++ {
			wb.FailNextCall("definite")
			if _, err := r.c.RunOutbox(r.ctx, r.org); err != nil {
				t.Fatal(err)
			}
			task := r.taskOf("mp.attachKiz")
			if task.Status != "failed" || task.Attempts != i {
				t.Fatalf("попытка %d: %+v", i, task)
			}
			delay := task.NextAt - r.clock.Now()
			if want := min(int64(1000)<<i, int64(15*60*1000)); delay != want {
				t.Fatalf("задержка %d, ждали %d", delay, want)
			}
			if delay < prevDelay {
				t.Fatal("задержка не растёт")
			}
			prevDelay = delay
			// Раньше срока задача не берётся.
			before := len(wb.Calls())
			_, _ = r.c.RunOutbox(r.ctx, r.org)
			if len(wb.Calls()) != before && i < 8 {
				// mp.assembled может уйти — важно, что attachKiz не повторился.
				if wb.CallsOf("mp.attachKiz") != i {
					t.Fatal("повтор раньше срока")
				}
			}
			r.clock.Advance(16 * time.Minute)
		}
		if !r.taskOf("mp.attachKiz").NeedsSupervisor {
			t.Fatal("после лимита попыток — к старшему")
		}
	})
}
