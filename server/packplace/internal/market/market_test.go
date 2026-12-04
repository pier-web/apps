package market

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"packplace/internal/coord"
)

func asAdapterErr(t *testing.T, err error) *coord.AdapterError {
	t.Helper()
	ae, ok := err.(*coord.AdapterError)
	if !ok {
		t.Fatalf("ждали *AdapterError, а %T %v", err, err)
	}
	return ae
}

func TestWildberriesAdapter(t *testing.T) {
	var mu sync.Mutex
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		seen = append(seen, r.Method+" "+r.URL.Path+" "+r.Header.Get("Authorization")+" "+string(body))
		mu.Unlock()
		switch {
		case r.URL.Path == "/api/v3/orders/new":
			io.WriteString(w, `{"orders":[{"id":4419237301,"createdAt":"2026-12-03T05:00:00Z","warehouseId":77,"skus":["4607000000011"],"article":"TSHIRT-M","nmId":5,"requiredMeta":["sgtin"]}]}`)
		case r.URL.Path == "/api/v3/orders/stickers":
			zpl := base64.StdEncoding.EncodeToString([]byte("^XA^FO10,10^FDHELLO^FS^XZ"))
			io.WriteString(w, `{"stickers":[{"orderId":4419237301,"file":"`+zpl+`","barcode":"*19237301"}]}`)
		case r.URL.Path == "/api/v3/orders/status":
			io.WriteString(w, `{"orders":[{"id":4419237301,"supplierStatus":"cancel","wbStatus":"waiting"},{"id":2,"supplierStatus":"new","wbStatus":"canceled_by_client"},{"id":3,"supplierStatus":"new","wbStatus":"waiting"}]}`)
		case strings.HasPrefix(r.URL.Path, "/api/v3/orders/400"):
			w.WriteHeader(400)
		case strings.HasPrefix(r.URL.Path, "/api/v3/orders/500"):
			w.WriteHeader(500)
		case strings.HasPrefix(r.URL.Path, "/api/v3/orders/429"):
			w.Header().Set("X-Ratelimit-Retry", "7")
			w.WriteHeader(429)
		case strings.HasSuffix(r.URL.Path, "/meta/sgtin"):
			w.WriteHeader(204)
		case strings.HasSuffix(r.URL.Path, "/meta"):
			io.WriteString(w, `{"meta":{"sgtin":{"value":["CIS1"]}}}`)
		case r.URL.Path == "/api/v3/supplies":
			io.WriteString(w, `{"id":"WB-GEN-1"}`)
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	lim := NewLimiter(0)
	wb := NewWB("secret-wb-token", &Client{Limiter: lim})
	wb.Base = srv.URL
	ctx := context.Background()

	orders, err := wb.FetchNewOrders(ctx)
	if err != nil || len(orders) != 1 {
		t.Fatal(err, orders)
	}
	o := orders[0]
	if o.ExternalID != "4419237301" || o.Warehouse != "77" || o.Items[0].Barcode != "4607000000011" || o.Products[0]["marked"] != true || o.Products[0]["gtin"] != "04607000000011" {
		t.Fatalf("%+v", o)
	}
	st, err := wb.FetchStickers(ctx, []*coord.Order{{ExternalID: "4419237301"}})
	if err != nil || len(st) != 1 || st[0].Format != "zpl" || st[0].Data != "^XA^FO10,10^FDHELLO^FS^XZ" || st[0].Code != "*19237301" {
		t.Fatalf("%+v %v", st, err)
	}
	sts, err := wb.OrderStatuses(ctx, []*coord.Order{{ExternalID: "1"}})
	if err != nil || !sts[0].Cancelled || !sts[1].Cancelled || sts[2].Cancelled {
		t.Fatalf("%+v %v", sts, err)
	}
	ref := coord.TaskRef{Order: &coord.OrderView{ExternalID: "4419237301"}}
	if _, err := wb.Perform(ctx, "mp.attachKiz", coord.TaskInput{CIS: []string{"CIS1"}}, ref); err != nil {
		t.Fatal(err)
	}
	if res, err := wb.Reconcile(ctx, "mp.attachKiz", coord.TaskInput{CIS: []string{"CIS1"}}, ref); err != nil || res != "completed" {
		t.Fatal(res, err)
	}
	if res, _ := wb.Reconcile(ctx, "mp.attachKiz", coord.TaskInput{CIS: []string{"CIS1", "CIS2"}}, ref); res != "failed" {
		t.Fatal("не хватает кода — failed:", res)
	}
	sup, err := wb.Perform(ctx, "mp.createSupply", coord.TaskInput{}, coord.TaskRef{Supply: &coord.Supply{ID: "S1"}})
	if err != nil || sup["externalId"] != "WB-GEN-1" {
		t.Fatal(sup, err)
	}
	// Поставка без внешнего id — definite-ошибка, а не запрос на «/supplies//deliver».
	_, err = wb.Perform(ctx, "mp.closeSupply", coord.TaskInput{}, coord.TaskRef{Supply: &coord.Supply{ID: "S1"}})
	if ae := asAdapterErr(t, err); ae.Code != "supply.notCreated" || !ae.Definite {
		t.Fatal(ae)
	}
	if !strings.Contains(strings.Join(seen, "\n"), "PUT /api/v3/orders/4419237301/meta/sgtin secret-wb-token {\"sgtins\":[\"CIS1\"]}") {
		t.Fatalf("запрос привязки КИЗ: %v", seen)
	}

	// Классификация ошибок для очереди внешних действий.
	for _, c := range []struct {
		path, code string
		definite   bool
	}{{"400", "http.400", true}, {"500", "http.500", false}, {"429", "http.429", false}} {
		_, err := wb.Perform(ctx, "mp.attachKiz", coord.TaskInput{}, coord.TaskRef{Order: &coord.OrderView{ExternalID: c.path}})
		if ae := asAdapterErr(t, err); ae.Code != c.code || ae.Definite != c.definite {
			t.Errorf("%s: %+v", c.path, ae)
		}
	}
	// 429 откладывает все следующие запросы организации на Retry-After.
	if d := time.Until(lim.next); d < 6*time.Second || d > 8*time.Second {
		t.Fatalf("пауза после 429: %v", d)
	}
	if _, err := wb.Perform(ctx, "mp.нет", coord.TaskInput{}, ref); asAdapterErr(t, err).Code != "mp.unsupported" {
		t.Fatal(err)
	}
}

func TestLimiterSpacesRequests(t *testing.T) {
	l := NewLimiter(60 * time.Millisecond)
	start := time.Now()
	for i := 0; i < 4; i++ {
		if err := l.Wait(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if d := time.Since(start); d < 170*time.Millisecond {
		t.Fatalf("4 запроса уложились в %v — лимитер не держит интервал", d)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	l.Backoff(time.Hour)
	if err := l.Wait(ctx); err == nil {
		t.Fatal("ожидание после Backoff должно прерываться контекстом")
	}
}

func TestOzonAdapter(t *testing.T) {
	var shipBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Header.Get("Client-Id") != "42" || r.Header.Get("Api-Key") != "key" {
			w.WriteHeader(403)
			return
		}
		switch r.URL.Path {
		case "/v3/posting/fbs/unfulfilled/list":
			io.WriteString(w, `{"result":{"postings":[{"posting_number":"0123-0001-1","in_process_at":"2026-12-03T05:00:00Z","shipment_date":"2026-12-03T12:00:00Z","delivery_method":{"warehouse_id":9},"products":[{"sku":111,"name":"Носки","offer_id":"SOCK","quantity":2,"is_marking":true}]}]}}`)
		case "/v3/product/info/list":
			io.WriteString(w, `{"items":[{"id":555,"sku":111,"barcodes":["4607000000033"],"is_marking":true}]}`)
		case "/v2/posting/fbs/package-label":
			w.Write([]byte("%PDF-1.4 fake"))
		case "/v4/posting/fbs/ship":
			shipBody = string(body)
			io.WriteString(w, `{}`)
		case "/v3/posting/fbs/get":
			io.WriteString(w, `{"result":{"status":"cancelled"}}`)
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	oz := NewOzon("42", "key", &Client{})
	oz.Base = srv.URL
	ctx := context.Background()
	orders, err := oz.FetchNewOrders(ctx)
	if err != nil || len(orders) != 1 {
		t.Fatal(err, orders)
	}
	o := orders[0]
	if o.ShipBy != "2026-12-03T12:00:00Z" || o.Warehouse != "9" || o.Items[0].Barcode != "4607000000033" || o.Items[0].Qty != 2 || o.Products[0]["productId"] != int64(555) {
		t.Fatalf("%+v", o)
	}
	st, err := oz.FetchStickers(ctx, []*coord.Order{{ExternalID: "0123-0001-1"}})
	if err != nil || st[0].Format != "pdf" || st[0].Code != "012300011" {
		t.Fatalf("%+v %v", st, err)
	}
	if raw, _ := base64.StdEncoding.DecodeString(st[0].Data); string(raw) != "%PDF-1.4 fake" {
		t.Fatal("PDF исказился")
	}
	sts, err := oz.OrderStatuses(ctx, []*coord.Order{{ExternalID: "0123-0001-1"}})
	if err != nil || !sts[0].Cancelled {
		t.Fatal(sts, err)
	}
	view := &coord.OrderView{ExternalID: "0123-0001-1", Items: []coord.ItemView{{Barcode: "4607000000033", Qty: 2, Product: coord.Product{"productId": float64(555)}}}}
	if _, err := oz.Perform(ctx, "mp.assembled", coord.TaskInput{}, coord.TaskRef{Order: view}); err != nil {
		t.Fatal(err)
	}
	var shipped struct {
		Packages []struct {
			Products []struct {
				ProductID int `json:"product_id"`
				Quantity  int `json:"quantity"`
			}
		}
	}
	_ = json.Unmarshal([]byte(shipBody), &shipped)
	if shipped.Packages[0].Products[0].ProductID != 555 || shipped.Packages[0].Products[0].Quantity != 2 {
		t.Fatalf("%s", shipBody)
	}
	view.Items[0].Product = coord.Product{}
	if _, err := oz.Perform(ctx, "mp.assembled", coord.TaskInput{}, coord.TaskRef{Order: view}); asAdapterErr(t, err).Code != "ozon.productIdUnknown" {
		t.Fatal(err)
	}
	if res, err := oz.Perform(ctx, "mp.closeSupply", coord.TaskInput{}, coord.TaskRef{}); err != nil || res["note"] != "ozon.supplyByAct" {
		t.Fatal(res, err)
	}
}

func TestYandexMarketAdapter(t *testing.T) {
	var mu sync.Mutex
	var boxBodies, statusBodies, orderQueries []string
	mappingsFail := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Header.Get("Api-Key") != "ymkey" {
			w.WriteHeader(403)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == "GET" && r.URL.Path == "/v2/campaigns/777":
			io.WriteString(w, `{"campaign":{"id":777,"business":{"id":55}}}`)
		case r.URL.Path == "/v1/businesses/55/orders":
			orderQueries = append(orderQueries, r.URL.RawQuery+" "+string(body))
			var q struct {
				CampaignIDs []int64 `json:"campaignIds"`
				OrderIDs    []int64 `json:"orderIds"`
			}
			_ = json.Unmarshal(body, &q)
			if len(q.CampaignIDs) != 1 || q.CampaignIDs[0] != 777 {
				w.WriteHeader(400)
				return
			}
			if len(q.OrderIDs) == 1 {
				switch q.OrderIDs[0] {
				case 9001:
					io.WriteString(w, `{"orders":[{"orderId":9001,"status":"CANCELLED","substatus":"USER_CHANGED_MIND"}]}`)
				case 9002:
					io.WriteString(w, `{"orders":[{"orderId":9002,"status":"PROCESSING","substatus":"READY_TO_SHIP","items":[{"id":1,"instances":[{"cis":"C1"},{"cis":"C2"}]}]}]}`)
				case 9003:
					io.WriteString(w, `{"orders":[{"orderId":9003,"status":"DELIVERY","substatus":"DELIVERY_SERVICE_RECEIVED"}]}`)
				default:
					io.WriteString(w, `{"orders":[{"orderId":9004,"status":"PROCESSING","substatus":"STARTED"}]}`)
				}
				return
			}
			if strings.Contains(r.URL.RawQuery, "pageToken=P2") {
				io.WriteString(w, `{"orders":[{"orderId":9011,"creationDate":"2026-12-03T06:00:00+03:00","items":[{"id":7,"offerId":"PLAIN","offerName":"Кружка","count":1}]}],"paging":{}}`)
				return
			}
			io.WriteString(w, `{"orders":[{"orderId":9010,"creationDate":"2026-12-03T05:00:00+03:00","delivery":{"warehouseId":"W1","shipment":{"shipmentDate":"2026-12-04"}},"items":[{"id":11,"offerId":"SOCK","offerName":"Носки","count":2,"requiredInstanceTypes":["CIS"]},{"id":12,"offerId":"TEE","offerName":"Футболка","count":1,"requiredInstanceTypes":["CIS_OPTIONAL"]}]}],"paging":{"nextPageToken":"P2"}}`)
		case r.URL.Path == "/v2/businesses/55/offer-mappings":
			if mappingsFail {
				w.WriteHeader(500)
				return
			}
			io.WriteString(w, `{"result":{"offerMappings":[{"offer":{"offerId":"SOCK","barcodes":["4607000000033"],"pictures":["https://img/sock.jpg"]}}]}}`)
		case strings.HasSuffix(r.URL.Path, "/delivery/labels"):
			w.Write([]byte("%PDF-1.4 fake"))
		case strings.HasSuffix(r.URL.Path, "/boxes") && r.Method == "PUT":
			boxBodies = append(boxBodies, r.URL.Path+" "+string(body))
			io.WriteString(w, `{"status":"OK"}`)
		case strings.HasSuffix(r.URL.Path, "/status") && r.Method == "PUT":
			statusBodies = append(statusBodies, r.URL.Path+" "+string(body))
			io.WriteString(w, `{"status":"OK"}`)
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	ym := NewYM("777", "ymkey", &Client{})
	ym.Base = srv.URL
	ctx := context.Background()

	orders, err := ym.FetchNewOrders(ctx)
	if err != nil || len(orders) != 2 {
		t.Fatal(err, orders)
	}
	o := orders[0]
	if o.ExternalID != "9010" || o.Warehouse != "W1" || o.ShipBy != "2026-12-04" || o.Items[0].Barcode != "4607000000033" || o.Items[0].Qty != 2 {
		t.Fatalf("%+v", o)
	}
	if o.Products[0]["marked"] != true || o.Products[0]["gtin"] != "04607000000033" || o.Products[0]["itemId"] != int64(11) || o.Products[0]["photo"] != "https://img/sock.jpg" {
		t.Fatalf("%+v", o.Products[0])
	}
	// CIS_OPTIONAL — не «нужен код»; без карточки штрихкод — offerId.
	if o.Products[1]["marked"] != false || o.Items[1].Barcode != "TEE" || orders[1].ExternalID != "9011" {
		t.Fatalf("%+v %+v", o.Products[1], orders[1])
	}
	if !strings.Contains(orderQueries[0], `"statuses":["PROCESSING"]`) || !strings.Contains(orderQueries[0], `"substatuses":["STARTED"]`) || !strings.Contains(orderQueries[0], `"fake":false`) {
		t.Fatalf("фильтр новых заказов: %v", orderQueries)
	}

	// Сбой справочника товаров не роняет опрос заказов.
	mappingsFail = true
	if orders, err = ym.FetchNewOrders(ctx); err != nil || len(orders) != 2 || orders[0].Items[0].Barcode != "SOCK" {
		t.Fatal(err, orders)
	}

	st, err := ym.FetchStickers(ctx, []*coord.Order{{ExternalID: "9010"}})
	if err != nil || st[0].Format != "pdf" || st[0].Code != "9010" {
		t.Fatalf("%+v %v", st, err)
	}
	if raw, _ := base64.StdEncoding.DecodeString(st[0].Data); string(raw) != "%PDF-1.4 fake" {
		t.Fatal("PDF исказился")
	}
	sts, err := ym.OrderStatuses(ctx, []*coord.Order{{ExternalID: "9001"}})
	if err != nil || len(sts) != 1 || !sts[0].Cancelled {
		t.Fatal(sts, err)
	}
	if sts, _ = ym.OrderStatuses(ctx, []*coord.Order{{ExternalID: "9004"}}); sts[0].Cancelled {
		t.Fatal("не отменён")
	}

	// Коды маркировки: count штук на маркированную позицию, по порядку.
	view := &coord.OrderView{ExternalID: "9010", Items: []coord.ItemView{
		{Barcode: "4607000000033", Qty: 2, Product: coord.Product{"itemId": float64(11), "marked": true}},
		{Barcode: "TEE", Qty: 1, Product: coord.Product{"itemId": float64(12), "marked": false}},
	}}
	ref := coord.TaskRef{Order: view}
	if _, err := ym.Perform(ctx, "mp.attachKiz", coord.TaskInput{CIS: []string{"C1", "C2"}}, ref); err != nil {
		t.Fatal(err)
	}
	want := `/v2/campaigns/777/orders/9010/boxes {"boxes":[{"items":[{"fullCount":2,"id":11,"instances":[{"cis":"C1"},{"cis":"C2"}]},{"fullCount":1,"id":12}]}]}`
	if len(boxBodies) != 1 || boxBodies[0] != want {
		t.Fatalf("%v", boxBodies)
	}
	// Есть маркировка — раскладку не перезаписываем, только статус.
	if _, err := ym.Perform(ctx, "mp.assembled", coord.TaskInput{}, ref); err != nil {
		t.Fatal(err)
	}
	wantStatus := `/v2/campaigns/777/orders/9010/status {"order":{"status":"PROCESSING","substatus":"READY_TO_SHIP"}}`
	if len(boxBodies) != 1 || len(statusBodies) != 1 || statusBodies[0] != wantStatus {
		t.Fatalf("%v %v", boxBodies, statusBodies)
	}
	// Без маркировки раскладка без instances идёт перед статусом.
	plain := &coord.OrderView{ExternalID: "9011", Items: []coord.ItemView{{Barcode: "PLAIN", Qty: 1, Product: coord.Product{"itemId": float64(7)}}}}
	if _, err := ym.Perform(ctx, "mp.assembled", coord.TaskInput{}, coord.TaskRef{Order: plain}); err != nil {
		t.Fatal(err)
	}
	if len(boxBodies) != 2 || boxBodies[1] != `/v2/campaigns/777/orders/9011/boxes {"boxes":[{"items":[{"fullCount":1,"id":7}]}]}` || len(statusBodies) != 2 {
		t.Fatalf("%v %v", boxBodies, statusBodies)
	}
	plain.Items[0].Product = coord.Product{}
	if _, err := ym.Perform(ctx, "mp.attachKiz", coord.TaskInput{}, coord.TaskRef{Order: plain}); asAdapterErr(t, err).Code != "ym.itemIdUnknown" {
		t.Fatal(err)
	}
	if res, err := ym.Perform(ctx, "mp.closeSupply", coord.TaskInput{}, coord.TaskRef{}); err != nil || res["note"] != "ym.supplyByAct" {
		t.Fatal(res, err)
	}
	if _, err := ym.Perform(ctx, "mp.нет", coord.TaskInput{}, ref); asAdapterErr(t, err).Code != "mp.unsupported" {
		t.Fatal(err)
	}

	// Сверка.
	rec := func(typ, id string, cis ...string) string {
		res, err := ym.Reconcile(ctx, typ, coord.TaskInput{CIS: cis}, coord.TaskRef{Order: &coord.OrderView{ExternalID: id}})
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	if rec("mp.attachKiz", "9002", "C1", "C2") != "completed" || rec("mp.attachKiz", "9002", "C1", "C3") != "failed" || rec("mp.attachKiz", "9004", "C1") != "failed" {
		t.Fatal("сверка attachKiz")
	}
	if rec("mp.assembled", "9002") != "completed" || rec("mp.assembled", "9003") != "completed" || rec("mp.assembled", "9004") != "failed" {
		t.Fatal("сверка assembled")
	}
}

func TestGismtCheckerAndDocuments(t *testing.T) {
	statuses := map[string]string{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok" && !strings.Contains(r.URL.Path, "auth/") {
			w.WriteHeader(401)
			return
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/cises/info"):
			var in []string
			json.NewDecoder(r.Body).Decode(&in)
			io.WriteString(w, `[{"cisInfo":{"status":"`+statuses[in[0]]+`","ownerInn":"`+map[string]string{"FOREIGN": "9999"}[in[0]]+`","gtin":"04607"}}]`)
		case strings.Contains(r.URL.Path, "/lk/documents/create"):
			io.WriteString(w, `"GIS-DOC-1"`)
		case strings.Contains(r.URL.Path, "/doc/GIS-DOC-1/info"):
			io.WriteString(w, `[{"status":"CHECKED_OK"}]`)
		case strings.Contains(r.URL.Path, "/doc/"):
			w.WriteHeader(404)
		case strings.HasSuffix(r.URL.Path, "/auth/key"):
			io.WriteString(w, `{"uuid":"U-1","data":"RANDOM"}`)
		case strings.HasSuffix(r.URL.Path, "/auth/simpleSignIn"):
			io.WriteString(w, `{"token":"tok"}`)
		}
	}))
	defer srv.Close()
	statuses["OK"], statuses["BAD"], statuses["FOREIGN"] = "INTRODUCED", "WITHDRAWN", "INTRODUCED"
	token := "tok"
	k := &KizChecker{Base: srv.URL, C: &Client{}, Token: func() string { return token }, INN: "7700"}
	ctx := context.Background()
	for cis, want := range map[string]string{"OK": "ok", "BAD": "notInCirculation", "FOREIGN": "foreignOwner", "NONE": "notInCirculation"} {
		res, err := k.Check(ctx, cis, "")
		if err != nil || res.Status != want {
			t.Errorf("%s: %+v %v", cis, res, err)
		}
	}
	token = ""
	if _, err := k.Check(ctx, "OK", ""); asAdapterErr(t, err).Code != "gismt.noToken" {
		t.Fatal("без токена — недоступность, а не «код плохой»", err)
	}
	g := &Gismt{Base: srv.URL, C: &Client{}}
	key, err := g.AuthKey(ctx)
	if err != nil || key.UUID != "U-1" || key.Data != "RANDOM" {
		t.Fatal(key, err)
	}
	if tok, err := g.SignIn(ctx, "U-1", "SIG"); err != nil || tok != "tok" {
		t.Fatal(tok, err)
	}
	token = "tok"
	d := &DocSender{Base: srv.URL, C: &Client{}, Token: func() string { return token }, PG: "lp"}
	id, err := d.Send(ctx, "d1", "LP_RETURN", "{}", "sig")
	if err != nil || id != "GIS-DOC-1" {
		t.Fatal(id, err)
	}
	if st, err := d.Status(ctx, "GIS-DOC-1"); err != nil || st != "accepted" {
		t.Fatal(st, err)
	}
	if st, err := d.Status(ctx, "GIS-NONE"); err != nil || st != "notFound" {
		t.Fatal(st, err)
	}
}

func TestDemoMarketplaceBasics(t *testing.T) {
	c := NewDemoKizChecker()
	var bad string
	for _, k := range DemoKizList() {
		if k.Status == "foreignOwner" {
			bad = k.Code
		}
	}
	if r, _ := c.Check(context.Background(), CIS(bad), ""); r.Status != "foreignOwner" {
		t.Fatal(r)
	}
	c.SetOnline(false)
	if _, err := c.Check(context.Background(), "x", ""); err == nil {
		t.Fatal("офлайн-проверка должна падать")
	}
	if len(DemoProducts) != 6 || P(1).GTIN != "0"+P(1).Barcode {
		t.Fatal("демо-товары")
	}
}
