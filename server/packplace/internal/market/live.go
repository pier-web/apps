package market

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"packplace/internal/coord"
	"packplace/internal/secret"
)

// Live — настоящие интеграции организаций. Секреты лежат в external_tokens
// шифртекстом (AES-GCM ключом сервера) и расшифровываются только здесь, на
// время создания адаптера.
type Live struct {
	Store  coord.Store
	Cipher *secret.Cipher
	HTTP   *Client // общий транспорт; лимитер у каждого адаптера свой
	Now    func() int64
	// GismtBase — адрес True API вместо production/sandbox (тесты, стенды).
	GismtBase string
	// WBBase, OzonBase и YMBase — адреса API вместо боевых (тесты).
	WBBase, OzonBase, YMBase string
	GismtPG                  string
	WarnAhead                time.Duration

	mu    sync.Mutex
	cache map[string]cached
}

type cached struct {
	stamp int64
	mp    coord.Marketplace
}

func NewLive(st coord.Store, c *secret.Cipher) *Live {
	return &Live{Store: st, Cipher: c, HTTP: &Client{}, Now: func() int64 { return time.Now().UnixMilli() }, GismtPG: "lp", WarnAhead: 60 * time.Minute, cache: map[string]cached{}}
}

type gismtConfig struct {
	Sandbox bool `json:"sandbox"`
}

func (l *Live) client(interval time.Duration) *Client {
	base := l.HTTP
	if base == nil {
		base = &Client{}
	}
	return &Client{HTTP: base.HTTP, Limiter: NewLimiter(interval), MaxWait: base.MaxWait}
}

func (l *Live) open(org, kind string, row *coord.SecretRow) ([]byte, error) {
	return l.Cipher.Open(org, kind, row.Ciphertext)
}

// Marketplaces — включённые интеграции с сохранёнными токенами. Адаптер кешируется
// по метке времени записи: лимитер (интервал между запросами, пауза после 429)
// должен жить дольше одного опроса, иначе он ничего не ограничивает.
func (l *Live) Marketplaces(ctx context.Context, org string) (map[string]coord.Marketplace, error) {
	out := map[string]coord.Marketplace{}
	type item struct {
		kind  string
		stamp int64
		plain []byte
	}
	var items []item
	err := l.Store.View(ctx, org, func(tx coord.Tx) error {
		for _, kind := range []string{"wb", "ozon", "ym"} {
			in, err := tx.Integration(kind)
			if err != nil || in == nil || !in.Enabled {
				if err != nil {
					return err
				}
				continue
			}
			sec, err := tx.Secret(kind)
			if err != nil || sec == nil {
				if err != nil {
					return err
				}
				continue
			}
			plain, err := l.open(org, kind, sec)
			if err != nil {
				return err
			}
			items = append(items, item{kind, sec.UpdatedAt, plain})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, it := range items {
		key := org + "/" + it.kind
		if c, ok := l.cache[key]; ok && c.stamp == it.stamp {
			out[it.kind] = c.mp
			continue
		}
		var mp coord.Marketplace
		switch it.kind {
		case "wb":
			var s struct{ Token string }
			_ = json.Unmarshal(it.plain, &s)
			w := NewWB(s.Token, l.client(WBInterval))
			if l.WBBase != "" {
				w.Base = l.WBBase
			}
			mp = w
		case "ozon":
			var s struct{ ClientID, APIKey string }
			_ = json.Unmarshal(it.plain, &s)
			oz := NewOzon(s.ClientID, s.APIKey, l.client(OzonInterval))
			if l.OzonBase != "" {
				oz.Base = l.OzonBase
			}
			mp = oz
		case "ym":
			var s struct{ CampaignID, APIKey string }
			_ = json.Unmarshal(it.plain, &s)
			y := NewYM(s.CampaignID, s.APIKey, l.client(YMInterval))
			if l.YMBase != "" {
				y.Base = l.YMBase
			}
			mp = y
		}
		l.cache[key] = cached{it.stamp, mp}
		out[it.kind] = mp
	}
	return out, nil
}

type gismtState struct {
	token   string
	expires int64
	base    string
	inn     string
	enabled bool
}

func (l *Live) gismt(ctx context.Context, org string) (*gismtState, error) {
	var st gismtState
	err := l.Store.View(ctx, org, func(tx coord.Tx) error {
		in, err := tx.Integration("gismt")
		if err != nil || in == nil || !in.Enabled {
			return err
		}
		st.enabled = true
		var cfg gismtConfig
		_ = json.Unmarshal([]byte(in.Config), &cfg)
		st.base = GismtProduction
		if cfg.Sandbox {
			st.base = GismtSandbox
		}
		if l.GismtBase != "" {
			st.base = l.GismtBase
		}
		o, err := tx.Org()
		if err != nil {
			return err
		}
		st.inn = o.INN
		sec, err := tx.Secret("gismt")
		if err != nil || sec == nil {
			return err
		}
		plain, err := l.open(org, "gismt", sec)
		if err != nil {
			return err
		}
		st.token, st.expires = string(plain), sec.ExpiresAt
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &st, nil
}

// tokenFn отдаёт токен, пока он не истёк: истёкший — пустая строка, проверка
// уходит в Degraded (kiz.checkUnavailable), а не считает код плохим.
func (l *Live) tokenFn(st *gismtState) func() string {
	return func() string {
		if st.token == "" || (st.expires != 0 && st.expires <= l.Now()) {
			return ""
		}
		return st.token
	}
}

func (l *Live) KizChecker(ctx context.Context, org string) (coord.KizChecker, error) {
	st, err := l.gismt(ctx, org)
	if err != nil || !st.enabled {
		return nil, err
	}
	return &KizChecker{Base: st.base, C: l.client(200 * time.Millisecond), Token: l.tokenFn(st), INN: st.inn}, nil
}

func (l *Live) DocumentSender(ctx context.Context, org string) (coord.DocumentSender, error) {
	st, err := l.gismt(ctx, org)
	if err != nil || !st.enabled {
		return nil, err
	}
	return &DocSender{Base: st.base, C: l.client(200 * time.Millisecond), Token: l.tokenFn(st), PG: l.GismtPG}, nil
}

// ---------- настройка (админ) ----------

func (l *Live) put(ctx context.Context, org, kind string, enabled bool, config string, secretJSON []byte, expires int64) error {
	now := l.Now()
	return l.Store.Update(ctx, org, func(tx coord.Tx) error {
		if err := tx.PutIntegration(coord.IntegrationRow{Kind: kind, Enabled: enabled, Config: config, UpdatedAt: now}); err != nil {
			return err
		}
		if secretJSON == nil {
			return nil
		}
		ct, err := l.Cipher.Seal(org, kind, secretJSON)
		if err != nil {
			return err
		}
		return tx.PutSecret(coord.SecretRow{Kind: kind, Ciphertext: ct, ExpiresAt: expires, UpdatedAt: now})
	})
}

// SetWB: пустой token при уже сохранённом оставляет прежний (можно только выключить).
func (l *Live) SetWB(ctx context.Context, org string, enabled bool, token string) error {
	if token == "" {
		return l.put(ctx, org, "wb", enabled, "{}", nil, 0)
	}
	raw, _ := json.Marshal(map[string]string{"token": token})
	return l.put(ctx, org, "wb", enabled, "{}", raw, 0)
}

func (l *Live) SetOzon(ctx context.Context, org string, enabled bool, clientID, apiKey string) error {
	if clientID == "" && apiKey == "" {
		return l.put(ctx, org, "ozon", enabled, "{}", nil, 0)
	}
	raw, _ := json.Marshal(map[string]string{"clientId": clientID, "apiKey": apiKey})
	return l.put(ctx, org, "ozon", enabled, "{}", raw, 0)
}

func (l *Live) SetYM(ctx context.Context, org string, enabled bool, campaignID, apiKey string) error {
	if campaignID == "" && apiKey == "" {
		return l.put(ctx, org, "ym", enabled, "{}", nil, 0)
	}
	raw, _ := json.Marshal(map[string]string{"campaignId": campaignID, "apiKey": apiKey})
	return l.put(ctx, org, "ym", enabled, "{}", raw, 0)
}

func (l *Live) SetGismt(ctx context.Context, org string, enabled, sandbox bool) error {
	cfg, _ := json.Marshal(gismtConfig{Sandbox: sandbox})
	return l.put(ctx, org, "gismt", enabled, string(cfg), nil, 0)
}

// GismtAuthKey — сервер сам ходит в True API за данными для подписи.
func (l *Live) GismtAuthKey(ctx context.Context, org string) (*AuthKey, error) {
	st, err := l.gismt(ctx, org)
	if err != nil {
		return nil, err
	}
	if !st.enabled {
		return nil, coord.Err("gismt.notConfigured")
	}
	return (&Gismt{Base: st.base, C: l.client(200 * time.Millisecond)}).AuthKey(ctx)
}

// GismtSignIn меняет подпись на токен и кладёт его на сервер шифртекстом.
func (l *Live) GismtSignIn(ctx context.Context, org, uuid, signature string) (int64, error) {
	st, err := l.gismt(ctx, org)
	if err != nil {
		return 0, err
	}
	if !st.enabled {
		return 0, coord.Err("gismt.notConfigured")
	}
	tok, err := (&Gismt{Base: st.base, C: l.client(200 * time.Millisecond)}).SignIn(ctx, uuid, signature)
	if err != nil {
		return 0, err
	}
	exp := l.Now() + GismtTokenTTL.Milliseconds()
	ct, err := l.Cipher.Seal(org, "gismt", []byte(tok))
	if err != nil {
		return 0, err
	}
	return exp, l.Store.Update(ctx, org, func(tx coord.Tx) error {
		return tx.PutSecret(coord.SecretRow{Kind: "gismt", Ciphertext: ct, ExpiresAt: exp, UpdatedAt: l.Now()})
	})
}

type GismtStatus struct {
	State     string `json:"state"`
	ExpiresAt int64  `json:"expiresAt"`
	WarnAt    int64  `json:"warnAt"`
}

func (l *Live) GismtStatus(ctx context.Context, org string, kizDegraded bool) (GismtStatus, error) {
	st := GismtStatus{State: "none"}
	err := l.Store.View(ctx, org, func(tx coord.Tx) error {
		sec, err := tx.Secret("gismt")
		if err != nil || sec == nil {
			return err
		}
		st.ExpiresAt = sec.ExpiresAt
		st.WarnAt = sec.ExpiresAt - l.WarnAhead.Milliseconds()
		st.State = "online"
		if sec.ExpiresAt <= l.Now() || kizDegraded {
			st.State = "degraded"
		}
		return nil
	})
	return st, err
}

// WarnExpiring пишет gismt.expiring один раз на токен: когда до истечения
// осталось меньше WarnAhead. Старший смены получает предупреждение заранее.
func (l *Live) WarnExpiring(ctx context.Context, org string) error {
	return l.Store.Update(ctx, org, func(tx coord.Tx) error {
		sec, err := tx.Secret("gismt")
		if err != nil || sec == nil || sec.Warned || sec.ExpiresAt == 0 {
			return err
		}
		if l.Now() < sec.ExpiresAt-l.WarnAhead.Milliseconds() {
			return nil
		}
		sec.Warned = true
		if err := tx.PutSecret(*sec); err != nil {
			return err
		}
		return tx.AddEvent("gismt.expiring", map[string]any{"expiresAt": sec.ExpiresAt})
	})
}

type IntegrationView struct {
	Enabled bool   `json:"enabled"`
	State   string `json:"state"`
}

// Integrations — для GET /v1/integrations: без секретов.
func (l *Live) Integrations(ctx context.Context, org string, status coord.OrgStatus) (map[string]any, error) {
	out := map[string]any{"wb": IntegrationView{State: "none"}, "ozon": IntegrationView{State: "none"}, "ym": IntegrationView{State: "none"}}
	err := l.Store.View(ctx, org, func(tx coord.Tx) error {
		rows, err := tx.Integrations()
		if err != nil {
			return err
		}
		for _, r := range rows {
			if r.Kind == "gismt" {
				continue
			}
			state := "off"
			if r.Enabled {
				state = status.Integrations[r.Kind]
				if state == "" {
					state = "unknown"
				}
			}
			out[r.Kind] = IntegrationView{r.Enabled, state}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	g, err := l.GismtStatus(ctx, org, status.Kiz == "degraded")
	if err != nil {
		return nil, err
	}
	var enabled bool
	_ = l.Store.View(ctx, org, func(tx coord.Tx) error {
		in, err := tx.Integration("gismt")
		enabled = err == nil && in != nil && in.Enabled
		return nil
	})
	out["gismt"] = map[string]any{"enabled": enabled, "state": g.State, "expiresAt": g.ExpiresAt}
	return out, nil
}

// Combined — боевые интеграции, а в демо-режиме (PACKPLACE_DEMO=1) вместо
// ненастроенных — демо-площадки. Демо никогда не заменяет настроенную интеграцию.
type Combined struct {
	Live *Live
	Demo *DemoProviders // nil — демо выключено
}

func (c *Combined) Marketplaces(ctx context.Context, org string) (map[string]coord.Marketplace, error) {
	out, err := c.Live.Marketplaces(ctx, org)
	if err != nil {
		return nil, err
	}
	if c.Demo != nil {
		for _, id := range []string{"wb", "ozon", "ym"} {
			if out[id] == nil {
				out[id] = c.Demo.MP(org, id)
			}
		}
	}
	return out, nil
}

func (c *Combined) KizChecker(ctx context.Context, org string) (coord.KizChecker, error) {
	k, err := c.Live.KizChecker(ctx, org)
	if k == nil && err == nil && c.Demo != nil {
		return c.Demo.Checker, nil
	}
	return k, err
}

func (c *Combined) DocumentSender(ctx context.Context, org string) (coord.DocumentSender, error) {
	d, err := c.Live.DocumentSender(ctx, org)
	if d == nil && err == nil && c.Demo != nil {
		return c.Demo.Docs, nil
	}
	return d, err
}

var _ coord.Providers = (*Combined)(nil)
var _ coord.Providers = (*DemoProviders)(nil)
