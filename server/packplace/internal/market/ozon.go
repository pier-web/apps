package market

import (
	"context"
	"encoding/base64"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"packplace/internal/coord"
)

// Ozon FBS (Seller API). ВНИМАНИЕ: черновик по публичной документации Ozon,
// на живом кабинете не проверен (ТЗ 6, 9.3). Открытые места:
//   - этикетка Ozon — только PDF (format "pdf"); растеризует рабочее место;
//   - какое значение закодировано в штрихкоде этикетки — проверить на образце:
//     пока считаем, что номер отправления без дефисов;
//   - поставки у Ozon — акты и отгрузки, а не «поставки» WB; закрытие здесь не
//     делается, только сборка (ship) и коды маркировки.

const OzonBase = "https://api-seller.ozon.ru"

// OzonInterval — документированные лимиты Ozon заметно выше; интервал защищает от всплесков.
const OzonInterval = 200 * time.Millisecond

type Ozon struct {
	ClientID, APIKey string
	Base             string
	C                *Client
	mu               sync.Mutex
	productIDs       map[int64]int64
}

func NewOzon(clientID, apiKey string, c *Client) *Ozon {
	return &Ozon{ClientID: clientID, APIKey: apiKey, Base: OzonBase, C: c, productIDs: map[int64]int64{}}
}

func (o *Ozon) ID() string { return "ozon" }

func (o *Ozon) hdr() map[string]string {
	return map[string]string{"Client-Id": o.ClientID, "Api-Key": o.APIKey}
}

func (o *Ozon) post(ctx context.Context, path string, body, out any) error {
	return o.C.JSON(ctx, Request{Method: http.MethodPost, URL: o.Base + path, Body: body, Headers: o.hdr()}, out)
}

func (o *Ozon) FetchNewOrders(ctx context.Context) ([]coord.ExtOrder, error) {
	now := time.Now()
	var r struct {
		Result struct {
			Postings []struct {
				PostingNumber  string `json:"posting_number"`
				InProcessAt    string `json:"in_process_at"`
				ShipmentDate   string `json:"shipment_date"`
				DeliveryMethod struct {
					WarehouseID *int64 `json:"warehouse_id"`
				} `json:"delivery_method"`
				Products []struct {
					SKU       int64  `json:"sku"`
					Name      string `json:"name"`
					OfferID   string `json:"offer_id"`
					Quantity  int    `json:"quantity"`
					IsMarking bool   `json:"is_marking"`
				} `json:"products"`
			} `json:"postings"`
		} `json:"result"`
	}
	if err := o.post(ctx, "/v3/posting/fbs/unfulfilled/list", map[string]any{
		"dir": "ASC", "limit": 100, "offset": 0, "with": map[string]any{"barcodes": true},
		"filter": map[string]any{"cutoff_from": now.Add(-14 * 24 * time.Hour).UTC().Format(time.RFC3339), "cutoff_to": now.Add(14 * 24 * time.Hour).UTC().Format(time.RFC3339), "status": "awaiting_packaging"},
	}, &r); err != nil {
		return nil, err
	}
	seen := map[int64]bool{}
	var skus []int64
	for _, p := range r.Result.Postings {
		for _, x := range p.Products {
			if !seen[x.SKU] {
				seen[x.SKU] = true
				skus = append(skus, x.SKU)
			}
		}
	}
	type info struct {
		ID        int64    `json:"id"`
		SKU       int64    `json:"sku"`
		FbsSKU    int64    `json:"fbs_sku"`
		Barcodes  []string `json:"barcodes"`
		IsMarking bool     `json:"is_marking"`
	}
	bySKU := map[int64]info{}
	if len(skus) > 0 {
		var ir struct {
			Items []info `json:"items"`
		}
		if err := o.post(ctx, "/v3/product/info/list", map[string]any{"sku": skus}, &ir); err != nil {
			return nil, err
		}
		for _, it := range ir.Items {
			k := it.SKU
			if k == 0 {
				k = it.FbsSKU
			}
			bySKU[k] = it
		}
	}
	var out []coord.ExtOrder
	for _, p := range r.Result.Postings {
		e := coord.ExtOrder{ExternalID: p.PostingNumber, CreatedAt: p.InProcessAt, ShipBy: p.ShipmentDate}
		if p.DeliveryMethod.WarehouseID != nil {
			e.Warehouse = strconv.FormatInt(*p.DeliveryMethod.WarehouseID, 10)
		}
		for _, x := range p.Products {
			it := bySKU[x.SKU]
			if it.ID != 0 {
				o.mu.Lock()
				o.productIDs[x.SKU] = it.ID
				o.mu.Unlock()
			}
			barcode := strconv.FormatInt(x.SKU, 10)
			if len(it.Barcodes) > 0 {
				barcode = it.Barcodes[0]
			}
			pad := barcode
			for len(pad) < 14 {
				pad = "0" + pad
			}
			prod := coord.Product{"barcode": barcode, "gtin": pad, "name": x.Name, "sku": x.OfferID, "marked": x.IsMarking || it.IsMarking, "ozonSku": x.SKU}
			if it.ID != 0 {
				prod["productId"] = it.ID
			}
			e.Products = append(e.Products, prod)
			e.Items = append(e.Items, coord.OrderItem{Barcode: barcode, Qty: x.Quantity})
		}
		out = append(out, e)
	}
	return out, nil
}

func (o *Ozon) FetchStickers(ctx context.Context, orders []*coord.Order) ([]coord.Sticker, error) {
	var out []coord.Sticker
	for _, ord := range orders {
		pdf, err := o.C.Do(ctx, Request{Method: http.MethodPost, URL: o.Base + "/v2/posting/fbs/package-label",
			Body: map[string]any{"posting_number": []string{ord.ExternalID}}, Headers: map[string]string{"Client-Id": o.ClientID, "Api-Key": o.APIKey, "Accept": "application/pdf"}})
		if err != nil {
			return nil, err
		}
		out = append(out, coord.Sticker{ExternalID: ord.ExternalID, Format: "pdf", Data: base64.StdEncoding.EncodeToString(pdf), Code: strings.ReplaceAll(ord.ExternalID, "-", ""), Version: 1})
	}
	return out, nil
}

func (o *Ozon) OrderStatuses(ctx context.Context, orders []*coord.Order) ([]coord.ExtStatus, error) {
	var out []coord.ExtStatus
	for _, ord := range orders {
		var r struct {
			Result struct {
				Status string `json:"status"`
			} `json:"result"`
		}
		if err := o.post(ctx, "/v3/posting/fbs/get", map[string]any{"posting_number": ord.ExternalID}, &r); err != nil {
			return nil, err
		}
		out = append(out, coord.ExtStatus{ExternalID: ord.ExternalID, Cancelled: r.Result.Status == "cancelled"})
	}
	return out, nil
}

func (o *Ozon) Perform(ctx context.Context, typ string, in coord.TaskInput, ref coord.TaskRef) (map[string]any, error) {
	switch typ {
	case "mp.attachKiz":
		// Экземпляры отправления → у каждого свой код маркировки.
		var got struct {
			Products []struct {
				ProductID int64 `json:"product_id"`
				Exemplars []struct {
					ExemplarID int64 `json:"exemplar_id"`
				} `json:"exemplars"`
			} `json:"products"`
		}
		if err := o.post(ctx, "/v6/fbs/posting/product/exemplar/create-or-get", map[string]any{"posting_number": ref.Order.ExternalID}, &got); err != nil {
			return nil, err
		}
		marks := append([]string(nil), in.CIS...)
		var products []map[string]any
		for _, p := range got.Products {
			var ex []map[string]any
			for _, e := range p.Exemplars {
				m := []map[string]any{}
				if len(marks) > 0 {
					m = append(m, map[string]any{"mark": marks[0], "mark_type": "mandatory_mark"})
					marks = marks[1:]
				}
				ex = append(ex, map[string]any{"exemplar_id": e.ExemplarID, "marks": m})
			}
			products = append(products, map[string]any{"product_id": p.ProductID, "exemplars": ex})
		}
		return nil, o.post(ctx, "/v6/fbs/posting/product/exemplar/set", map[string]any{"posting_number": ref.Order.ExternalID, "products": products}, nil)
	case "mp.assembled":
		var products []map[string]any
		for _, it := range ref.Order.Items {
			id, ok := it.Product["productId"]
			if !ok {
				return nil, &coord.AdapterError{Code: "ozon.productIdUnknown", Definite: true}
			}
			products = append(products, map[string]any{"product_id": id, "quantity": it.Qty})
		}
		return nil, o.post(ctx, "/v4/posting/fbs/ship", map[string]any{"posting_number": ref.Order.ExternalID, "packages": []map[string]any{{"products": products}}}, nil)
	case "mp.createSupply", "mp.addToSupply", "mp.closeSupply":
		return map[string]any{"note": "ozon.supplyByAct"}, nil
	}
	return nil, &coord.AdapterError{Code: "mp.unsupported", Definite: true}
}

func (o *Ozon) Reconcile(ctx context.Context, typ string, in coord.TaskInput, ref coord.TaskRef) (string, error) {
	switch typ {
	case "mp.attachKiz":
		var r struct {
			Status string `json:"status"`
		}
		if err := o.post(ctx, "/v5/fbs/posting/product/exemplar/status", map[string]any{"posting_number": ref.Order.ExternalID}, &r); err != nil {
			return "", err
		}
		if r.Status == "ship_available" {
			return "completed", nil
		}
		return "failed", nil
	case "mp.assembled":
		var r struct {
			Result struct {
				Status string `json:"status"`
			} `json:"result"`
		}
		if err := o.post(ctx, "/v3/posting/fbs/get", map[string]any{"posting_number": ref.Order.ExternalID}, &r); err != nil {
			return "", err
		}
		if r.Result.Status != "" && r.Result.Status != "awaiting_packaging" {
			return "completed", nil
		}
		return "failed", nil
	}
	return "completed", nil
}
