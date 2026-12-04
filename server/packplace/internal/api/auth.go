package api

import (
	"context"
	"crypto/subtle"
	"net/http"
	"strings"
	"sync"
	"time"

	"packplace/internal/coord"
)

type Principal struct {
	Org     string
	Role    string
	Subject string // id места или человека
}

type ctxKey struct{}

func principalOf(r *http.Request) *Principal { return r.Context().Value(ctxKey{}).(*Principal) }

const (
	rWS         = "workstation"
	rOwner      = "owner"
	rAdmin      = "admin"
	rSupervisor = "supervisor"
	rAuditor    = "auditor"
	rSigner     = "signer"
)

var (
	adminRoles   = []string{rOwner, rAdmin}
	consoleRoles = []string{rWS, rOwner, rAdmin, rSupervisor}
	readRoles    = []string{rWS, rOwner, rAdmin, rSupervisor, rAuditor}
	anyRole      = []string{rWS, rOwner, rAdmin, rSupervisor, rAuditor, rSigner}
)

func bearer(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if len(h) > 7 && strings.EqualFold(h[:7], "bearer ") {
		return strings.TrimSpace(h[7:])
	}
	return ""
}

func tokenEq(a, b string) bool {
	return a != "" && b != "" && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// auth проверяет токен и роль. Организация берётся только из токена: в теле
// запроса её нет и быть не может (API.md, «Общее»).
func (s *Server) auth(roles []string, h func(http.ResponseWriter, *http.Request, *Principal)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		tok := bearer(r)
		if tok == "" {
			writeErr(w, r, coord.Err("auth.required"))
			return
		}
		var p *Principal
		if s.cfg.LocalToken != "" && tokenEq(tok, s.cfg.LocalToken) {
			// Токен Pier в локальном варианте — администратор единственной организации.
			orgs, err := s.c.Store.ListOrgs(r.Context())
			if err != nil {
				writeErr(w, r, err)
				return
			}
			if len(orgs) == 0 {
				writeErr(w, r, coord.Err("auth.forbidden", "reason", "org.notCreated"))
				return
			}
			p = &Principal{Org: orgs[0], Role: rOwner, Subject: "local"}
		} else {
			ti, err := s.c.Store.ResolveToken(r.Context(), coord.HashToken(tok))
			if err != nil {
				writeErr(w, r, err)
				return
			}
			if ti == nil {
				writeErr(w, r, coord.Err("auth.required"))
				return
			}
			if ti.Revoked {
				writeErr(w, r, coord.Err("workstation.revoked"))
				return
			}
			p = &Principal{Org: ti.Org, Role: ti.Role, Subject: ti.Subject}
		}
		if !has(roles, p.Role) {
			writeErr(w, r, coord.Err("auth.forbidden", "role", p.Role))
			return
		}
		if p.Role == rWS {
			ws, err := s.c.Workstation(r.Context(), p.Org, p.Subject)
			if err != nil {
				writeErr(w, r, err)
				return
			}
			if ws == nil || ws.Revoked {
				writeErr(w, r, coord.Err("workstation.revoked"))
				return
			}
			s.touch(r.Context(), p)
		}
		h(w, r.WithContext(context.WithValue(r.Context(), ctxKey{}, p)), p)
	}
}

func has(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// touch обновляет lastSeen не чаще раза в 30 секунд на место.
func (s *Server) touch(ctx context.Context, p *Principal) {
	key := p.Org + "/" + p.Subject
	now := time.Now()
	s.mu.Lock()
	last := s.seen[key]
	if now.Sub(last) < 30*time.Second {
		s.mu.Unlock()
		return
	}
	s.seen[key] = now
	s.mu.Unlock()
	_ = s.c.Store.TouchWorkstation(ctx, p.Org, p.Subject, s.c.Now())
}

// ipLimiter — скользящее окно по адресу: код регистрации (6 цифр) нельзя перебирать.
type ipLimiter struct {
	mu   sync.Mutex
	hits map[string][]time.Time
	max  int
	per  time.Duration
}

func newIPLimiter(max int, per time.Duration) *ipLimiter {
	return &ipLimiter{hits: map[string][]time.Time{}, max: max, per: per}
}

func (l *ipLimiter) allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	var keep []time.Time
	for _, t := range l.hits[key] {
		if now.Sub(t) < l.per {
			keep = append(keep, t)
		}
	}
	if len(keep) >= l.max {
		l.hits[key] = keep
		return false
	}
	l.hits[key] = append(keep, now)
	return true
}
