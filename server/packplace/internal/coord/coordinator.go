package coord

import (
	"context"
	"crypto/ed25519"
	"sort"
	"strings"
	"sync"
	"time"
)

// Marketplace — адаптер площадки (WB, Ozon, демо). Интерфейс тот же, что у
// адаптеров на JS: fetchNewOrders, fetchStickers, orderStatuses, perform.
type Marketplace interface {
	ID() string
	FetchNewOrders(ctx context.Context) ([]ExtOrder, error)
	FetchStickers(ctx context.Context, orders []*Order) ([]Sticker, error)
	OrderStatuses(ctx context.Context, orders []*Order) ([]ExtStatus, error)
	Perform(ctx context.Context, typ string, in TaskInput, ref TaskRef) (map[string]any, error)
}

// Reconciler — необязательная сверка перед повтором задачи в состоянии unknown.
type Reconciler interface {
	Reconcile(ctx context.Context, typ string, in TaskInput, ref TaskRef) (string, error)
}

type TaskRef struct {
	Order  *OrderView
	Supply *Supply
}

type ExtOrder struct {
	ExternalID string
	CreatedAt  string
	ShipBy     string
	Warehouse  string
	Items      []OrderItem
	Products   []Product
}

type ExtStatus struct {
	ExternalID string
	Cancelled  bool
}

// AdapterError — ошибка площадки: Definite значит «площадка отказала, действие
// не выполнено»; иначе результат неизвестен и сначала нужна сверка.
type AdapterError struct {
	Code     string
	Definite bool
	Status   int // HTTP-статус, если ошибка пришла от площадки
}

func (e *AdapterError) Error() string { return e.Code }

type KizChecker interface {
	Check(ctx context.Context, cis, raw string) (KizCheck, error)
}

// Providers отдаёт адаптеры организации. Пустой результат — интеграция не настроена.
type Providers interface {
	Marketplaces(ctx context.Context, org string) (map[string]Marketplace, error)
	KizChecker(ctx context.Context, org string) (KizChecker, error)
	DocumentSender(ctx context.Context, org string) (DocumentSender, error)
}

type OrgStatus struct {
	Integrations map[string]string `json:"integrations"`
	Kiz          string            `json:"kiz"`
	LastSync     int64             `json:"lastSync,omitempty"`
	LastError    map[string]string `json:"lastError,omitempty"`
}

type Coordinator struct {
	Store Store
	Prov  Providers
	Now   func() int64
	Hub   *Hub

	// Issuer — открытый ключ издателя лицензий; LicenseOff отключает проверку
	// (демо и локальная разработка).
	Issuer     ed25519.PublicKey
	LicenseOff bool
	// Workflows — подписанные определения, которые попадают в каждую организацию.
	Workflows []WorkflowRow

	mu      sync.Mutex
	status  map[string]*OrgStatus
	syncing map[string]*sync.Mutex
}

func New(store Store, prov Providers, now func() int64) *Coordinator {
	if now == nil {
		now = func() int64 { return time.Now().UnixMilli() }
	}
	return &Coordinator{Store: store, Prov: prov, Now: now, Hub: NewHub(), status: map[string]*OrgStatus{}, syncing: map[string]*sync.Mutex{}}
}

// Status — состояние связи с внешними системами (живёт в памяти процесса, как в JS).
func (c *Coordinator) Status(org string) OrgStatus {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := c.st(org)
	cp := *s
	cp.Integrations = map[string]string{}
	for k, v := range s.Integrations {
		cp.Integrations[k] = v
	}
	return cp
}

// KizTokenRenewed — подписант принёс свежий токен: прежнее «degraded» устарело.
func (c *Coordinator) KizTokenRenewed(org string) {
	c.setStatus(org, func(s *OrgStatus) { s.Kiz = "unknown" })
}

func (c *Coordinator) st(org string) *OrgStatus {
	s := c.status[org]
	if s == nil {
		s = &OrgStatus{Integrations: map[string]string{}, Kiz: "unknown"}
		c.status[org] = s
	}
	return s
}

func (c *Coordinator) setStatus(org string, fn func(*OrgStatus)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	fn(c.st(org))
}

// update — запись плюс событие changed (в JS его даёт каждая mutate).
func (c *Coordinator) update(ctx context.Context, org string, fn func(Tx) error) error {
	err := c.Store.Update(ctx, org, func(tx Tx) error {
		if err := fn(tx); err != nil {
			return err
		}
		return tx.AddEvent("changed", struct{}{})
	})
	if err == nil {
		c.Hub.Wake(org)
	}
	return err
}

// ---------- вспомогательные ----------

func totalUnits(o *Order) int {
	n := 0
	for _, it := range o.Items {
		n += it.Qty
	}
	return n
}

func remainingOf(o *Order) map[string]int {
	left := map[string]int{}
	for _, it := range o.Items {
		left[it.Barcode] += it.Qty
	}
	for _, u := range o.Units {
		left[u.Barcode]--
	}
	return left
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func (c *Coordinator) productMarked(tx Tx, barcode string) (bool, error) {
	p, err := tx.Product(barcode)
	if err != nil {
		return false, err
	}
	return p != nil && p.Marked(), nil
}

func (c *Coordinator) isComplete(tx Tx, o *Order) (bool, error) {
	if len(o.Units) != totalUnits(o) {
		return false, nil
	}
	for _, u := range o.Units {
		m, err := c.productMarked(tx, u.Barcode)
		if err != nil {
			return false, err
		}
		if m && u.KizID == "" {
			return false, nil
		}
	}
	return true, nil
}

func (c *Coordinator) needsKizNow(tx Tx, o *Order) (bool, error) {
	for _, u := range o.Units {
		if u.KizID != "" {
			continue
		}
		m, err := c.productMarked(tx, u.Barcode)
		if err != nil {
			return false, err
		}
		if m {
			return true, nil
		}
	}
	return false, nil
}

func (c *Coordinator) orderView(tx Tx, o *Order) (OrderView, error) {
	left := remainingOf(o)
	v := OrderView{
		ID: o.ID, Marketplace: o.Marketplace, ExternalID: o.ExternalID, ShipBy: o.ShipBy, Status: o.Status,
		StickerPrinted: o.StickerPrinted, Multi: totalUnits(o) > 1,
		Items: []ItemView{}, Units: []UnitView{},
	}
	if isUrgentCandidate(o) {
		org, err := tx.Org()
		if err != nil {
			return v, err
		}
		if ms, ok := parseMs(string(o.ShipBy)); ok && ms <= c.urgentLimit(org) {
			v.Urgent = true
		}
	}
	if o.Sticker != nil {
		v.StickerCode = NStr(o.Sticker.Code)
		v.LabelVersion = o.Sticker.Version
	}
	for _, it := range o.Items {
		p, err := tx.Product(it.Barcode)
		if err != nil {
			return v, err
		}
		l := left[it.Barcode]
		if l < 0 {
			l = 0
		}
		v.Items = append(v.Items, ItemView{Barcode: it.Barcode, Qty: it.Qty, Done: it.Qty - l, Product: p})
	}
	for _, u := range o.Units {
		uv := UnitView{Barcode: u.Barcode, KizID: NStr(u.KizID)}
		if u.KizID != "" {
			m, err := tx.Marking(u.KizID)
			if err != nil {
				return v, err
			}
			if m != nil {
				uv.Kiz = NStr(m.CIS)
				uv.Check = NStr(m.Check)
			}
		}
		v.Units = append(v.Units, uv)
	}
	return v, nil
}

func (c *Coordinator) leaseResult(tx Tx, o *Order, l *Lease) (*LeaseResult, error) {
	v, err := c.orderView(tx, o)
	if err != nil {
		return nil, err
	}
	needs, err := c.needsKizNow(tx, o)
	if err != nil {
		return nil, err
	}
	done, err := c.isComplete(tx, o)
	if err != nil {
		return nil, err
	}
	return &LeaseResult{
		OrderID: o.ID, LeaseID: l.ID, ExpiresAt: l.ExpiresAt, StickerCode: v.StickerCode, LabelVersion: v.LabelVersion,
		NeedsKiz: needs, Complete: done, Multi: totalUnits(o) > 1, Order: v,
	}, nil
}

// releaseLeaseIn снимает аренду. order передают, если вызывающий уже держит
// заказ в руках: две копии одной строки в одной транзакции затёрли бы друг друга.
func (c *Coordinator) releaseLeaseIn(tx Tx, l *Lease, order *Order, reason string) error {
	if err := tx.DeleteLease(l.ID); err != nil {
		return err
	}
	if order == nil {
		var err error
		if order, err = tx.Order(l.OrderID); err != nil {
			return err
		}
	}
	if order == nil || string(order.Lease) != l.ID {
		return nil
	}
	order.Lease = ""
	// Коды, зарезервированные под незавершённую сборку, освобождаются.
	for _, u := range order.Units {
		if u.KizID == "" {
			continue
		}
		m, err := tx.Marking(u.KizID)
		if err != nil {
			return err
		}
		if m != nil && m.Status == "reserved" {
			if err := tx.DeleteMarking(m.ID); err != nil {
				return err
			}
		}
	}
	order.Units = []Unit{}
	order.Ops = []string{}
	if order.Status == "leased" {
		// Стикер уже существует физически — заказ разбирает старший (ТЗ 6.2).
		if order.StickerPrinted {
			order.Status = "review"
			order.Review = &Review{Reason: reason, At: c.Now()}
		} else {
			order.Status = "new"
		}
	}
	return tx.PutOrder(order)
}

// expireIn снимает истёкшие аренды и пишет lease.expired в поток событий.
func (c *Coordinator) expireIn(tx Tx) (int, error) {
	leases, err := tx.Leases()
	if err != nil {
		return 0, err
	}
	n := 0
	for _, l := range leases {
		if l.ExpiresAt <= c.Now() {
			if err := c.releaseLeaseIn(tx, l, nil, "lease.expired"); err != nil {
				return n, err
			}
			if err := tx.AddEvent("lease.expired", map[string]any{"orderId": l.OrderID, "workstation": l.Workstation}); err != nil {
				return n, err
			}
			n++
		}
	}
	return n, nil
}

func (c *Coordinator) leaseValid(tx Tx, leaseID, orderID string) (*Lease, bool, error) {
	l, err := tx.Lease(leaseID)
	if err != nil || l == nil || l.OrderID != orderID || l.ExpiresAt <= c.Now() {
		return l, false, err
	}
	ws, err := tx.Workstation(l.Workstation)
	if err != nil {
		return l, false, err
	}
	return l, !(ws != nil && ws.Revoked), nil
}

func (c *Coordinator) requireLease(tx Tx, orderID, leaseID string) (*Order, *Lease, error) {
	if _, err := c.expireIn(tx); err != nil {
		return nil, nil, err
	}
	o, err := tx.Order(orderID)
	if err != nil {
		return nil, nil, err
	}
	if o == nil {
		return nil, nil, Err("order.notFound")
	}
	if o.Status == "cancelled" {
		return nil, nil, Err("order.cancelled")
	}
	l, ok, err := c.leaseValid(tx, leaseID, orderID)
	if err != nil {
		return nil, nil, err
	}
	if !ok {
		return nil, nil, Err("lease.expired")
	}
	return o, l, nil
}

// ---------- выбор заказа ----------

// parseMs — как Date.parse в JS; ok=false вместо NaN.
func parseMs(s string) (int64, bool) {
	if s == "" {
		s = "9999"
	}
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05", "2006-01-02T15:04:05.999999999", "2006-01-02", "2006"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UnixMilli(), true
		}
	}
	return 0, false
}

// cmpTime — разность дат; NaN (ok=false) в JS ложно и передаёт решение следующему критерию.
func cmpTime(a, b string) int {
	x, ok1 := parseMs(a)
	y, ok2 := parseMs(b)
	if !ok1 || !ok2 {
		return 0
	}
	switch {
	case x < y:
		return -1
	case x > y:
		return 1
	}
	return 0
}

// UrgentHoursDefault — порог срочности, если организация не задала urgentHours.
const UrgentHoursDefault = 4

// isUrgentCandidate — срочным может быть только свободный новый заказ со сроком:
// уже взятый в сборку никому не помешает, а без срока отгрузки спешить некуда.
func isUrgentCandidate(o *Order) bool {
	return o.Status == "new" && o.Lease == "" && o.ShipBy != ""
}

// urgentLimit — момент (мс), раньше которого срок отгрузки делает заказ срочным.
// Просроченные заказы тоже попадают: сравнение «не позже», без нижней границы.
func (c *Coordinator) urgentLimit(org *Org) int64 {
	h := org.Settings.UrgentHours
	if h <= 0 {
		h = UrgentHoursDefault
	}
	return c.Now() + int64(h*3600*1000)
}

// urgentOrders — срочные заказы по возрастанию срока отгрузки. В режиме «от
// товара» порядок между товарами задаёт то, что лежит перед упаковщиком, —
// без этого заказ с кружкой мог ждать, пока не кончится коробка футболок.
func (c *Coordinator) urgentOrders(tx Tx) ([]*Order, error) {
	org, err := tx.Org()
	if err != nil {
		return nil, err
	}
	news, err := tx.OrdersByStatus("new")
	if err != nil {
		return nil, err
	}
	limit := c.urgentLimit(org)
	var out []*Order
	for _, o := range news {
		if !isUrgentCandidate(o) {
			continue
		}
		if ms, ok := parseMs(string(o.ShipBy)); ok && ms <= limit {
			out = append(out, o)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return cmpTime(string(out[i].ShipBy), string(out[j].ShipBy)) < 0 })
	return out, nil
}

type pickQuery struct {
	Barcode   string // пусто — режим «от задания»
	Accepts   string
	Warehouse string
}

// pickOrder: ближайший срок отгрузки → заказ, который этот скан завершает целиком →
// склад места → старший по времени создания (ТЗ 6.3).
func (c *Coordinator) pickOrder(tx Tx, q pickQuery) (*Order, *CodeError, error) {
	var candidates []*Order
	var err error
	if q.Barcode != "" {
		candidates, err = tx.OrdersByBarcode(q.Barcode)
	} else {
		// Без штрихкода кандидаты — все заказы; для решения хватает новых и арендованных.
		candidates, err = tx.OrdersByStatus("new", "leased")
	}
	if err != nil {
		return nil, nil, err
	}
	if len(candidates) == 0 {
		if q.Barcode == "" {
			return nil, Err("order.notFound"), nil
		}
		p, err := tx.Product(q.Barcode)
		if err != nil {
			return nil, nil, err
		}
		if p != nil {
			return nil, Err("order.notFound"), nil
		}
		return nil, Err("product.unknown"), nil
	}
	var free, allowed []*Order
	leased := false
	for _, o := range candidates {
		if o.Status == "new" && o.Lease == "" {
			free = append(free, o)
		}
		if o.Status == "leased" {
			leased = true
		}
	}
	for _, o := range free {
		if q.Accepts != "single" || totalUnits(o) == 1 {
			allowed = append(allowed, o)
		}
	}
	if len(allowed) == 0 {
		switch {
		case len(free) > 0:
			return nil, Err("order.onlyMulti", "count", len(free)), nil
		case leased:
			return nil, Err("order.allLeased"), nil
		}
		return nil, Err("order.notFound"), nil
	}
	sort.SliceStable(allowed, func(i, j int) bool {
		a, b := allowed[i], allowed[j]
		if d := cmpTime(string(a.ShipBy), string(b.ShipBy)); d != 0 {
			return d < 0
		}
		one := func(o *Order) int {
			if totalUnits(o) == 1 {
				return 0
			}
			return 1
		}
		if d := one(a) - one(b); d != 0 {
			return d < 0
		}
		wh := func(o *Order) int {
			if string(o.Warehouse) == q.Warehouse {
				return 0
			}
			return 1
		}
		if d := wh(a) - wh(b); d != 0 {
			return d < 0
		}
		return cmpTime(a.CreatedAt, b.CreatedAt) < 0
	})
	// Строгий порядок по срокам (urgentPolicy: "block"): пока есть срочные заказы,
	// товар, которого среди них нет, не берётся — упаковщику говорят, что нести.
	// Срочные фильтруются по accepts так же, как кандидаты: место «только одиночные»
	// не должно упираться в многопозиционный срочный заказ, который оно не возьмёт.
	if q.Barcode != "" {
		org, err := tx.Org()
		if err != nil {
			return nil, nil, err
		}
		if org.Settings.UrgentPolicy == "block" {
			all, err := c.urgentOrders(tx)
			if err != nil {
				return nil, nil, err
			}
			var urgent []*Order
			mine := map[string]bool{}
			for _, o := range all {
				if q.Accepts != "single" || totalUnits(o) == 1 {
					urgent = append(urgent, o)
					mine[o.ID] = true
				}
			}
			if len(urgent) > 0 && !mine[allowed[0].ID] {
				var names []string
				seen := map[string]bool{}
			collect:
				for _, o := range urgent {
					for _, it := range o.Items {
						if seen[it.Barcode] {
							continue
						}
						seen[it.Barcode] = true
						name := it.Barcode
						p, err := tx.Product(it.Barcode)
						if err != nil {
							return nil, nil, err
						}
						if n, ok := p["name"].(string); ok && n != "" {
							name = n
						}
						names = append(names, name)
						if len(names) == 3 {
							break collect
						}
					}
				}
				return nil, Err("order.urgentFirst", "count", len(urgent), "items", strings.Join(names, ", ")), nil
			}
		}
	}
	return allowed[0], nil, nil
}

// ---------- аренды и сборка ----------

type LeaseReq struct {
	Barcode     string
	Workstation string
	InstanceID  string
	Accepts     string
	Warehouse   string
}

func (c *Coordinator) notRevoked(tx Tx, ws string) error {
	w, err := tx.Workstation(ws)
	if err != nil {
		return err
	}
	if w != nil && w.Revoked {
		return Err("workstation.revoked")
	}
	return nil
}

func (c *Coordinator) takeLease(tx Tx, o *Order, ws, instance string, ttl time.Duration, units []Unit, batch bool) (*Lease, error) {
	l := &Lease{ID: ULID(c.Now()), OrderID: o.ID, Workstation: ws, InstanceID: instance, CreatedAt: c.Now(), ExpiresAt: c.Now() + ttl.Milliseconds(), Batch: batch}
	if err := tx.PutLease(l); err != nil {
		return nil, err
	}
	o.Lease = NStr(l.ID)
	o.Status = "leased"
	o.Units = units
	if o.Units == nil {
		o.Units = []Unit{}
	}
	o.Ops = []string{}
	return l, tx.PutOrder(o)
}

// MatchAndLease — режим «от товара». Повтор того же instanceId — та же аренда.
// LeaseNext (barcode пуст) — режим «от задания»: первый экземпляр ещё не набран.
func (c *Coordinator) MatchAndLease(ctx context.Context, org string, r LeaseReq) (*LeaseResult, error) {
	var out *LeaseResult
	err := c.update(ctx, org, func(tx Tx) error {
		if _, err := c.expireIn(tx); err != nil {
			return err
		}
		if err := c.notRevoked(tx, r.Workstation); err != nil {
			return err
		}
		if ex, err := tx.LeaseByInstance(r.Workstation, r.InstanceID); err != nil {
			return err
		} else if ex != nil {
			if o, err := tx.Order(ex.OrderID); err != nil {
				return err
			} else if o != nil {
				out, err = c.leaseResult(tx, o, ex)
				return err
			}
		}
		o, ce, err := c.pickOrder(tx, pickQuery{r.Barcode, r.Accepts, r.Warehouse})
		if err != nil {
			return err
		}
		if ce != nil {
			if r.Barcode != "" {
				if ce.Params == nil {
					ce.Params = map[string]any{}
				}
				ce.Params["barcode"] = r.Barcode
			}
			return ce
		}
		units := []Unit{}
		if r.Barcode != "" {
			units = []Unit{{Barcode: r.Barcode}}
		}
		l, err := c.takeLease(tx, o, r.Workstation, r.InstanceID, LeaseTTL, units, false)
		if err != nil {
			return err
		}
		out, err = c.leaseResult(tx, o, l)
		return err
	})
	return out, err
}

type StickerOut struct {
	Sticker
	OrderID string `json:"orderId"`
}

// LeaseBatch — пакет аренд для работы без связи (ТЗ 6.2): заказы с ближайшим
// сроком отгрузки, без товара на входе; живут дольше обычных, потому что без
// связи их не продлить.
func (c *Coordinator) LeaseBatch(ctx context.Context, org, workstation string, count int, accepts, warehouse string, ttl time.Duration) ([]*LeaseResult, []StickerOut, error) {
	if count <= 0 {
		count = 30
	}
	if ttl <= 0 {
		ttl = 2 * time.Hour
	}
	if ttl < LeaseTTL {
		ttl = LeaseTTL
	}
	if ttl > 4*time.Hour {
		ttl = 4 * time.Hour
	}
	var leases []*LeaseResult
	var stickers []StickerOut
	err := c.update(ctx, org, func(tx Tx) error {
		leases, stickers = nil, nil
		if _, err := c.expireIn(tx); err != nil {
			return err
		}
		if err := c.notRevoked(tx, workstation); err != nil {
			return err
		}
		for n := 0; n < count; n++ {
			o, ce, err := c.pickOrder(tx, pickQuery{"", accepts, warehouse})
			if err != nil {
				return err
			}
			if ce != nil {
				break
			}
			l, err := c.takeLease(tx, o, workstation, "batch:"+workstation+":"+itoa(n)+":"+itoa64(c.Now()), ttl, nil, true)
			if err != nil {
				return err
			}
			res, err := c.leaseResult(tx, o, l)
			if err != nil {
				return err
			}
			leases = append(leases, res)
			if st, err := tx.Sticker(o.ID); err != nil {
				return err
			} else if st != nil {
				stickers = append(stickers, StickerOut{*st, o.ID})
			}
		}
		return nil
	})
	return leases, stickers, err
}

type ItemReq struct{ OrderID, LeaseID, Barcode, Op string }

func (c *Coordinator) AddItem(ctx context.Context, org string, r ItemReq) (*LeaseResult, error) {
	var out *LeaseResult
	err := c.update(ctx, org, func(tx Tx) error {
		o, l, err := c.requireLease(tx, r.OrderID, r.LeaseID)
		if err != nil {
			return err
		}
		if r.Op != "" && contains(o.Ops, r.Op) {
			out, err = c.leaseResult(tx, o, l)
			return err
		}
		left := remainingOf(o)
		if v, ok := left[r.Barcode]; !ok || v < 0 {
			return Err("item.notInOrder", "barcode", r.Barcode)
		} else if v == 0 {
			return Err("item.alreadyComplete", "barcode", r.Barcode)
		}
		if needs, err := c.needsKizNow(tx, o); err != nil {
			return err
		} else if needs {
			return Err("kiz.pending")
		}
		o.Units = append(o.Units, Unit{Barcode: r.Barcode})
		if r.Op != "" {
			o.Ops = append(o.Ops, r.Op)
			// Первый экземпляр заказа из пакетной аренды приходит с op
			// «<instanceId>:adopt»: аренда переходит к экземпляру процесса.
			if inst, ok := strings.CutSuffix(r.Op, ":adopt"); ok && inst != "" && l.Batch {
				l.InstanceID = inst
				if err := tx.PutLease(l); err != nil {
					return err
				}
			}
		}
		if err := tx.PutOrder(o); err != nil {
			return err
		}
		out, err = c.leaseResult(tx, o, l)
		return err
	})
	return out, err
}

func (c *Coordinator) checkKiz(ctx context.Context, org, cis, raw string) (*KizCheck, error) {
	var cached *KizCheck
	var at int64
	if err := c.Store.View(ctx, org, func(tx Tx) (err error) { cached, at, err = tx.KizCheck(cis); return }); err != nil {
		return nil, err
	}
	if cached != nil && c.Now()-at < KizCacheTTL.Milliseconds() {
		return cached, nil
	}
	chk, err := c.Prov.KizChecker(ctx, org)
	if err != nil {
		return nil, err
	}
	if chk == nil {
		return nil, Err("kiz.checkUnavailable")
	}
	res, err := chk.Check(ctx, cis, raw)
	if err != nil {
		c.setStatus(org, func(s *OrgStatus) { s.Kiz = "degraded" })
		cause := err.Error()
		if ae, ok := err.(*AdapterError); ok {
			cause = ae.Code
		}
		return nil, Err("kiz.checkUnavailable", "cause", cause)
	}
	c.setStatus(org, func(s *OrgStatus) { s.Kiz = "online" })
	return &res, nil
}

type KizReq struct{ OrderID, LeaseID, KizID, CIS, GTIN, Raw, Op string }

// AttachKiz привязывает КИЗ к ожидающему экземпляру. Проверки по порядку:
// код уже использован → GTIN не того товара → ГИС МТ (статус, владелец).
func (c *Coordinator) AttachKiz(ctx context.Context, org string, r KizReq) (*LeaseResult, error) {
	// Сеть — вне транзакции: проверка в ГИС МТ не держит остальные места.
	var pre *Order
	var dupGlobal, dupInOrder, deferSetting bool
	err := c.Store.View(ctx, org, func(tx Tx) error {
		var err error
		if pre, err = tx.Order(r.OrderID); err != nil {
			return err
		}
		o, err := tx.Org()
		if err != nil {
			return err
		}
		deferSetting = o.Settings.DeferKizCheck
		ms, err := tx.MarkingByCIS(r.CIS)
		if err != nil {
			return err
		}
		for _, m := range ms {
			if m.OrderID != r.OrderID && m.Status != "quarantine" {
				dupGlobal = true
			}
		}
		if pre != nil {
			for _, u := range pre.Units {
				if u.KizID == "" {
					continue
				}
				m, err := tx.Marking(u.KizID)
				if err != nil {
					return err
				}
				if m != nil && m.CIS == r.CIS {
					dupInOrder = true
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	// Повтор того же шага после аварии: КИЗ уже привязан этим шагом.
	if r.Op != "" && pre != nil && contains(pre.Ops, r.Op) {
		var out *LeaseResult
		err := c.update(ctx, org, func(tx Tx) error {
			o, l, err := c.requireLease(tx, r.OrderID, r.LeaseID)
			if err != nil {
				return err
			}
			out, err = c.leaseResult(tx, o, l)
			return err
		})
		return out, err
	}
	if dupGlobal {
		return nil, Err("kiz.used", "cis", r.CIS)
	}
	if dupInOrder {
		return nil, Err("kiz.duplicateInOrder", "cis", r.CIS)
	}
	check, err := c.checkKiz(ctx, org, r.CIS, r.Raw)
	deferred := false
	if err != nil {
		if ce, ok := err.(*CodeError); ok && ce.Code == "kiz.checkUnavailable" && deferSetting {
			deferred = true
			check = nil
		} else {
			return nil, err
		}
	}
	var out *LeaseResult
	var soft error
	err = c.update(ctx, org, func(tx Tx) error {
		out, soft = nil, nil
		o, l, err := c.requireLease(tx, r.OrderID, r.LeaseID)
		if err != nil {
			return err
		}
		if r.Op != "" && contains(o.Ops, r.Op) {
			out, err = c.leaseResult(tx, o, l)
			return err
		}
		ms, err := tx.MarkingByCIS(r.CIS)
		if err != nil {
			return err
		}
		for _, m := range ms {
			if m.Status != "quarantine" {
				return Err("kiz.used", "cis", r.CIS)
			}
		}
		unit := -1
		for i, u := range o.Units {
			if u.KizID != "" {
				continue
			}
			if m, err := c.productMarked(tx, u.Barcode); err != nil {
				return err
			} else if m {
				unit = i
				break
			}
		}
		if unit < 0 {
			return Err("kiz.notExpected")
		}
		p, err := tx.Product(o.Units[unit].Barcode)
		if err != nil {
			return err
		}
		if p.GTIN() != r.GTIN {
			return Err("kiz.wrongGtin", "expected", p.GTIN(), "got", r.GTIN)
		}
		if check != nil {
			if err := tx.PutKizCheck(r.CIS, *check, c.Now()); err != nil {
				return err
			}
			if check.Status != "ok" {
				// Не в обороте или чужой — товар в карантин (ТЗ 6.4). Запись
				// карантина должна пережить отказ, поэтому ошибка возвращается
				// наружу после фиксации, а не откатывает транзакцию.
				soft = Err("kiz."+check.Status, "cis", r.CIS)
				return tx.PutMarking(&Marking{ID: r.KizID, CIS: r.CIS, GTIN: r.GTIN, OrderID: r.OrderID, Status: "quarantine", Reason: check.Status, Raw: r.Raw, At: c.Now()})
			}
		}
		chk := "ok"
		if deferred {
			chk = "deferred"
		}
		if err := tx.PutMarking(&Marking{ID: r.KizID, CIS: r.CIS, GTIN: r.GTIN, OrderID: r.OrderID, Status: "reserved", Raw: r.Raw, Check: chk, At: c.Now()}); err != nil {
			return err
		}
		o.Units[unit].KizID = r.KizID
		if r.Op != "" {
			o.Ops = append(o.Ops, r.Op)
		}
		if err := tx.PutOrder(o); err != nil {
			return err
		}
		out, err = c.leaseResult(tx, o, l)
		return err
	})
	if err != nil {
		return nil, err
	}
	if soft != nil {
		return nil, soft
	}
	return out, nil
}

func (c *Coordinator) MarkStickerPrinted(ctx context.Context, org, orderID string) error {
	return c.update(ctx, org, func(tx Tx) error {
		o, err := tx.Order(orderID)
		if err != nil || o == nil {
			return err
		}
		if o.StickerPrinted {
			return nil
		}
		o.StickerPrinted = true
		o.StickerPrintAt = c.Now()
		return tx.PutOrder(o)
	})
}

func (c *Coordinator) Renew(ctx context.Context, org, leaseID string) (int64, error) {
	var exp int64
	err := c.update(ctx, org, func(tx Tx) error {
		if _, err := c.expireIn(tx); err != nil {
			return err
		}
		l, err := tx.Lease(leaseID)
		if err != nil {
			return err
		}
		if l == nil {
			return Err("lease.expired")
		}
		// Пакетная аренда продлевается на свой срок, а не на обычные 10 минут.
		ttl := LeaseTTL.Milliseconds()
		if l.Batch {
			ttl = l.ExpiresAt - l.CreatedAt
		}
		l.ExpiresAt = c.Now() + ttl
		exp = l.ExpiresAt
		return tx.PutLease(l)
	})
	return exp, err
}

type CompleteResult struct {
	OrderID string `json:"orderId"`
	Status  string `json:"status"`
}

// Complete — завершение только по действующей аренде (ТЗ 6.2); повтор по той же
// аренде, уже завершённой, возвращает тот же ответ.
func (c *Coordinator) Complete(ctx context.Context, org, orderID, leaseID string) (*CompleteResult, error) {
	var out *CompleteResult
	err := c.update(ctx, org, func(tx Tx) error {
		o, err := tx.Order(orderID)
		if err != nil {
			return err
		}
		if o != nil && o.Status == "assembled" && o.CompletedLease == leaseID {
			out = &CompleteResult{orderID, "assembled"}
			return nil
		}
		o, l, err := c.requireLease(tx, orderID, leaseID)
		if err != nil {
			return err
		}
		if done, err := c.isComplete(tx, o); err != nil {
			return err
		} else if !done {
			return Err("order.incomplete")
		}
		o.Status = "assembled"
		o.CompletedAt = c.Now()
		o.CompletedLease = leaseID
		o.CompletedBy = l.Workstation
		if err := tx.DeleteLease(leaseID); err != nil {
			return err
		}
		o.Lease = ""
		var kiz []string
		for _, u := range o.Units {
			if u.KizID == "" {
				continue
			}
			m, err := tx.Marking(u.KizID)
			if err != nil {
				return err
			}
			if m != nil {
				m.Status = "attached"
				kiz = append(kiz, m.CIS)
				if err := tx.PutMarking(m); err != nil {
					return err
				}
			}
		}
		if err := tx.PutOrder(o); err != nil {
			return err
		}
		org, err := tx.Org()
		if err != nil {
			return err
		}
		org.Counters.Assembled++
		if err := tx.SaveOrg(org); err != nil {
			return err
		}
		// Внешние действия — в очередь с ключом идемпотентности (ТЗ 3.4).
		if len(kiz) > 0 {
			if err := c.enqueue(tx, "kiz:"+o.ID+":"+strings.Join(kiz, ","), "mp.attachKiz", TaskInput{OrderID: o.ID, CIS: kiz}); err != nil {
				return err
			}
		}
		if err := c.enqueue(tx, "status:"+o.ID+":assembled", "mp.assembled", TaskInput{OrderID: o.ID}); err != nil {
			return err
		}
		out = &CompleteResult{orderID, "assembled"}
		return nil
	})
	return out, err
}

// Release — отказ от сборки: аренда снимается.
func (c *Coordinator) Release(ctx context.Context, org, orderID, leaseID, reason string) error {
	if reason == "" {
		reason = "released"
	}
	return c.update(ctx, org, func(tx Tx) error {
		l, err := tx.Lease(leaseID)
		if err != nil || l == nil || l.OrderID != orderID {
			return err
		}
		return c.releaseLeaseIn(tx, l, nil, reason)
	})
}

// ExpireLeases — фоновая уборка; возвращает число снятых аренд.
func (c *Coordinator) ExpireLeases(ctx context.Context, org string) (int, error) {
	due := false
	if err := c.Store.View(ctx, org, func(tx Tx) error {
		ls, err := tx.Leases()
		for _, l := range ls {
			if l.ExpiresAt <= c.Now() {
				due = true
			}
		}
		return err
	}); err != nil || !due {
		return 0, err
	}
	n := 0
	err := c.update(ctx, org, func(tx Tx) (err error) { n, err = c.expireIn(tx); return })
	return n, err
}

// ResolveReview — старший разбирает заказ: «return» возвращает его в пул со
// следующей версией стикера.
func (c *Coordinator) ResolveReview(ctx context.Context, org, orderID, action string) error {
	if action != "return" && action != "ack" {
		return Err("request.invalid", "field", "action")
	}
	return c.update(ctx, org, func(tx Tx) error {
		o, err := tx.Order(orderID)
		if err != nil {
			return err
		}
		if o == nil || (o.Status != "review" && o.Review == nil) {
			return Err("order.notInReview")
		}
		if action == "return" && o.Status == "review" {
			o.Status = "new"
			o.StickerPrinted = false
			if o.Sticker != nil {
				o.Sticker.Version++
			}
		}
		o.Review = nil
		return tx.PutOrder(o)
	})
}

func (c *Coordinator) QuarantineResolve(ctx context.Context, org, kizID, decision string) error {
	if decision != "writeOff" && decision != "release" {
		return Err("request.invalid", "field", "decision")
	}
	return c.update(ctx, org, func(tx Tx) error {
		m, err := tx.Marking(kizID)
		if err != nil {
			return err
		}
		if m == nil {
			return Err("kiz.unknown")
		}
		if decision == "release" {
			return tx.DeleteMarking(kizID)
		}
		m.Decision = decision
		return tx.PutMarking(m)
	})
}

// ---------- отмены ----------

type CancelInfo struct {
	OrderID        string `json:"orderId"`
	Workstation    NStr   `json:"workstation"`
	StickerPrinted bool   `json:"stickerPrinted"`
	WasStatus      string `json:"wasStatus"`
}

func (c *Coordinator) CancelOrder(ctx context.Context, org, orderID string) (*CancelInfo, error) {
	var info *CancelInfo
	err := c.update(ctx, org, func(tx Tx) error {
		info = nil
		o, err := tx.Order(orderID)
		if err != nil || o == nil || o.Status == "cancelled" {
			return err
		}
		info = &CancelInfo{OrderID: orderID, StickerPrinted: o.StickerPrinted, WasStatus: o.Status}
		if o.Lease != "" {
			l, err := tx.Lease(string(o.Lease))
			if err != nil {
				return err
			}
			if l != nil {
				info.Workstation = NStr(l.Workstation)
				if err := c.releaseLeaseIn(tx, l, o, "order.cancelled"); err != nil {
					return err
				}
			}
		}
		o.Status = "cancelled"
		o.CancelledAt = c.Now()
		ms, err := tx.MarkingByOrder(orderID)
		if err != nil {
			return err
		}
		for _, m := range ms {
			if m.Status != "quarantine" {
				if err := tx.DeleteMarking(m.ID); err != nil {
					return err
				}
			}
		}
		// Отменённый после сборки заказ — на разбор: стикер нужно снять.
		if info.WasStatus == "assembled" || info.WasStatus == "in_supply" {
			o.Review = &Review{Reason: "order.cancelledAfterAssembly", At: c.Now()}
		}
		if err := tx.PutOrder(o); err != nil {
			return err
		}
		return tx.AddEvent("order.cancelled", info)
	})
	return info, err
}

// ---------- данные ----------

func (c *Coordinator) Order(ctx context.Context, org, id string) (*OrderView, error) {
	var v *OrderView
	err := c.Store.View(ctx, org, func(tx Tx) error {
		o, err := tx.Order(id)
		if err != nil || o == nil {
			return err
		}
		ov, err := c.orderView(tx, o)
		v = &ov
		return err
	})
	return v, err
}

func (c *Coordinator) Sticker(ctx context.Context, org, orderID string) (*Sticker, error) {
	var st *Sticker
	err := c.Store.View(ctx, org, func(tx Tx) (err error) { st, err = tx.Sticker(orderID); return })
	return st, err
}

// StickerOrder — это код стикера какого-то заказа? (приём скана отличает стикер от товара)
func (c *Coordinator) StickerOrder(ctx context.Context, org, code string) (string, error) {
	id := ""
	err := c.Store.View(ctx, org, func(tx Tx) error {
		o, err := tx.OrderByStickerCode(code)
		if o != nil {
			id = o.ID
		}
		return err
	})
	return id, err
}

func itoa(n int) string     { return itoa64(int64(n)) }
func itoa64(n int64) string { return strings.TrimSpace(strings.Replace(formatInt(n), "+", "", 1)) }
