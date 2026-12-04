package api

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"time"

	"packplace/internal/coord"
)

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

// createOrg — первичная настройка. Облако: токен начальной настройки
// (PACKPLACE_BOOTSTRAP_TOKEN). Локальный вариант: токен Pier, и только пока
// организации нет — вторую организацию в одну локальную базу не заводят.
func (s *Server) createOrg(w http.ResponseWriter, r *http.Request) {
	tok := bearer(r)
	if tok == "" {
		writeErr(w, r, coord.Err("auth.required"))
		return
	}
	switch {
	case tokenEq(tok, s.cfg.BootstrapToken):
	case tokenEq(tok, s.cfg.LocalToken):
		orgs, err := s.c.Store.ListOrgs(r.Context())
		if err != nil {
			writeErr(w, r, err)
			return
		}
		if len(orgs) > 0 {
			writeErr(w, r, coord.Err("auth.forbidden", "reason", "org.exists"))
			return
		}
	default:
		writeErr(w, r, coord.Err("auth.forbidden"))
		return
	}
	var b struct{ Name, INN, AdminName string }
	if err := decode(r, &b, 1<<16); err != nil {
		writeErr(w, r, err)
		return
	}
	out, err := s.c.CreateOrg(r.Context(), coord.NewOrg{Name: b.Name, INN: b.INN, AdminName: b.AdminName})
	reply(w, r, out, err)
}

func (s *Server) register(w http.ResponseWriter, r *http.Request) {
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	if !s.regLimit.allow(host) {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": map[string]any{"code": "rate.limited"}})
		return
	}
	var b struct{ Code, Name string }
	if err := decode(r, &b, 1<<16); err != nil {
		writeErr(w, r, err)
		return
	}
	res, err := s.c.Register(r.Context(), b.Code, b.Name)
	reply(w, r, res, err)
}

func (s *Server) patchOrg(w http.ResponseWriter, r *http.Request, p *Principal) {
	var b struct {
		Name          *string
		INN           *string
		Lang          *string
		Languages     []string
		DeferKizCheck *bool
		UrgentHours   *float64
		UrgentPolicy  *string
	}
	if err := decode(r, &b, 1<<16); err != nil {
		writeErr(w, r, err)
		return
	}
	// Проверка до записи: порог — число часов (0 = по умолчанию), политика — из двух значений.
	if b.UrgentHours != nil && (*b.UrgentHours < 0 || *b.UrgentHours > 24*30) {
		writeErr(w, r, bad("urgentHours"))
		return
	}
	if b.UrgentPolicy != nil && *b.UrgentPolicy != "warn" && *b.UrgentPolicy != "block" {
		writeErr(w, r, bad("urgentPolicy"))
		return
	}
	o, err := s.c.UpdateSettings(r.Context(), p.Org, func(o *coord.Org) {
		if b.Name != nil && *b.Name != "" {
			o.Name = *b.Name
		}
		if b.INN != nil {
			o.INN = *b.INN
		}
		if b.Lang != nil && *b.Lang != "" {
			o.Lang = *b.Lang
		}
		if len(b.Languages) > 0 {
			o.Settings.Languages = b.Languages
		}
		if b.DeferKizCheck != nil {
			o.Settings.DeferKizCheck = *b.DeferKizCheck
		}
		if b.UrgentHours != nil {
			o.Settings.UrgentHours = *b.UrgentHours
		}
		if b.UrgentPolicy != nil {
			o.Settings.UrgentPolicy = *b.UrgentPolicy
		}
	})
	if err != nil {
		writeErr(w, r, err)
		return
	}
	writeJSON(w, 200, coord.OrgPublic(o))
}

func (s *Server) issueToken(w http.ResponseWriter, r *http.Request, p *Principal) {
	var b struct{ Role, Name string }
	if err := decode(r, &b, 1<<16); err != nil {
		writeErr(w, r, err)
		return
	}
	tok, id, err := s.c.IssueToken(r.Context(), p.Org, b.Role, b.Name)
	reply(w, r, map[string]any{"token": tok, "userId": id, "role": b.Role}, err)
}

func (s *Server) returnRoutes() {
	ws := []string{rWS}
	s.route("POST /v1/returns", ws, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct{ Code, InstanceID string }
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		if b.Code == "" {
			writeErr(w, r, bad("code"))
			return
		}
		v, err := s.c.OpenReturn(r.Context(), p.Org, b.Code, p.Subject, b.InstanceID)
		reply(w, r, v, err)
	})
	s.route("POST /v1/returns/{id}/items", ws, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct{ Barcode, Op string }
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		if b.Barcode == "" {
			writeErr(w, r, bad("barcode"))
			return
		}
		v, err := s.c.ReturnItem(r.Context(), p.Org, r.PathValue("id"), b.Barcode, b.Op)
		reply(w, r, v, err)
	})
	s.route("POST /v1/returns/{id}/kiz", ws, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct{ KizID, CIS, GTIN, Raw, Op string }
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		if b.CIS == "" {
			writeErr(w, r, bad("cis"))
			return
		}
		v, err := s.c.ReturnKiz(r.Context(), p.Org, coord.ReturnKizReq{ReturnID: r.PathValue("id"), KizID: b.KizID, CIS: b.CIS, GTIN: b.GTIN, Raw: b.Raw, Op: b.Op})
		reply(w, r, v, err)
	})
	s.route("POST /v1/returns/{id}/condition", ws, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct{ Condition, Op string }
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		v, err := s.c.ReturnCondition(r.Context(), p.Org, r.PathValue("id"), b.Condition, b.Op)
		reply(w, r, v, err)
	})
	s.route("POST /v1/returns/{id}/close", ws, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		replyOK(w, r, s.c.CloseReturn(r.Context(), p.Org, r.PathValue("id")))
	})
	s.route("POST /v1/returns/{id}/resolve", consoleRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct {
			Index    int
			Decision string
		}
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		replyOK(w, r, s.c.ResolveReturn(r.Context(), p.Org, r.PathValue("id"), b.Index, b.Decision))
	})
}

func (s *Server) gismtRoutes() {
	s.route("GET /v1/documents", append(readRoles, rSigner), func(w http.ResponseWriter, r *http.Request, p *Principal) {
		ds, err := s.c.Documents(r.Context(), p.Org)
		reply(w, r, ds, err)
	})
	s.route("GET /v1/documents/{id}/content", []string{rSigner, rWS, rOwner, rAdmin, rSupervisor}, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		c, err := s.c.DocumentContent(r.Context(), p.Org, r.PathValue("id"))
		reply(w, r, map[string]any{"content": c}, err)
	})
	s.route("POST /v1/documents/{id}/sign", []string{rSigner}, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct{ Signature, Content string }
		if err := decode(r, &b, 4<<20); err != nil {
			writeErr(w, r, err)
			return
		}
		replyOK(w, r, s.c.SignDocument(r.Context(), p.Org, r.PathValue("id"), b.Signature, b.Content, p.Subject))
	})

	s.route("GET /v1/gismt/auth-key", []string{rSigner}, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		k, err := s.live.GismtAuthKey(r.Context(), p.Org)
		reply(w, r, k, err)
	})
	s.route("POST /v1/gismt/sign-in", []string{rSigner}, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct{ UUID, Signature string }
		if err := decode(r, &b, 1<<20); err != nil {
			writeErr(w, r, err)
			return
		}
		if b.UUID == "" || b.Signature == "" {
			writeErr(w, r, bad("signature"))
			return
		}
		exp, err := s.live.GismtSignIn(r.Context(), p.Org, b.UUID, b.Signature)
		if err == nil {
			s.c.KizTokenRenewed(p.Org)
			s.c.Hub.Wake(p.Org)
		}
		reply(w, r, map[string]any{"expiresAt": exp}, err)
	})
	s.route("GET /v1/gismt/status", anyRole, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		st, err := s.live.GismtStatus(r.Context(), p.Org, s.c.Status(p.Org).Kiz == "degraded")
		reply(w, r, st, err)
	})

	s.route("PUT /v1/integrations/wb", adminRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct {
			Enabled bool
			Token   string
		}
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		replyOK(w, r, s.live.SetWB(r.Context(), p.Org, b.Enabled, b.Token))
	})
	s.route("PUT /v1/integrations/ozon", adminRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct {
			Enabled          bool
			ClientID, APIKey string
		}
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		replyOK(w, r, s.live.SetOzon(r.Context(), p.Org, b.Enabled, b.ClientID, b.APIKey))
	})
	s.route("PUT /v1/integrations/ym", adminRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct {
			Enabled            bool
			CampaignID, APIKey string
		}
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		replyOK(w, r, s.live.SetYM(r.Context(), p.Org, b.Enabled, b.CampaignID, b.APIKey))
	})
	s.route("PUT /v1/integrations/gismt", adminRoles, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		var b struct{ Enabled, Sandbox bool }
		if err := decode(r, &b, 1<<16); err != nil {
			writeErr(w, r, err)
			return
		}
		replyOK(w, r, s.live.SetGismt(r.Context(), p.Org, b.Enabled, b.Sandbox))
	})
	s.route("GET /v1/integrations", anyRole, func(w http.ResponseWriter, r *http.Request, p *Principal) {
		v, err := s.live.Integrations(r.Context(), p.Org, s.c.Status(p.Org))
		reply(w, r, v, err)
	})
}

// events — SSE и опрос. Без параметра after — поток text/event-stream: свежее
// подключение начинается «с этого момента», повторное с Last-Event-ID получает
// пропущенное из таблицы events. С after — тот же поток одним JSON-массивом
// (в Pier запросы идут через epwa.net.fetch, где потокового SSE нет).
func (s *Server) events(w http.ResponseWriter, r *http.Request, p *Principal) {
	if a := r.URL.Query().Get("after"); a != "" || r.URL.Query().Has("after") {
		after, _ := strconv.ParseInt(a, 10, 64)
		evs, err := s.c.Events(r.Context(), p.Org, after, 500)
		out := []map[string]any{}
		for _, e := range evs {
			out = append(out, map[string]any{"id": e.Seq, "type": e.Type, "data": json.RawMessage(e.Data)})
		}
		reply(w, r, out, err)
		return
	}
	fl, ok := w.(http.Flusher)
	if !ok {
		writeErr(w, r, fmt.Errorf("нет Flusher"))
		return
	}
	rc := http.NewResponseController(w)
	_ = rc.SetWriteDeadline(time.Time{})
	var last int64
	if h := r.Header.Get("Last-Event-ID"); h != "" {
		last, _ = strconv.ParseInt(h, 10, 64)
	} else {
		seq, err := s.c.EventSeq(r.Context(), p.Org)
		if err != nil {
			writeErr(w, r, err)
			return
		}
		last = seq
	}
	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-cache")
	h.Set("X-Accel-Buffering", "no") // прокси не должен копить поток
	w.WriteHeader(200)
	fmt.Fprint(w, "retry: 3000\n\n")
	fl.Flush()
	wake, cancel := s.c.Hub.Subscribe(p.Org)
	defer cancel()
	poll := time.NewTicker(2 * time.Second)
	defer poll.Stop()
	beat := time.NewTicker(15 * time.Second)
	defer beat.Stop()
	for {
		evs, err := s.c.Events(r.Context(), p.Org, last, 100)
		if err != nil {
			return
		}
		for _, e := range evs {
			fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", e.Seq, e.Type, e.Data)
			last = e.Seq
		}
		if len(evs) > 0 {
			fl.Flush()
			if len(evs) == 100 {
				continue
			}
		}
		select {
		case <-r.Context().Done():
			return
		case <-wake:
		case <-poll.C:
		case <-beat.C:
			fmt.Fprint(w, ": ping\n\n")
			fl.Flush()
		}
	}
}
