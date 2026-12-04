package api

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"

	"packplace/internal/coord"
	"packplace/internal/market"
)

// statusOf — HTTP-статус по коду ошибки (API.md, «Общее»):
// 401 нет/неверный токен, 403 отозвано/нет прав, 404 нет объекта,
// 409 конфликт бизнес-правила, 422 неверный запрос, 503 внешняя система недоступна.
func statusOf(code string) int {
	switch code {
	case "auth.required":
		return 401
	case "auth.forbidden", "workstation.revoked", "license.expired", "license.missing":
		return 403
	case "kiz.checkUnavailable", "gismt.unavailable":
		return 503
	case "registration.invalid", "request.invalid", "license.invalid", "doc.contentMismatch":
		return 422
	case "order.notFound", "product.unknown", "kiz.unknown", "workstation.unknown", "doc.unknown", "return.unknown",
		"return.unknownParcel", "label.notFound", "sticker.notFound", "supply.unknown", "org.notFound":
		return 404
	}
	return 409
}

type errBody struct {
	Error struct {
		Code   string         `json:"code"`
		Params map[string]any `json:"params,omitempty"`
	} `json:"error"`
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, r *http.Request, err error) {
	var ce *coord.CodeError
	var ae *coord.AdapterError
	status := 500
	var b errBody
	switch {
	case errors.As(err, &ce):
		status = statusOf(ce.Code)
		b.Error.Code, b.Error.Params = ce.Code, ce.Params
	case errors.As(err, &ae):
		// Внешняя система: наружу — код, не текст ответа площадки.
		status = 503
		b.Error.Code = ae.Code
	default:
		slog.Error("внутренняя ошибка", "path", r.URL.Path, "err", err)
		b.Error.Code = "internal"
	}
	writeJSON(w, status, b)
}

func bad(field string) error { return coord.Err("request.invalid", "field", field) }

// decode читает тело JSON; пустое тело допускается (все поля нулевые).
func decode(r *http.Request, v any, limit int64) error {
	if r.Body == nil {
		return nil
	}
	body := http.MaxBytesReader(nil, r.Body, limit)
	dec := json.NewDecoder(body)
	if err := dec.Decode(v); err != nil && err.Error() != "EOF" {
		return coord.Err("request.invalid", "reason", "json")
	}
	return nil
}

var _ = strings.TrimSpace
var _ = market.GS
