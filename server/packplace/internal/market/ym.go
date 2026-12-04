package market

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"time"

	"packplace/internal/coord"
)

// Яндекс Маркет FBS (Partner API). ВНИМАНИЕ: черновик по публичной документации
// (yandex-market/yandex-market-partner-api), на живом кабинете продавца не
// проверен (ТЗ 6, 9.3). Поведение совпадает с JS-версией
// src/packplace/yandexmarket.js. Открытые места:
//   - заказы — только POST /v1/businesses/{businessId}/orders: прежние
//     GET /v2/campaigns/{id}/orders[/{orderId}] у Яндекса устарели (деградация
//     с 2027-01-18, отключение 2027-04-12), поэтому их здесь нет вовсе;
//     businessId — из GET /v2/campaigns/{id};
//   - штрихкода и фото в заказе нет: берём из offer-mappings кабинета; сбой
//     справочника не должен ронять опрос заказов, тогда штрихкодом служит offerId;
//   - код маркировки уходит как есть (без криптохвоста) — что требует Маркет на
//     FBS, проверить; уходят они через раскладку по коробкам (PUT .../boxes),
//     метод /identifiers — только для DBS;
//   - какое значение закодировано в штрихкоде этикетки — проверить на образце:
//     пока считаем, что это номер заказа;
//   - поставки у Яндекса — акты и отгрузки, как у Ozon; закрытие здесь не
//     делается, только сборка (READY_TO_SHIP) и коды маркировки.

const YMBase = "https://api.partner.market.yandex.ru"

// YMInterval — защита от всплесков; у Яндекса лимиты свои на каждый метод.
const YMInterval = 250 * time.Millisecond

type YM struct {
	CampaignID, APIKey string
	Base               string
	C                  *Client
	mu                 sync.Mutex
	businessID         int64
}

func NewYM(campaignID, apiKey string, c *Client) *YM {
	return &YM{CampaignID: campaignID, APIKey: apiKey, Base: YMBase, C: c}
}

func (y *YM) ID() string { return "ym" }

func (y *YM) hdr() map[string]string { return map[string]string{"Api-Key": y.APIKey} }

func (y *YM) camp(path string) string {
	return y.Base + "/v2/campaigns/" + url.PathEscape(y.CampaignID) + path
}

func (y *YM) call(ctx context.Context, method, u string, body, out any) error {
	return y.C.JSON(ctx, Request{Method: method, URL: u, Body: body, Headers: y.hdr()}, out)
}

type ymOrder struct {
	OrderID      int64  `json:"orderId"`
	Status       string `json:"status"`
	Substatus    string `json:"substatus"`
	CreationDate string `json:"creationDate"`
	Items        []struct {
		ID                   int64    `json:"id"`
		OfferID              string   `json:"offerId"`
		OfferName            string   `json:"offerName"`
		Count                int      `json:"count"`
		RequiredInstanceType []string `json:"requiredInstanceTypes"`
		Instances            []struct {
			CIS string `json:"cis"`
		} `json:"instances"`
	} `json:"items"`
	Delivery struct {
		WarehouseID string `json:"warehouseId"`
		Shipment    struct {
			ShipmentDate string `json:"shipmentDate"`
		} `json:"shipment"`
	} `json:"delivery"`
}

type ymOffer struct {
	barcode, photo string
}

// business — идентификатор бизнеса кабинета; нужен для справочника товаров.
func (y *YM) business(ctx context.Context) (int64, error) {
	y.mu.Lock()
	id := y.businessID
	y.mu.Unlock()
	if id != 0 {
		return id, nil
	}
	var r struct {
		Campaign struct {
			Business struct {
				ID int64 `json:"id"`
			} `json:"business"`
		} `json:"campaign"`
	}
	if err := y.call(ctx, http.MethodGet, y.camp(""), nil, &r); err != nil {
		return 0, err
	}
	y.mu.Lock()
	y.businessID = r.Campaign.Business.ID
	y.mu.Unlock()
	return r.Campaign.Business.ID, nil
}

// offers — штрихкоды и фото по offerId. Ошибка справочника не фатальна: вызывающий
// вернётся к offerId как штрихкоду, а заказы всё равно попадут в очередь.
func (y *YM) offers(ctx context.Context, ids []string) map[string]ymOffer {
	out := map[string]ymOffer{}
	if len(ids) == 0 {
		return out
	}
	biz, err := y.business(ctx)
	if err != nil || biz == 0 {
		return out
	}
	for len(ids) > 0 {
		n := min(len(ids), 200) // предел метода
		var r struct {
			Result struct {
				OfferMappings []struct {
					Offer struct {
						OfferID  string   `json:"offerId"`
						Barcodes []string `json:"barcodes"`
						Pictures []string `json:"pictures"`
					} `json:"offer"`
				} `json:"offerMappings"`
			} `json:"result"`
		}
		u := y.Base + "/v2/businesses/" + strconv.FormatInt(biz, 10) + "/offer-mappings?limit=200"
		if err := y.call(ctx, http.MethodPost, u, map[string]any{"offerIds": ids[:n]}, &r); err != nil {
			return out
		}
		for _, m := range r.Result.OfferMappings {
			o := ymOffer{}
			if len(m.Offer.Barcodes) > 0 {
				o.barcode = m.Offer.Barcodes[0]
			}
			if len(m.Offer.Pictures) > 0 {
				o.photo = m.Offer.Pictures[0]
			}
			out[m.Offer.OfferID] = o
		}
		ids = ids[n:]
	}
	return out
}

// businessOrders — заказы кабинета по фильтру; страницы по pageToken, по 50.
func (y *YM) businessOrders(ctx context.Context, filter map[string]any, max int) ([]ymOrder, error) {
	biz, err := y.business(ctx)
	if err != nil {
		return nil, err
	}
	cid, err := strconv.ParseInt(y.CampaignID, 10, 64)
	if err != nil {
		return nil, &coord.AdapterError{Code: "ym.campaignInvalid", Definite: true}
	}
	var list []ymOrder
	token := ""
	for len(list) < max {
		q := url.Values{"limit": {"50"}}
		if token != "" {
			q.Set("pageToken", token)
		}
		body := map[string]any{"campaignIds": []int64{cid}, "fake": false}
		for k, v := range filter {
			body[k] = v
		}
		var r struct {
			Orders []ymOrder `json:"orders"`
			Paging struct {
				NextPageToken string `json:"nextPageToken"`
			} `json:"paging"`
		}
		if err := y.call(ctx, http.MethodPost, y.Base+"/v1/businesses/"+strconv.FormatInt(biz, 10)+"/orders?"+q.Encode(), body, &r); err != nil {
			return nil, err
		}
		list = append(list, r.Orders...)
		token = r.Paging.NextPageToken
		if token == "" {
			break
		}
	}
	return list, nil
}

func (y *YM) FetchNewOrders(ctx context.Context) ([]coord.ExtOrder, error) {
	orders, err := y.businessOrders(ctx, map[string]any{"statuses": []string{"PROCESSING"}, "substatuses": []string{"STARTED"}}, 1000)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	var ids []string
	for _, o := range orders {
		for _, x := range o.Items {
			if x.OfferID != "" && !seen[x.OfferID] {
				seen[x.OfferID] = true
				ids = append(ids, x.OfferID)
			}
		}
	}
	info := y.offers(ctx, ids)
	var out []coord.ExtOrder
	for _, o := range orders {
		e := coord.ExtOrder{ExternalID: strconv.FormatInt(o.OrderID, 10), CreatedAt: o.CreationDate, ShipBy: o.Delivery.Shipment.ShipmentDate, Warehouse: o.Delivery.WarehouseID}
		for _, x := range o.Items {
			of := info[x.OfferID]
			barcode := of.barcode
			if barcode == "" {
				barcode = x.OfferID
			}
			gtin := barcode
			if isDigits(barcode) {
				for len(gtin) < 14 {
					gtin = "0" + gtin
				}
			}
			marked := false
			for _, t := range x.RequiredInstanceType {
				if t == "CIS" {
					marked = true
				}
			}
			prod := coord.Product{"barcode": barcode, "gtin": gtin, "name": x.OfferName, "sku": x.OfferID, "marked": marked, "itemId": x.ID}
			if of.photo != "" {
				prod["photo"] = of.photo
			}
			e.Products = append(e.Products, prod)
			e.Items = append(e.Items, coord.OrderItem{Barcode: barcode, Qty: x.Count})
		}
		out = append(out, e)
	}
	return out, nil
}

func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

func (y *YM) FetchStickers(ctx context.Context, orders []*coord.Order) ([]coord.Sticker, error) {
	var out []coord.Sticker
	for _, ord := range orders {
		pdf, err := y.C.Do(ctx, Request{Method: http.MethodGet, URL: y.camp("/orders/" + url.PathEscape(ord.ExternalID) + "/delivery/labels"),
			Headers: map[string]string{"Api-Key": y.APIKey, "Accept": "application/pdf"}})
		if err != nil {
			return nil, err
		}
		out = append(out, coord.Sticker{ExternalID: ord.ExternalID, Format: "pdf", Data: base64.StdEncoding.EncodeToString(pdf), Code: ord.ExternalID, Version: 1})
	}
	return out, nil
}

// getOrders ищет заказы по номерам пачками по 50; не найденных в ответе нет.
func (y *YM) getOrders(ctx context.Context, ids []string) (map[string]ymOrder, error) {
	found := map[string]ymOrder{}
	for len(ids) > 0 {
		n := min(len(ids), 50)
		var nums []int64
		for _, id := range ids[:n] {
			v, err := strconv.ParseInt(id, 10, 64)
			if err != nil {
				return nil, &coord.AdapterError{Code: "ym.orderIdInvalid", Definite: true}
			}
			nums = append(nums, v)
		}
		list, err := y.businessOrders(ctx, map[string]any{"orderIds": nums}, n)
		if err != nil {
			return nil, err
		}
		for _, o := range list {
			found[strconv.FormatInt(o.OrderID, 10)] = o
		}
		ids = ids[n:]
	}
	return found, nil
}

func (y *YM) OrderStatuses(ctx context.Context, orders []*coord.Order) ([]coord.ExtStatus, error) {
	var ids []string
	for _, o := range orders {
		ids = append(ids, o.ExternalID)
	}
	found, err := y.getOrders(ctx, ids)
	if err != nil {
		return nil, err
	}
	var out []coord.ExtStatus
	for _, ord := range orders {
		if r, ok := found[ord.ExternalID]; ok {
			out = append(out, coord.ExtStatus{ExternalID: ord.ExternalID, Cancelled: r.Status == "CANCELLED"})
		}
	}
	return out, nil
}

func ymItemID(p coord.Product) (int64, bool) {
	switch v := p["itemId"].(type) {
	case int64:
		return v, true
	case float64: // после JSON-круга через очередь заданий
		return int64(v), true
	}
	return 0, false
}

// boxes кладёт все позиции в одну коробку; коды маркировки раздаются позициям
// по порядку, count штук на позицию, где они нужны.
func ymBoxes(view *coord.OrderView, cis []string) (map[string]any, error) {
	marks := append([]string(nil), cis...)
	var items []map[string]any
	for _, it := range view.Items {
		id, ok := ymItemID(it.Product)
		if !ok {
			return nil, &coord.AdapterError{Code: "ym.itemIdUnknown", Definite: true}
		}
		row := map[string]any{"id": id, "fullCount": it.Qty}
		if marked, _ := it.Product["marked"].(bool); marked {
			inst := []map[string]any{}
			n := min(it.Qty, len(marks))
			for _, c := range marks[:n] {
				inst = append(inst, map[string]any{"cis": c})
			}
			marks = marks[n:]
			row["instances"] = inst
		}
		items = append(items, row)
	}
	return map[string]any{"boxes": []map[string]any{{"items": items}}}, nil
}

func (y *YM) Perform(ctx context.Context, typ string, in coord.TaskInput, ref coord.TaskRef) (map[string]any, error) {
	switch typ {
	case "mp.attachKiz":
		body, err := ymBoxes(ref.Order, in.CIS)
		if err != nil {
			return nil, err
		}
		return nil, y.call(ctx, http.MethodPut, y.camp("/orders/"+url.PathEscape(ref.Order.ExternalID)+"/boxes"), body, nil)
	case "mp.assembled":
		path := "/orders/" + url.PathEscape(ref.Order.ExternalID)
		needsCIS := false
		for _, it := range ref.Order.Items {
			if m, _ := it.Product["marked"].(bool); m {
				needsCIS = true
			}
		}
		if !needsCIS {
			// Без раскладки по коробкам READY_TO_SHIP не принимается; коды тут не нужны.
			body, err := ymBoxes(ref.Order, nil)
			if err != nil {
				return nil, err
			}
			if err := y.call(ctx, http.MethodPut, y.camp(path+"/boxes"), body, nil); err != nil {
				return nil, err
			}
		}
		return nil, y.call(ctx, http.MethodPut, y.camp(path+"/status"),
			map[string]any{"order": map[string]any{"status": "PROCESSING", "substatus": "READY_TO_SHIP"}}, nil)
	case "mp.createSupply", "mp.addToSupply", "mp.closeSupply":
		return map[string]any{"note": "ym.supplyByAct"}, nil
	}
	return nil, &coord.AdapterError{Code: "mp.unsupported", Definite: true}
}

func (y *YM) Reconcile(ctx context.Context, typ string, in coord.TaskInput, ref coord.TaskRef) (string, error) {
	if typ != "mp.attachKiz" && typ != "mp.assembled" {
		return "completed", nil
	}
	found, err := y.getOrders(ctx, []string{ref.Order.ExternalID})
	if err != nil {
		return "", err
	}
	o := found[ref.Order.ExternalID]
	if typ == "mp.attachKiz" {
		have := map[string]bool{}
		for _, it := range o.Items {
			for _, i := range it.Instances {
				have[i.CIS] = true
			}
		}
		for _, c := range in.CIS {
			if !have[c] {
				return "failed", nil
			}
		}
		return "completed", nil
	}
	switch o.Status {
	case "SHIPPED", "DELIVERY", "PICKUP", "DELIVERED":
		return "completed", nil
	}
	if o.Substatus == "READY_TO_SHIP" {
		return "completed", nil
	}
	return "failed", nil
}
