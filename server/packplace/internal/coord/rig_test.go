package coord_test

import (
	"context"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"packplace/internal/coord"
	"packplace/internal/market"
	"packplace/internal/pgtest"
	"packplace/internal/store"
	"packplace/internal/testkit"
)

func TestMain(m *testing.M) {
	code := m.Run()
	pgtest.Shutdown()
	os.Exit(code)
}

// fakeClock — как fakeClock в стенде JS: время двигают тесты.
type fakeClock struct {
	mu sync.Mutex
	t  int64
}

func (c *fakeClock) Now() int64 { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.t += d.Milliseconds()
	c.mu.Unlock()
}

var start = time.Date(2026, 12, 3, 9, 0, 0, 0, time.UTC).UnixMilli()

type rig struct {
	t     *testing.T
	ctx   context.Context
	c     *coord.Coordinator
	st    *store.SQLStore
	prov  *market.DemoProviders
	clock *fakeClock
	org   string
	admin string
	ws    map[string]string // id → токен
	inst  atomic.Int64
}

// eachBackend гоняет сценарий на SQLite и на PostgreSQL.
func eachBackend(t *testing.T, fn func(t *testing.T, r *rig)) {
	for _, b := range testkit.Backends() {
		t.Run(b.Name, func(t *testing.T) {
			ctx := context.Background()
			st := b.Open(t, ctx)
			t.Cleanup(func() { st.Close() })
			fn(t, newRigOn(t, ctx, st, "Acme"))
		})
	}
}

func newRigOn(t *testing.T, ctx context.Context, st *store.SQLStore, name string) *rig {
	clock := &fakeClock{t: start}
	st.Now = clock.Now
	prov := market.NewDemoProviders(clock.Now)
	c := coord.New(st, prov, clock.Now)
	c.LicenseOff = true
	org, err := c.CreateOrg(ctx, coord.NewOrg{Name: name, INN: "7700000000", AdminName: "Owner"})
	if err != nil {
		t.Fatal(err)
	}
	r := &rig{t: t, ctx: ctx, c: c, st: st, prov: prov, clock: clock, org: org.OrgID, admin: org.AdminToken, ws: map[string]string{}}
	r.register("WS1")
	r.register("WS2")
	r.register("WS3")
	if err := c.SyncOrg(ctx, r.org); err != nil {
		t.Fatal(err)
	}
	return r
}

func (r *rig) register(want string) {
	code, err := r.c.RegistrationCode(r.ctx, r.org)
	if err != nil {
		r.t.Fatal(err)
	}
	reg, err := r.c.Register(r.ctx, code.Code, want)
	if err != nil {
		r.t.Fatal(err)
	}
	if reg.WorkstationID != want {
		r.t.Fatalf("id места %s, ждали %s", reg.WorkstationID, want)
	}
	r.ws[want] = reg.Token
}

func (r *rig) instance() string { return "I" + strconv.FormatInt(r.inst.Add(1), 10) }

func (r *rig) match(ws string, p market.DemoProduct) (*coord.LeaseResult, error) {
	return r.c.MatchAndLease(r.ctx, r.org, coord.LeaseReq{Barcode: p.Barcode, Workstation: ws, InstanceID: r.instance(), Accepts: "any"})
}

func (r *rig) mustMatch(ws string, p market.DemoProduct) *coord.LeaseResult {
	r.t.Helper()
	l, err := r.match(ws, p)
	if err != nil {
		r.t.Fatalf("match %s: %v", p.Barcode, err)
	}
	return l
}

func (r *rig) kiz(l *coord.LeaseResult, i, n int) (*coord.LeaseResult, error) {
	code := market.KizFor(i, n)
	return r.attach(l, code, "")
}

func (r *rig) attach(l *coord.LeaseResult, code, op string) (*coord.LeaseResult, error) {
	return r.c.AttachKiz(r.ctx, r.org, coord.KizReq{OrderID: l.OrderID, LeaseID: l.LeaseID, KizID: "K" + market.CIS(code), CIS: market.CIS(code), GTIN: market.CIS(code)[2:16], Raw: code, Op: op})
}

func (r *rig) add(l *coord.LeaseResult, p market.DemoProduct, op string) (*coord.LeaseResult, error) {
	return r.c.AddItem(r.ctx, r.org, coord.ItemReq{OrderID: l.OrderID, LeaseID: l.LeaseID, Barcode: p.Barcode, Op: op})
}

func (r *rig) complete(l *coord.LeaseResult) (*coord.CompleteResult, error) {
	return r.c.Complete(r.ctx, r.org, l.OrderID, l.LeaseID)
}

func (r *rig) order(id string) *coord.Order {
	var o *coord.Order
	if err := r.st.View(r.ctx, r.org, func(tx coord.Tx) (err error) { o, err = tx.Order(id); return }); err != nil {
		r.t.Fatal(err)
	}
	if o == nil {
		r.t.Fatalf("нет заказа %s", id)
	}
	return o
}

func (r *rig) tasks() []*coord.Task {
	var ts []*coord.Task
	if err := r.st.View(r.ctx, r.org, func(tx coord.Tx) (err error) { ts, err = tx.Tasks(); return }); err != nil {
		r.t.Fatal(err)
	}
	return ts
}

func (r *rig) taskOf(typ string) *coord.Task {
	for _, t := range r.tasks() {
		if t.Type == typ {
			return t
		}
	}
	return nil
}

func code(err error) string {
	if ce, ok := err.(*coord.CodeError); ok {
		return ce.Code
	}
	if err == nil {
		return ""
	}
	return "ERR:" + err.Error()
}

func (r *rig) wantCode(err error, want string) {
	r.t.Helper()
	if code(err) != want {
		r.t.Fatalf("код ошибки %q, ждали %q", code(err), want)
	}
}

func (r *rig) events() []coord.Event {
	ev, err := r.c.Events(r.ctx, r.org, 0, 1000)
	if err != nil {
		r.t.Fatal(err)
	}
	return ev
}

// finish собирает заказ целиком: нужные КИЗ и завершение.
func (r *rig) finishOrder(l *coord.LeaseResult, kizOf func(barcode string) string) {
	r.t.Helper()
	var err error
	if l.NeedsKiz {
		if l, err = r.attach(l, kizOf(l.Order.Units[0].Barcode), ""); err != nil {
			r.t.Fatal(err)
		}
	}
	if _, err := r.complete(l); err != nil {
		r.t.Fatal(err)
	}
}
