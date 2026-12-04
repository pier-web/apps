package coord_test

import (
	"strings"
	"testing"
	"time"

	"packplace/internal/coord"
	"packplace/internal/market"
)

// setShipBy задаёт срок отгрузки каждому свободному заказу: fn получает заказ и
// отдаёт смещение от «сейчас». Демо-набор зависит от часов стенда, поэтому тесты
// срочности расставляют сроки сами — иначе граница порога держалась бы на сиде.
func (r *rig) setShipBy(fn func(o *coord.Order) time.Duration) {
	r.t.Helper()
	err := r.st.Update(r.ctx, r.org, func(tx coord.Tx) error {
		os, err := tx.OrdersByStatus("new")
		if err != nil {
			return err
		}
		for _, o := range os {
			o.ShipBy = coord.NStr(time.UnixMilli(r.clock.Now() + fn(o).Milliseconds()).UTC().Format("2006-01-02T15:04:05.000Z"))
			if err := tx.PutOrder(o); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		r.t.Fatal(err)
	}
}

func (r *rig) setUrgent(hours float64, policy string) {
	r.t.Helper()
	if _, err := r.c.UpdateSettings(r.ctx, r.org, func(o *coord.Org) {
		o.Settings.UrgentHours = hours
		o.Settings.UrgentPolicy = policy
	}); err != nil {
		r.t.Fatal(err)
	}
}

// hasItem — заказ содержит товар p.
func hasItem(o *coord.Order, p market.DemoProduct) bool {
	for _, it := range o.Items {
		if it.Barcode == p.Barcode {
			return true
		}
	}
	return false
}

// urgentShirts: срочно (через час) заказы с футболкой P1, всё остальное — не скоро.
func urgentShirts(p market.DemoProduct, at time.Duration) func(o *coord.Order) time.Duration {
	return func(o *coord.Order) time.Duration {
		if hasItem(o, p) {
			return at
		}
		return 48 * time.Hour
	}
}

func urgentParams(t *testing.T, err error) map[string]any {
	t.Helper()
	ce, ok := err.(*coord.CodeError)
	if !ok || ce.Code != "order.urgentFirst" {
		t.Fatalf("ждали order.urgentFirst, получили %v", err)
	}
	return ce.Params
}

func TestUrgentBlockRefusesOtherItem(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		r.setShipBy(urgentShirts(market.P(1), time.Hour))
		r.setUrgent(0, "block")
		_, err := r.match("WS1", market.P(4)) // кружка, а срочные — с футболкой и носками
		pr := urgentParams(t, err)
		n := 0
		for _, o := range r.allNew() {
			if hasItem(o, market.P(1)) {
				n++
			}
		}
		if pr["count"] != n {
			t.Fatalf("count %v, ждали %d", pr["count"], n)
		}
		items, _ := pr["items"].(string)
		if !strings.Contains(items, market.P(1).Name) || !strings.Contains(items, market.P(3).Name) || strings.Count(items, market.P(1).Name) != 1 {
			t.Fatalf("items %q", items)
		}
		if pr["barcode"] != market.P(4).Barcode {
			t.Fatalf("barcode %v", pr["barcode"])
		}
		// Отказ ничего не взял в аренду.
		for _, o := range r.allNew() {
			if o.Lease != "" {
				t.Fatal("аренда после отказа")
			}
		}
	})
}

func (r *rig) allNew() []*coord.Order {
	var os []*coord.Order
	if err := r.st.View(r.ctx, r.org, func(tx coord.Tx) (err error) { os, err = tx.OrdersByStatus("new"); return }); err != nil {
		r.t.Fatal(err)
	}
	return os
}

func TestUrgentBlockAllowsUrgentItem(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		r.setShipBy(urgentShirts(market.P(1), time.Hour))
		r.setUrgent(0, "block")
		l, err := r.match("WS1", market.P(1))
		if err != nil {
			t.Fatal(err)
		}
		if !hasItem(r.order(l.OrderID), market.P(1)) {
			t.Fatal("взят не тот заказ")
		}
	})
}

func TestUrgentWarnNeverRefuses(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		r.setShipBy(urgentShirts(market.P(1), time.Hour))
		for _, policy := range []string{"", "warn"} {
			r.setUrgent(0, policy)
			l, err := r.match("WS1", market.P(4))
			if err != nil {
				t.Fatalf("policy %q: %v", policy, err)
			}
			if err := r.c.Release(r.ctx, r.org, l.OrderID, l.LeaseID, "test"); err != nil {
				t.Fatal(err)
			}
		}
	})
}

func TestUrgentBlockSingleAcceptsFilter(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		// Срочные — только многопозиционные заказы (с P3 во втором месте): место
		// «одиночные» их не возьмёт, значит и ждать их ему незачем.
		r.setShipBy(func(o *coord.Order) time.Duration {
			// Без кружки: срочный заказ с P4 был бы тем самым выбором, а не помехой.
			if (len(o.Items) > 1 || o.Items[0].Qty > 1) && !hasItem(o, market.P(4)) {
				return time.Hour
			}
			return 48 * time.Hour
		})
		r.setUrgent(0, "block")
		l, err := r.c.MatchAndLease(r.ctx, r.org, coord.LeaseReq{Barcode: market.P(4).Barcode, Workstation: "WS1", InstanceID: r.instance(), Accepts: "single"})
		if err != nil {
			t.Fatalf("single не должно упираться в многопозиционные: %v", err)
		}
		if err := r.c.Release(r.ctx, r.org, l.OrderID, l.LeaseID, "test"); err != nil {
			t.Fatal(err)
		}
		// Для места «any» те же срочные заказы мешают.
		_, err = r.match("WS1", market.P(4))
		urgentParams(t, err)
		// А срочный одиночный заказ другого товара блокирует и место «single», считая только одиночные.
		r.setShipBy(func(o *coord.Order) time.Duration {
			if hasItem(o, market.P(1)) && len(o.Items) == 1 && o.Items[0].Qty == 1 {
				return time.Hour
			}
			if len(o.Items) > 1 && !hasItem(o, market.P(4)) {
				return time.Hour
			}
			return 48 * time.Hour
		})
		_, err = r.c.MatchAndLease(r.ctx, r.org, coord.LeaseReq{Barcode: market.P(4).Barcode, Workstation: "WS1", InstanceID: r.instance(), Accepts: "single"})
		pr := urgentParams(t, err)
		want := 0
		for _, o := range r.allNew() {
			if hasItem(o, market.P(1)) && len(o.Items) == 1 && o.Items[0].Qty == 1 {
				want++
			}
		}
		if pr["count"] != want {
			t.Fatalf("count %v, ждали только одиночные: %d", pr["count"], want)
		}
		if items, _ := pr["items"].(string); items != market.P(1).Name {
			t.Fatalf("items %q", items)
		}
	})
}

func TestUrgentDefaultThresholdFourHours(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		r.setUrgent(0, "block") // urgentHours не задан — 4 ч
		// Ровно 4 ч — ещё срочно (не позже порога).
		r.setShipBy(urgentShirts(market.P(1), 4*time.Hour))
		_, err := r.match("WS1", market.P(4))
		urgentParams(t, err)
		// На минуту дальше порога — срочных нет.
		r.setShipBy(urgentShirts(market.P(1), 4*time.Hour+time.Minute))
		if _, err := r.match("WS1", market.P(4)); err != nil {
			t.Fatal(err)
		}
	})
}

func TestUrgentCustomThreshold(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		r.setShipBy(urgentShirts(market.P(1), 6*time.Hour))
		r.setUrgent(0, "block")
		if _, err := r.match("WS1", market.P(4)); err != nil {
			t.Fatalf("6 ч при пороге 4 ч не срочно: %v", err)
		}
		r.setUrgent(8, "block")
		_, err := r.match("WS2", market.P(5))
		urgentParams(t, err)
	})
}

func TestUrgentOverdueCounts(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		r.setShipBy(urgentShirts(market.P(1), -2*time.Hour))
		r.setUrgent(0, "block")
		_, err := r.match("WS1", market.P(4))
		urgentParams(t, err)
	})
}

func TestUrgentLeasedOrderIsNotUrgent(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		// Срочный заказ уже в сборке — ждать нечего, остальные товары свободны.
		r.setShipBy(func(o *coord.Order) time.Duration {
			if len(o.Items) == 1 && hasItem(o, market.P(2)) {
				return time.Hour
			}
			return 48 * time.Hour
		})
		r.setUrgent(0, "block")
		l := r.mustMatch("WS1", market.P(2))
		if _, err := r.match("WS2", market.P(4)); err != nil {
			t.Fatal(err)
		}
		v, err := r.c.Order(r.ctx, r.org, l.OrderID)
		if err != nil || v.Urgent {
			t.Fatal("заказ в аренде не срочный", err)
		}
	})
}

func TestOrderViewUrgentFlag(t *testing.T) {
	eachBackend(t, func(t *testing.T, r *rig) {
		r.setShipBy(urgentShirts(market.P(1), time.Hour))
		for _, o := range r.allNew() {
			v, err := r.c.Order(r.ctx, r.org, o.ID)
			if err != nil {
				t.Fatal(err)
			}
			if v.Urgent != hasItem(o, market.P(1)) {
				t.Fatalf("%s: urgent=%v", o.ExternalID, v.Urgent)
			}
		}
	})
}
