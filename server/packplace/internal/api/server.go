// Package api — HTTP-слой координатора: маршруты API.md, проверка токена и
// роли, SSE. Логики в нём нет — она в internal/coord.
package api

import (
	"crypto/ed25519"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"

	"packplace/internal/coord"
	"packplace/internal/market"
	"packplace/internal/sign"
)

type Config struct {
	// LocalToken — токен локального варианта, который выдаёт Pier: создаёт
	// организацию и работает администратором единственной организации.
	LocalToken string
	// BootstrapToken — первичная настройка облака (POST /v1/orgs).
	BootstrapToken string
	PublicURL      string
	WorkflowKey    ed25519.PublicKey
	Demo           bool
}

type Server struct {
	c    *coord.Coordinator
	live *market.Live
	cfg  Config
	mux  *http.ServeMux

	mu       sync.Mutex
	seen     map[string]time.Time
	regLimit *ipLimiter
}

func New(c *coord.Coordinator, live *market.Live, cfg Config) *Server {
	s := &Server{c: c, live: live, cfg: cfg, mux: http.NewServeMux(), seen: map[string]time.Time{}, regLimit: newIPLimiter(10, time.Minute)}
	s.routes()
	return s
}

func (s *Server) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		s.mux.ServeHTTP(w, r)
	})
}

type handler = func(http.ResponseWriter, *http.Request, *Principal)

func (s *Server) route(pattern string, roles []string, h handler) {
	s.mux.HandleFunc(pattern, s.auth(roles, h))
}

func (s *Server) routes() {
	m := s.mux
	m.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, map[string]any{"ok": true}) })
	m.HandleFunc("POST /v1/orgs", s.createOrg)
	m.HandleFunc("POST /v1/register", s.register)

	// Организация, люди, места.
	s.route("GET /v1/orgs/me", adminRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		o, err := s.c.OrgInfo(r.Context(), p.Org)
		reply(w, r, map[string]any{"id": o.ID, "name": o.Name, "inn": o.INN, "lang": o.Lang, "languages": o.Settings.Languages, "settings": o.Settings, "signingKey": o.OrgKey}, err)
	})
	s.route("PATCH /v1/orgs/me", adminRoles, s.patchOrg)
	s.route("POST /v1/tokens", adminRoles, s.issueToken)
	s.route("POST /v1/registration-codes", adminRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		code, err := s.c.RegistrationCode(r.Context(), p.Org)
		if err != nil {
			writeErr(w, r, err)
			return
		}
		qr := "packplace://register?code=" + code.Code
		if s.cfg.PublicURL != "" {
			qr += "&server=" + s.cfg.PublicURL
		}
		writeJSON(w, 200, map[string]any{"code": code.Code, "qr": qr, "expiresAt": code.ExpiresAt})
	})
	s.route("GET /v1/workstations", adminRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		ws, err := s.c.Workstations(r.Context(), p.Org)
		out := []map[string]any{}
		for _, x := range ws {
			out = append(out, map[string]any{"id": x.ID, "name": x.Name, "registeredAt": x.RegisteredAt, "lastSeen": x.LastSeen, "revoked": x.Revoked})
		}
		reply(w, r, out, err)
	})
	s.route("POST /v1/workstations/{id}/revoke", adminRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		replyOK(w, r, s.c.RevokeWorkstation(r.Context(), p.Org, r.PathValue("id")))
	})
	s.route("PATCH /v1/workstations/me", []string{rWS}, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct {
			Accepts, Warehouse, Name *string
		}
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		ws, err := s.c.PatchWorkstation(r.Context(), p.Org, p.Subject, coord.WorkstationPatch{Accepts: b.Accepts, Warehouse: b.Warehouse, Name: b.Name})
		reply(w, r, ws, err)
	})
	s.route("GET /v1/users", consoleRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		us, err := s.c.Users(r.Context(), p.Org)
		if us == nil {
			us = []coord.User{}
		}
		reply(w, r, us, err)
	})
	s.route("PUT /v1/users/{id}", adminRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var u coord.User
		if err := decode(r, &u, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		u.ID = r.PathValue("id")
		out, err := s.c.PutUser(r.Context(), p.Org, u)
		reply(w, r, out, err)
	})

	// Сборка.
	s.route("POST /v1/leases/match", []string{rWS}, s.leaseMatch)
	s.route("POST /v1/leases/next", []string{rWS}, s.leaseMatch)
	s.route("POST /v1/leases/batch", []string{rWS}, s.leaseBatch)
	s.route("POST /v1/leases/{leaseId}/renew", []string{rWS}, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		exp, err := s.c.Renew(r.Context(), p.Org, r.PathValue("leaseId"))
		reply(w, r, map[string]any{"expiresAt": exp}, err)
	})
	s.route("POST /v1/leases/{leaseId}/release", []string{rWS}, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct{ OrderID, Reason string }
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		replyOK(w, r, s.c.Release(r.Context(), p.Org, b.OrderID, r.PathValue("leaseId"), b.Reason))
	})
	s.route("POST /v1/orders/{orderId}/items", []string{rWS}, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct{ LeaseID, Barcode, Op string }
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		if b.Barcode == "" || b.LeaseID == "" {
			writeErr(w, r, bad("barcode"))
			return
		}
		res, err := s.c.AddItem(r.Context(), p.Org, coord.ItemReq{OrderID: r.PathValue("orderId"), LeaseID: b.LeaseID, Barcode: b.Barcode, Op: b.Op})
		reply(w, r, res, err)
	})
	s.route("POST /v1/orders/{orderId}/kiz", []string{rWS}, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct{ LeaseID, KizID, CIS, GTIN, Raw, Op string }
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		if b.KizID == "" || b.CIS == "" || b.LeaseID == "" {
			writeErr(w, r, bad("cis"))
			return
		}
		res, err := s.c.AttachKiz(r.Context(), p.Org, coord.KizReq{OrderID: r.PathValue("orderId"), LeaseID: b.LeaseID, KizID: b.KizID, CIS: b.CIS, GTIN: b.GTIN, Raw: b.Raw, Op: b.Op})
		reply(w, r, res, err)
	})
	s.route("POST /v1/orders/{orderId}/sticker-printed", []string{rWS}, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		replyOK(w, r, s.c.MarkStickerPrinted(r.Context(), p.Org, r.PathValue("orderId")))
	})
	s.route("POST /v1/orders/{orderId}/complete", []string{rWS}, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct{ LeaseID string }
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		res, err := s.c.Complete(r.Context(), p.Org, r.PathValue("orderId"), b.LeaseID)
		reply(w, r, res, err)
	})
	s.route("GET /v1/orders/{orderId}", readRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		v, err := s.c.Order(r.Context(), p.Org, r.PathValue("orderId"))
		if err == nil && v == nil {
			err = coord.Err("order.notFound")
		}
		reply(w, r, v, err)
	})
	s.route("GET /v1/orders/{orderId}/sticker", readRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		st, err := s.c.Sticker(r.Context(), p.Org, r.PathValue("orderId"))
		if err == nil && st == nil {
			err = coord.Err("sticker.notFound")
		}
		reply(w, r, st, err)
	})
	s.route("GET /v1/labels/{code}", readRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		id, err := s.c.StickerOrder(r.Context(), p.Org, r.PathValue("code"))
		if err == nil && id == "" {
			err = coord.Err("label.notFound")
		}
		reply(w, r, map[string]any{"orderId": id}, err)
	})
	s.route("POST /v1/sync", []string{rWS}, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct {
			Events []json.RawMessage `json:"events"`
		}
		if err := decode(r, &b, 32<<20); err != nil {
			writeErr(w, r, err)
			return
		}
		res, err := s.c.SyncEvents(r.Context(), p.Org, b.Events)
		reply(w, r, res, err)
	})

	// Старший смены и консоль.
	s.route("GET /v1/state", readRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		ws := ""
		if p.Role == rWS {
			ws = p.Subject
		}
		st, err := s.c.State(r.Context(), p.Org, ws)
		reply(w, r, st, err)
	})
	s.route("POST /v1/orders/{orderId}/review", consoleRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct{ Action string }
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		replyOK(w, r, s.c.ResolveReview(r.Context(), p.Org, r.PathValue("orderId"), b.Action))
	})
	s.route("POST /v1/marking/{kizId}/decision", consoleRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct{ Decision string }
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		replyOK(w, r, s.c.QuarantineResolve(r.Context(), p.Org, r.PathValue("kizId"), b.Decision))
	})
	s.route("POST /v1/supplies", consoleRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct{ Marketplace string }
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		if b.Marketplace == "" {
			writeErr(w, r, bad("marketplace"))
			return
		}
		sup, err := s.c.CreateSupply(r.Context(), p.Org, b.Marketplace)
		reply(w, r, sup, err)
	})
	s.route("POST /v1/supplies/{id}/scan", consoleRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct{ Code string }
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		res, err := s.c.ScanForSupply(r.Context(), p.Org, r.PathValue("id"), b.Code)
		reply(w, r, res, err)
	})
	s.route("POST /v1/supplies/{id}/close", consoleRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		sup, err := s.c.CloseSupply(r.Context(), p.Org, r.PathValue("id"))
		reply(w, r, sup, err)
	})
	s.route("POST /v1/sync-now", consoleRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		// Опрос идёт синхронно: вызывающий видит результат, а не «запущено».
		replyOK(w, r, s.c.SyncOrg(r.Context(), p.Org))
	})

	s.returnRoutes()
	s.gismtRoutes()

	// Определения, журнал, лицензия, события.
	s.route("GET /v1/keys", anyRole, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		out := map[string]any{"workflowKey": ""}
		if s.cfg.WorkflowKey != nil {
			out["workflowKey"] = b64(s.cfg.WorkflowKey)
		}
		if has(consoleRoles, p.Role) {
			o, err := s.c.OrgInfo(r.Context(), p.Org)
			if err != nil {
				writeErr(w, r, err)
				return
			}
			out["orgKey"] = o.OrgKey
		}
		writeJSON(w, 200, out)
	})
	s.route("GET /v1/workflows", anyRole, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		rows, err := s.c.WorkflowList(r.Context(), p.Org)
		out := []sign.Workflow{}
		for _, x := range rows {
			out = append(out, sign.Workflow{ID: x.ID, Version: x.Version, Definition: json.RawMessage(x.Definition), Signature: x.Signature})
		}
		reply(w, r, out, err)
	})
	s.route("POST /v1/journal/{shift}", []string{rWS}, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct {
			Records []json.RawMessage `json:"records"`
		}
		if err := decode(r, &b, 64<<20); err != nil {
			writeErr(w, r, err)
			return
		}
		res, err := s.c.AcceptJournal(r.Context(), p.Org, p.Subject, r.PathValue("shift"), b.Records)
		reply(w, r, res, err)
	})
	s.route("GET /v1/journal/search", []string{rOwner, rAdmin, rSupervisor, rAuditor}, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		recs, err := s.c.SearchJournal(r.Context(), p.Org, r.URL.Query().Get("q"))
		if recs == nil {
			recs = []json.RawMessage{}
		}
		reply(w, r, recs, err)
	})
	s.route("GET /v1/license", anyRole, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		l, err := s.c.License(r.Context(), p.Org)
		if err == nil && l == nil {
			err = coord.Err("license.missing")
		}
		reply(w, r, l, err)
	})
	s.route("PUT /v1/license", adminRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var l sign.SignedLicense
		if err := decode(r, &l, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		replyOK(w, r, s.c.PutLicense(r.Context(), p.Org, l))
	})
	s.route("POST /v1/license/activate", []string{rWS}, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct{ Shift string }
		_ = decode(r, &b, 1<<16)
		res, err := s.c.Activate(r.Context(), p.Org, p.Subject, b.Shift)
		reply(w, r, res, err)
	})
	s.route("POST /v1/license/deactivate", []string{rWS}, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		replyOK(w, r, s.c.Deactivate(r.Context(), p.Org, p.Subject))
	})
	s.route("GET /v1/events", anyRole, s.events)
}

func reply(w http.ResponseWriter, r *http.Request, v any, err error) {
	if err != nil {
		writeErr(w, r, err)
		return
	}
	writeJSON(w, 200, v)
}

func replyOK(w http.ResponseWriter, r *http.Request, err error) {
	reply(w, r, map[string]any{"ok": true}, err)
}

func (s *Server) leaseMatch(w http.ResponseWriter, r *http.Request, p *Principal) {
	var b struct{ Barcode, InstanceID, Accepts, Warehouse string }
	if err := decode(r, &b, 1<<16); err != nil {
		writeErr(w, r, err)
		return
	}
	next := strings.HasSuffix(r.URL.Path, "/next")
	if b.InstanceID == "" || (!next && b.Barcode == "") {
		writeErr(w, r, bad("instanceId"))
		return
	}
	if next {
		b.Barcode = ""
	}
	res, err := s.c.MatchAndLease(r.Context(), p.Org, coord.LeaseReq{Barcode: b.Barcode, Workstation: p.Subject, InstanceID: b.InstanceID, Accepts: s.accepts(r, p, b.Accepts), Warehouse: b.Warehouse})
	reply(w, r, res, err)
}

// accepts: если место не прислало настройку, берём сохранённую в его карточке.
func (s *Server) accepts(r *http.Request, p *Principal, given string) string {
	if given != "" {
		return given
	}
	if ws, err := s.c.Workstation(r.Context(), p.Org, p.Subject); err == nil && ws != nil {
		return ws.Accepts
	}
	return "any"
}

func (s *Server) leaseBatch(w http.ResponseWriter, r *http.Request, p *Principal) {
	var b struct {
		Count              int
		Accepts, Warehouse string
		TTLMs              int64 `json:"ttlMs"`
	}
	if err := decode(r, &b, 1<<16); err != nil {
		writeErr(w, r, err)
		return
	}
	leases, stickers, err := s.c.LeaseBatch(r.Context(), p.Org, p.Subject, b.Count, s.accepts(r, p, b.Accepts), b.Warehouse, time.Duration(b.TTLMs)*time.Millisecond)
	if leases == nil {
		leases = []*coord.LeaseResult{}
	}
	if stickers == nil {
		stickers = []coord.StickerOut{}
	}
	reply(w, r, map[string]any{"leases": leases, "stickers": stickers}, err)
}
