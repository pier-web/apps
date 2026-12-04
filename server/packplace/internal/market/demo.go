package market

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"

	"packplace/internal/coord"
)

// Демо-площадка (порт src/packplace/demo.js): выдуманные товары, задания WB,
// Ozon и Яндекс Маркета, стикеры и коды маркировки. Нужна для тестов и локальной разработки;
// на сервере включается флагом PACKPLACE_DEMO=1 и никогда — по умолчанию.

const GS = "\x1d"

func checkDigit(body string) string {
	sum := 0
	for i := len(body) - 1; i >= 0; i-- {
		d := int(body[i] - '0')
		if (len(body)-1-i)%2 == 0 {
			sum += d * 3
		} else {
			sum += d
		}
	}
	return fmt.Sprint((10 - sum%10) % 10)
}

func ean13(body12 string) string { return body12 + checkDigit(body12) }

var nonB64 = regexp.MustCompile(`[^A-Za-z0-9+/=]`)

// MakeKiz — КИЗ Честного знака: 01 GTIN 21 серийный GS 91 ключ GS 92 подпись.
func MakeKiz(gtin14, serial string) string {
	tail := nonB64.ReplaceAllString(base64.StdEncoding.EncodeToString([]byte(gtin14+serial)), "")
	for len(tail) < 44 {
		tail += "A"
	}
	return "01" + gtin14 + "21" + serial + GS + "91EE10" + GS + "92" + tail[:44]
}

// CIS — часть кода до первого GS (то, что хранится и проверяется).
func CIS(code string) string { return strings.SplitN(code, GS, 2)[0] }

type DemoProduct struct {
	Barcode, GTIN, Name, NameEn, Color, ColorEn, Size, SKU string
	Marked                                                 bool
}

func (p DemoProduct) Map() coord.Product {
	return coord.Product{"barcode": p.Barcode, "gtin": p.GTIN, "name": p.Name, "nameEn": p.NameEn, "color": p.Color, "colorEn": p.ColorEn, "size": p.Size, "marked": p.Marked, "sku": p.SKU}
}

var DemoProducts = func() []DemoProduct {
	raw := []DemoProduct{
		{Name: "Футболка базовая", NameEn: "Basic T-shirt", Color: "чёрный", ColorEn: "black", Size: "M", Marked: true},
		{Name: "Футболка базовая", NameEn: "Basic T-shirt", Color: "белый", ColorEn: "white", Size: "L", Marked: true},
		{Name: "Носки хлопок, 3 пары", NameEn: "Cotton socks, 3 pairs", Color: "серый", ColorEn: "grey", Size: "39–42", Marked: true},
		{Name: "Кружка керамическая 350 мл", NameEn: "Ceramic mug 350 ml", Color: "синий", ColorEn: "blue", Size: "—"},
		{Name: "Чехол для телефона", NameEn: "Phone case", Color: "прозрачный", ColorEn: "clear", Size: "6.1″"},
		{Name: "Кроссовки беговые", NameEn: "Running shoes", Color: "синий", ColorEn: "navy", Size: "42", Marked: true},
	}
	for i := range raw {
		raw[i].Barcode = ean13(fmt.Sprintf("46070000000%d", i+1))
		raw[i].GTIN = "0" + raw[i].Barcode
		raw[i].SKU = "SKU-" + raw[i].Barcode[len(raw[i].Barcode)-4:]
	}
	return raw
}()

// P — товар по номеру с единицы, как P(i) в тестах JS.
func P(i int) DemoProduct { return DemoProducts[i-1] }

type DemoKiz struct {
	Product string
	Code    string
	Status  string
}

func DemoKizList() []DemoKiz {
	var out []DemoKiz
	for _, p := range DemoProducts {
		if !p.Marked {
			continue
		}
		for i := 1; i <= 6; i++ {
			out = append(out, DemoKiz{p.Barcode, MakeKiz(p.GTIN, fmt.Sprintf("%sX%09d", p.Barcode[len(p.Barcode)-3:], i)), "ok"})
		}
	}
	shoes := P(6)
	out = append(out, DemoKiz{shoes.Barcode, MakeKiz(shoes.GTIN, "BAD0000000001"), "notInCirculation"})
	out = append(out, DemoKiz{shoes.Barcode, MakeKiz(shoes.GTIN, "ALIEN00000001"), "foreignOwner"})
	return out
}

// KizFor — n-й годный код товара i (kizFor из тестов JS).
func KizFor(i, n int) string {
	k := 0
	for _, d := range DemoKizList() {
		if d.Product == P(i).Barcode && d.Status == "ok" {
			if k == n {
				return d.Code
			}
			k++
		}
	}
	panic("нет демо-КИЗ")
}

type seedOrder struct {
	mp, externalID, createdAt, shipBy string
	items                             []coord.OrderItem
}

func orderSeed(now int64) []seedOrder {
	h := func(n int) string {
		return time.UnixMilli(now + int64(n)*3600*1000).UTC().Format("2006-01-02T15:04:05.000Z")
	}
	ago := func(n int) string {
		return time.UnixMilli(now - int64(n)*60*1000).UTC().Format("2006-01-02T15:04:05.000Z")
	}
	it := func(i, q int) coord.OrderItem { return coord.OrderItem{Barcode: P(i).Barcode, Qty: q} }
	one := func(i int) []coord.OrderItem { return []coord.OrderItem{it(i, 1)} }
	return []seedOrder{
		{"wb", "4419237301", ago(240), h(3), one(1)},
		{"wb", "4419237302", ago(200), h(3), one(1)},
		{"wb", "4419237303", ago(190), h(5), one(4)},
		{"wb", "4419237304", ago(180), h(5), one(5)},
		{"wb", "4419237305", ago(170), h(6), one(6)},
		{"wb", "4419237306", ago(160), h(6), one(2)},
		{"wb", "4419237307", ago(150), h(8), one(4)},
		{"ozon", "0123456789-0001-1", ago(230), h(4), []coord.OrderItem{it(1, 2), it(3, 1)}},
		{"ozon", "0123456789-0002-1", ago(210), h(6), []coord.OrderItem{it(4, 1), it(5, 1)}},
		{"ozon", "0123456789-0003-1", ago(140), h(7), one(3)},
		{"ozon", "0123456789-0004-1", ago(130), h(7), one(5)},
		{"ozon", "0123456789-0005-1", ago(120), h(9), []coord.OrderItem{it(2, 1), it(6, 1)}},
		{"ym", "5530012001", ago(110), h(10), one(5)},
		{"ym", "5530012002", ago(105), h(10), []coord.OrderItem{it(4, 1), it(3, 1)}},
		{"ym", "5530012003", ago(100), h(11), []coord.OrderItem{it(5, 1), it(2, 1)}},
	}
}

func stickerCode(mp, externalID string) string {
	if mp == "wb" {
		return "*" + externalID[len(externalID)-8:]
	}
	return strings.ReplaceAll(externalID, "-", "")
}

// DemoMP — демо-адаптер площадки. Calls — журнал вызовов Perform (тесты
// проверяют, что действие с одним ключом не выполняется дважды).
type DemoMP struct {
	id       string
	mu       sync.Mutex
	orders   []seedOrder
	cancel   map[string]bool
	done     map[string]bool
	calls    []DemoCall
	failNext string
}

type DemoCall struct{ Type, Key string }

func NewDemoMP(id string, now int64) *DemoMP {
	m := &DemoMP{id: id, cancel: map[string]bool{}, done: map[string]bool{}}
	for _, o := range orderSeed(now) {
		if o.mp == id {
			m.orders = append(m.orders, o)
		}
	}
	return m
}

func (m *DemoMP) ID() string { return m.id }

func (m *DemoMP) Cancel(externalID string) {
	m.mu.Lock()
	m.cancel[externalID] = true
	m.mu.Unlock()
}

// FailNextCall: "lost" — дошло, ответ потерян; "definite" — площадка отказала; иное — неопределённая ошибка.
func (m *DemoMP) FailNextCall(mode string) {
	m.mu.Lock()
	m.failNext = mode
	m.mu.Unlock()
}

func (m *DemoMP) Calls() []DemoCall {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]DemoCall(nil), m.calls...)
}

func (m *DemoMP) CallsOf(typ string) int {
	n := 0
	for _, c := range m.Calls() {
		if c.Type == typ {
			n++
		}
	}
	return n
}

func (m *DemoMP) FetchNewOrders(context.Context) ([]coord.ExtOrder, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []coord.ExtOrder
	for _, o := range m.orders {
		e := coord.ExtOrder{ExternalID: o.externalID, CreatedAt: o.createdAt, ShipBy: o.shipBy, Warehouse: "MSK-1", Items: o.items}
		for _, it := range o.items {
			for _, p := range DemoProducts {
				if p.Barcode == it.Barcode {
					e.Products = append(e.Products, p.Map())
				}
			}
		}
		out = append(out, e)
	}
	return out, nil
}

func (m *DemoMP) FetchStickers(_ context.Context, orders []*coord.Order) ([]coord.Sticker, error) {
	var out []coord.Sticker
	for _, ord := range orders {
		code := stickerCode(m.id, ord.ExternalID)
		title := "OZON"
		switch m.id {
		case "wb":
			title = "WILDBERRIES"
		case "ym":
			title = "YANDEX MARKET"
		}
		out = append(out, coord.Sticker{ExternalID: ord.ExternalID, Format: "model", Version: 1, Code: code,
			Model: map[string]any{"marketplace": m.id, "title": title, "lines": []string{ord.ExternalID}, "code": code}})
	}
	return out, nil
}

func (m *DemoMP) OrderStatuses(_ context.Context, orders []*coord.Order) ([]coord.ExtStatus, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []coord.ExtStatus
	for _, o := range orders {
		out = append(out, coord.ExtStatus{ExternalID: o.ExternalID, Cancelled: m.cancel[o.ExternalID]})
	}
	return out, nil
}

func (m *DemoMP) key(typ string, in coord.TaskInput, ref coord.TaskRef) string {
	id := ""
	if ref.Order != nil {
		id = ref.Order.ExternalID
	} else if ref.Supply != nil {
		id = ref.Supply.ID
	}
	cis, _ := json.Marshal(in.CIS)
	if len(in.CIS) == 0 {
		cis = []byte(`""`)
	}
	return typ + ":" + id + ":" + string(cis)
}

func (m *DemoMP) Perform(_ context.Context, typ string, in coord.TaskInput, ref coord.TaskRef) (map[string]any, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := m.key(typ, in, ref)
	m.calls = append(m.calls, DemoCall{typ, key})
	if m.failNext != "" {
		mode := m.failNext
		m.failNext = ""
		switch mode {
		case "lost":
			m.done[key] = true
			return nil, &coord.AdapterError{Code: "net.timeout"}
		case "definite":
			return nil, &coord.AdapterError{Code: "mp.rejected", Definite: true}
		}
		return nil, &coord.AdapterError{Code: "mp.rejected"}
	}
	m.done[key] = true
	if typ == "mp.createSupply" {
		id := ref.Supply.ID
		return map[string]any{"externalId": strings.ToUpper(m.id) + "-" + id[len(id)-6:]}, nil
	}
	return map[string]any{}, nil
}

func (m *DemoMP) Reconcile(_ context.Context, typ string, in coord.TaskInput, ref coord.TaskRef) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.done[m.key(typ, in, ref)] {
		return "completed", nil
	}
	return "failed", nil
}

// DemoKizChecker — проверка по списку DemoKizList; нет в списке — «в обороте».
type DemoKizChecker struct {
	mu     sync.Mutex
	online bool
	byCIS  map[string]string
}

func NewDemoKizChecker() *DemoKizChecker {
	c := &DemoKizChecker{online: true, byCIS: map[string]string{}}
	for _, k := range DemoKizList() {
		c.byCIS[CIS(k.Code)] = k.Status
	}
	return c
}

func (c *DemoKizChecker) SetOnline(v bool) {
	c.mu.Lock()
	c.online = v
	c.mu.Unlock()
}

func (c *DemoKizChecker) Check(_ context.Context, cis, _ string) (coord.KizCheck, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.online {
		return coord.KizCheck{}, &coord.AdapterError{Code: "gismt.unavailable"}
	}
	if s, ok := c.byCIS[cis]; ok {
		return coord.KizCheck{Status: s}, nil
	}
	return coord.KizCheck{Status: "ok"}, nil
}

// DemoProviders — демо-площадки на каждую организацию (создаются при первом обращении).
type DemoProviders struct {
	Now     func() int64
	mu      sync.Mutex
	perOrg  map[string]map[string]*DemoMP
	Checker *DemoKizChecker
	Docs    *DemoDocs
}

func NewDemoProviders(now func() int64) *DemoProviders {
	if now == nil {
		now = func() int64 { return time.Now().UnixMilli() }
	}
	return &DemoProviders{Now: now, perOrg: map[string]map[string]*DemoMP{}, Checker: NewDemoKizChecker(), Docs: NewDemoDocs()}
}

func (d *DemoProviders) MP(org, id string) *DemoMP {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.perOrg[org] == nil {
		d.perOrg[org] = map[string]*DemoMP{"wb": NewDemoMP("wb", d.Now()), "ozon": NewDemoMP("ozon", d.Now()), "ym": NewDemoMP("ym", d.Now())}
	}
	return d.perOrg[org][id]
}

func (d *DemoProviders) Marketplaces(_ context.Context, org string) (map[string]coord.Marketplace, error) {
	return map[string]coord.Marketplace{"wb": d.MP(org, "wb"), "ozon": d.MP(org, "ozon"), "ym": d.MP(org, "ym")}, nil
}

func (d *DemoProviders) KizChecker(context.Context, string) (coord.KizChecker, error) {
	return d.Checker, nil
}

func (d *DemoProviders) DocumentSender(context.Context, string) (coord.DocumentSender, error) {
	return d.Docs, nil
}

// DemoDocs — «ГИС МТ» для документов: помнит отправленное, статус отдаёт по списку.
type DemoDocs struct {
	mu       sync.Mutex
	Sent     []string
	status   map[string]string
	FailNext string // "lost" — дошло, ответ потерян; "definite" — отказ
}

func NewDemoDocs() *DemoDocs { return &DemoDocs{status: map[string]string{}} }

func (d *DemoDocs) Send(_ context.Context, id, typ, content, signature string) (string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	mode := d.FailNext
	d.FailNext = ""
	if mode == "definite" {
		return "", &coord.AdapterError{Code: "http.400", Definite: true}
	}
	d.Sent = append(d.Sent, id)
	d.status["GIS-"+id] = "accepted"
	if mode == "lost" {
		return "", &coord.AdapterError{Code: "net.unreachable"}
	}
	return "GIS-" + id, nil
}

func (d *DemoDocs) Status(_ context.Context, gisID string) (string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if s, ok := d.status[gisID]; ok {
		return s, nil
	}
	return "notFound", nil
}
