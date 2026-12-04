package market

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"packplace/internal/coord"
)

// Wildberries FBS (marketplace-api). ВНИМАНИЕ: методы взяты из публичной
// документации WB и не проверены на живом кабинете (ТЗ 6, 9.3). Сборочное
// задание WB — один товар, поэтому многотоварных заказов у WB нет.

const WBBase = "https://marketplace-api.wildberries.ru"

// WBInterval — лимит marketplace-api WB около 300 запросов в минуту; берём с запасом.
const WBInterval = 400 * time.Millisecond

type WB struct {
	Token       string
	Base        string
	StickerType string
	Width       int
	Height      int
	C           *Client
}

func NewWB(token string, c *Client) *WB {
	return &WB{Token: token, Base: WBBase, StickerType: "zplv", Width: 58, Height: 40, C: c}
}

func (w *WB) ID() string { return "wb" }

func (w *WB) req(ctx context.Context, method, path string, body any, out any) error {
	return w.C.JSON(ctx, Request{Method: method, URL: w.Base + path, Body: body, Headers: map[string]string{"Authorization": w.Token}}, out)
}

func supplyID(s *coord.Supply) (string, error) {
	if s == nil || s.ExternalID == "" {
		return "", &coord.AdapterError{Code: "supply.notCreated", Definite: true}
	}
	return s.ExternalID, nil
}

func (w *WB) FetchNewOrders(ctx context.Context) ([]coord.ExtOrder, error) {
	var r struct {
		Orders []struct {
			ID           int64    `json:"id"`
			CreatedAt    string   `json:"createdAt"`
			WarehouseID  *int64   `json:"warehouseId"`
			Skus         []string `json:"skus"`
			Article      string   `json:"article"`
			NmID         int64    `json:"nmId"`
			RequiredMeta []string `json:"requiredMeta"`
		} `json:"orders"`
	}
	if err := w.req(ctx, http.MethodGet, "/api/v3/orders/new", nil, &r); err != nil {
		return nil, err
	}
	var out []coord.ExtOrder
	for _, o := range r.Orders {
		barcode := ""
		if len(o.Skus) > 0 {
			barcode = o.Skus[0]
		}
		name := o.Article
		if name == "" {
			name = strconv.FormatInt(o.NmID, 10)
		}
		marked := false
		for _, m := range o.RequiredMeta {
			marked = marked || m == "sgtin"
		}
		e := coord.ExtOrder{ExternalID: strconv.FormatInt(o.ID, 10), CreatedAt: o.CreatedAt, Items: []coord.OrderItem{{Barcode: barcode, Qty: 1}},
			Products: []coord.Product{{"barcode": barcode, "gtin": fmt.Sprintf("%014s", barcode), "name": name, "sku": o.Article, "marked": marked}}}
		if o.WarehouseID != nil {
			e.Warehouse = strconv.FormatInt(*o.WarehouseID, 10)
		}
		out = append(out, e)
	}
	return out, nil
}

func (w *WB) FetchStickers(ctx context.Context, orders []*coord.Order) ([]coord.Sticker, error) {
	var out []coord.Sticker
	for i := 0; i < len(orders); i += 100 {
		end := min(i+100, len(orders))
		ids := make([]int64, 0, end-i)
		for _, o := range orders[i:end] {
			n, _ := strconv.ParseInt(o.ExternalID, 10, 64)
			ids = append(ids, n)
		}
		var r struct {
			Stickers []struct {
				OrderID int64  `json:"orderId"`
				File    string `json:"file"`
				Barcode string `json:"partA"`
				Code    string `json:"barcode"`
			} `json:"stickers"`
		}
		path := fmt.Sprintf("/api/v3/orders/stickers?type=%s&width=%d&height=%d", w.StickerType, w.Width, w.Height)
		if err := w.req(ctx, http.MethodPost, path, map[string]any{"orders": ids}, &r); err != nil {
			return nil, err
		}
		for _, st := range r.Stickers {
			format := w.StickerType
			data := st.File
			if strings.HasPrefix(format, "zpl") {
				format = "zpl"
				raw, err := base64.StdEncoding.DecodeString(st.File)
				if err != nil {
					return nil, &coord.AdapterError{Code: "response.invalid"}
				}
				data = string(raw)
			}
			out = append(out, coord.Sticker{ExternalID: strconv.FormatInt(st.OrderID, 10), Format: format, Data: data, Code: st.Code, Version: 1})
		}
	}
	return out, nil
}

func (w *WB) OrderStatuses(ctx context.Context, orders []*coord.Order) ([]coord.ExtStatus, error) {
	var out []coord.ExtStatus
	for i := 0; i < len(orders); i += 1000 {
		end := min(i+1000, len(orders))
		ids := make([]int64, 0, end-i)
		for _, o := range orders[i:end] {
			n, _ := strconv.ParseInt(o.ExternalID, 10, 64)
			ids = append(ids, n)
		}
		var r struct {
			Orders []struct {
				ID             int64  `json:"id"`
				SupplierStatus string `json:"supplierStatus"`
				WbStatus       string `json:"wbStatus"`
			} `json:"orders"`
		}
		if err := w.req(ctx, http.MethodPost, "/api/v3/orders/status", map[string]any{"orders": ids}, &r); err != nil {
			return nil, err
		}
		for _, s := range r.Orders {
			cancelled := s.SupplierStatus == "cancel"
			switch s.WbStatus {
			case "canceled", "canceled_by_client", "declined_by_client", "defect":
				cancelled = true
			}
			out = append(out, coord.ExtStatus{ExternalID: strconv.FormatInt(s.ID, 10), Cancelled: cancelled})
		}
	}
	return out, nil
}

func (w *WB) Perform(ctx context.Context, typ string, in coord.TaskInput, ref coord.TaskRef) (map[string]any, error) {
	switch typ {
	case "mp.attachKiz":
		return nil, w.req(ctx, http.MethodPut, "/api/v3/orders/"+ref.Order.ExternalID+"/meta/sgtin", map[string]any{"sgtins": in.CIS}, nil)
	case "mp.assembled":
		return map[string]any{}, nil // у WB статус «на сборке» меняет добавление в поставку
	case "mp.createSupply":
		var r struct {
			ID string `json:"id"`
		}
		if err := w.req(ctx, http.MethodPost, "/api/v3/supplies", map[string]any{"name": "Packplace " + ref.Supply.ID}, &r); err != nil {
			return nil, err
		}
		return map[string]any{"externalId": r.ID}, nil
	case "mp.addToSupply":
		id, err := supplyID(ref.Supply)
		if err != nil {
			return nil, err
		}
		return nil, w.req(ctx, http.MethodPatch, "/api/v3/supplies/"+id+"/orders/"+ref.Order.ExternalID, nil, nil)
	case "mp.closeSupply":
		id, err := supplyID(ref.Supply)
		if err != nil {
			return nil, err
		}
		return nil, w.req(ctx, http.MethodPatch, "/api/v3/supplies/"+id+"/deliver", nil, nil)
	}
	return nil, &coord.AdapterError{Code: "mp.unsupported", Definite: true}
}

// Reconcile — сверка перед повтором: выполнено ли действие на стороне площадки.
func (w *WB) Reconcile(ctx context.Context, typ string, in coord.TaskInput, ref coord.TaskRef) (string, error) {
	switch typ {
	case "mp.attachKiz":
		var r struct {
			Meta struct {
				Sgtin struct {
					Value []string `json:"value"`
				} `json:"sgtin"`
			} `json:"meta"`
		}
		if err := w.req(ctx, http.MethodGet, "/api/v3/orders/"+ref.Order.ExternalID+"/meta", nil, &r); err != nil {
			return "", err
		}
		have := map[string]bool{}
		for _, c := range r.Meta.Sgtin.Value {
			have[c] = true
		}
		for _, c := range in.CIS {
			if !have[c] {
				return "failed", nil
			}
		}
		return "completed", nil
	case "mp.addToSupply":
		id, err := supplyID(ref.Supply)
		if err != nil {
			return "", err
		}
		var r struct {
			Orders []struct {
				ID int64 `json:"id"`
			} `json:"orders"`
		}
		if err := w.req(ctx, http.MethodGet, "/api/v3/supplies/"+id+"/orders", nil, &r); err != nil {
			return "", err
		}
		for _, o := range r.Orders {
			if strconv.FormatInt(o.ID, 10) == ref.Order.ExternalID {
				return "completed", nil
			}
		}
		return "failed", nil
	case "mp.closeSupply":
		id, err := supplyID(ref.Supply)
		if err != nil {
			return "", err
		}
		var r struct {
			Done bool `json:"done"`
		}
		if err := w.req(ctx, http.MethodGet, "/api/v3/supplies/"+id, nil, &r); err != nil {
			return "", err
		}
		if r.Done {
			return "completed", nil
		}
		return "failed", nil
	}
	return "unknown", nil
}
