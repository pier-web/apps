// Package market — адаптеры внешних систем: Wildberries, Ozon, ГИС МТ и демо-площадка.
//
// ВНИМАНИЕ: методы Wildberries, Ozon и ГИС МТ взяты из публичной документации
// и НЕ проверены на живом кабинете (ТЗ 6, 9.3: этап 1 фиксирует методы по
// актуальной документации и токену пилотного продавца). До проверки адаптеры —
// черновики, как и их JS-прототипы в src/packplace/.
package market

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"sync"
	"time"

	"packplace/internal/coord"
)

// Limiter держит лимиты запросов площадки: минимальный интервал между вызовами
// и общая пауза после 429. Один Limiter — на одну пару «организация, площадка»:
// лимит у площадок на токен, а не на сервер.
type Limiter struct {
	mu       sync.Mutex
	interval time.Duration
	next     time.Time
	Now      func() time.Time
}

func NewLimiter(interval time.Duration) *Limiter { return &Limiter{interval: interval, Now: time.Now} }

func (l *Limiter) Wait(ctx context.Context) error {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	now := l.Now()
	at := l.next
	if at.Before(now) {
		at = now
	}
	l.next = at.Add(l.interval)
	l.mu.Unlock()
	if d := at.Sub(now); d > 0 {
		select {
		case <-time.After(d):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return nil
}

// Backoff откладывает все следующие вызовы (ответ 429 с Retry-After).
func (l *Limiter) Backoff(d time.Duration) {
	if l == nil {
		return
	}
	l.mu.Lock()
	if t := l.Now().Add(d); t.After(l.next) {
		l.next = t
	}
	l.mu.Unlock()
}

// Client — HTTP для интеграций. Классификация ошибок — для очереди внешних
// действий (ТЗ 3.4): 4xx, кроме 408/429, — definite (площадка отказала, действие
// не выполнено); 5xx, 408, 429 и обрыв сети — неизвестный результат, сначала сверка.
type Client struct {
	HTTP    *http.Client
	Limiter *Limiter
	// MaxWait — дольше этого паузу по Retry-After не ждём внутри запроса.
	MaxWait time.Duration
}

type Request struct {
	Method  string
	URL     string
	Headers map[string]string
	Body    any // string, []byte или значение для JSON
	Timeout time.Duration
}

func (c *Client) Do(ctx context.Context, r Request) ([]byte, error) {
	if r.Method == "" {
		r.Method = http.MethodGet
	}
	var body io.Reader
	ctype := ""
	switch b := r.Body.(type) {
	case nil:
	case string:
		body = bytes.NewReader([]byte(b))
	case []byte:
		body = bytes.NewReader(b)
	default:
		raw, err := json.Marshal(b)
		if err != nil {
			return nil, &coord.AdapterError{Code: "request.invalid", Definite: true}
		}
		body, ctype = bytes.NewReader(raw), "application/json"
	}
	if err := c.Limiter.Wait(ctx); err != nil {
		return nil, err
	}
	timeout := r.Timeout
	if timeout == 0 {
		timeout = 30 * time.Second
	}
	rctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(rctx, r.Method, r.URL, body)
	if err != nil {
		return nil, &coord.AdapterError{Code: "request.invalid", Definite: true}
	}
	if ctype != "" {
		req.Header.Set("Content-Type", ctype)
	}
	for k, v := range r.Headers {
		req.Header.Set(k, v)
	}
	hc := c.HTTP
	if hc == nil {
		hc = http.DefaultClient
	}
	res, err := hc.Do(req)
	if err != nil {
		return nil, &coord.AdapterError{Code: "net.unreachable"}
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 32<<20))
	if res.StatusCode >= 200 && res.StatusCode < 300 {
		return data, nil
	}
	if res.StatusCode == 429 {
		d := 5 * time.Second
		for _, h := range []string{"Retry-After", "X-Ratelimit-Retry"} {
			if s, err := strconv.Atoi(res.Header.Get(h)); err == nil && s > 0 {
				d = time.Duration(s) * time.Second
			}
		}
		c.Limiter.Backoff(d)
	}
	definite := res.StatusCode >= 400 && res.StatusCode < 500 && res.StatusCode != 408 && res.StatusCode != 429
	return data, &coord.AdapterError{Code: "http." + strconv.Itoa(res.StatusCode), Definite: definite, Status: res.StatusCode}
}

// JSON выполняет запрос и разбирает ответ; пустой ответ — пустое значение.
func (c *Client) JSON(ctx context.Context, r Request, out any) error {
	data, err := c.Do(ctx, r)
	if err != nil {
		return err
	}
	if len(bytes.TrimSpace(data)) == 0 || out == nil {
		return nil
	}
	if err := json.Unmarshal(data, out); err != nil {
		// Ответ получен, но не разобран: действие могло выполниться.
		return &coord.AdapterError{Code: "response.invalid"}
	}
	return nil
}
