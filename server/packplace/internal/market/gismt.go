package market

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/url"
	"strings"
	"time"

	"packplace/internal/coord"
)

// ГИС МТ «Честный знак» (True API): авторизация подписью УКЭП, проверка КИЗ и
// отправка документов. ВНИМАНИЕ: пути взяты из публичной документации True API
// и не проверены с УКЭП пилотного продавца — этап 1 (ТЗ 9.3). Юридический
// статус подписи — открытый вопрос ТЗ 11.
//
// Подписант получает данные на подпись у сервера (AuthKey), подписывает их на
// своём месте (ключ и PIN не покидают Pier) и возвращает подпись (SignIn);
// токен ГИС МТ остаётся на сервере и на места сборщиков не попадает.

const (
	GismtProduction = "https://markirovka.crpt.ru"
	GismtSandbox    = "https://markirovka.sandbox.crptech.ru"
	// GismtTokenTTL — токен живёт 10 часов.
	GismtTokenTTL = 10 * time.Hour
)

type Gismt struct {
	Base string
	C    *Client
}

type AuthKey struct {
	UUID string `json:"uuid"`
	Data string `json:"data"`
}

func (g *Gismt) AuthKey(ctx context.Context) (*AuthKey, error) {
	var k AuthKey
	if err := g.C.JSON(ctx, Request{URL: g.Base + "/api/v3/true-api/auth/key"}, &k); err != nil {
		return nil, err
	}
	return &k, nil
}

// SignIn меняет подпись на токен ГИС МТ.
func (g *Gismt) SignIn(ctx context.Context, uuid, signature string) (string, error) {
	var r struct {
		Token string `json:"token"`
	}
	if err := g.C.JSON(ctx, Request{Method: http.MethodPost, URL: g.Base + "/api/v3/true-api/auth/simpleSignIn", Body: map[string]any{"uuid": uuid, "data": signature}}, &r); err != nil {
		return "", err
	}
	if r.Token == "" {
		return "", &coord.AdapterError{Code: "gismt.noToken"}
	}
	return r.Token, nil
}

// KizChecker проверяет КИЗ токеном организации; INN — для проверки владельца.
type KizChecker struct {
	Base  string
	C     *Client
	Token func() string
	INN   string
}

func (k *KizChecker) Check(ctx context.Context, cis, _ string) (coord.KizCheck, error) {
	// Нет действующего токена — проверка недоступна (Degraded), а не «код плохой».
	tok := k.Token()
	if tok == "" {
		return coord.KizCheck{}, &coord.AdapterError{Code: "gismt.noToken"}
	}
	data, err := k.C.Do(ctx, Request{Method: http.MethodPost, URL: k.Base + "/api/v4/true-api/cises/info", Body: []string{cis}, Headers: map[string]string{"Authorization": "Bearer " + tok}})
	if err != nil {
		return coord.KizCheck{}, err
	}
	var list []struct {
		CisInfo struct {
			Status   string `json:"status"`
			OwnerInn string `json:"ownerInn"`
			GTIN     string `json:"gtin"`
		} `json:"cisInfo"`
	}
	if err := jsonUnmarshalArrayOrObject(data, &list); err != nil {
		return coord.KizCheck{}, &coord.AdapterError{Code: "response.invalid"}
	}
	info := struct{ Status, OwnerInn, GTIN string }{}
	if len(list) > 0 {
		info.Status, info.OwnerInn, info.GTIN = list[0].CisInfo.Status, list[0].CisInfo.OwnerInn, list[0].CisInfo.GTIN
	}
	switch {
	case info.Status == "" || info.Status != "INTRODUCED":
		return coord.KizCheck{Status: "notInCirculation"}, nil
	case k.INN != "" && info.OwnerInn != "" && info.OwnerInn != k.INN:
		return coord.KizCheck{Status: "foreignOwner"}, nil
	}
	return coord.KizCheck{Status: "ok", GTIN: info.GTIN}, nil
}

// DocSender — отправка документов: тело и откреплённая подпись подписанта.
// Ключ идемпотентности — идентификатор документа; повтор — только после Status.
type DocSender struct {
	Base  string
	C     *Client
	Token func() string
	PG    string // товарная группа: lp — лёгкая промышленность, shoes — обувь…
}

func (d *DocSender) auth() (map[string]string, error) {
	tok := d.Token()
	if tok == "" {
		return nil, &coord.AdapterError{Code: "gismt.noToken"}
	}
	return map[string]string{"Authorization": "Bearer " + tok}, nil
}

func (d *DocSender) Send(ctx context.Context, _, typ, content, signature string) (string, error) {
	h, err := d.auth()
	if err != nil {
		return "", err
	}
	data, err := d.C.Do(ctx, Request{Method: http.MethodPost, URL: d.Base + "/api/v3/true-api/lk/documents/create?pg=" + url.QueryEscape(d.PG), Headers: h,
		Body: map[string]any{"document_format": "MANUAL", "product_document": base64.StdEncoding.EncodeToString([]byte(content)), "type": typ, "signature": signature}})
	if err != nil {
		return "", err
	}
	return strings.Trim(strings.TrimSpace(string(data)), `"`), nil
}

func (d *DocSender) Status(ctx context.Context, gisID string) (string, error) {
	h, err := d.auth()
	if err != nil {
		return "", err
	}
	data, err := d.C.Do(ctx, Request{URL: d.Base + "/api/v4/true-api/doc/" + url.PathEscape(gisID) + "/info?pg=" + url.QueryEscape(d.PG), Headers: h})
	if err != nil {
		if ae, ok := err.(*coord.AdapterError); ok && ae.Status == 404 {
			return "notFound", nil
		}
		return "", err
	}
	var list []struct {
		Status string `json:"status"`
	}
	if err := jsonUnmarshalArrayOrObject(data, &list); err != nil {
		return "", &coord.AdapterError{Code: "response.invalid"}
	}
	st := ""
	if len(list) > 0 {
		st = list[0].Status
	}
	switch st {
	case "CHECKED_OK":
		return "accepted", nil
	case "CHECKED_NOT_OK", "PROCESSING_ERROR", "CANCELLED":
		return "rejected", nil
	}
	return "processing", nil
}
