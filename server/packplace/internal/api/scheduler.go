package api

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"packplace/internal/coord"
	"packplace/internal/market"
)

// Scheduler — фоновая работа: уборка истёкших аренд, опрос площадок с
// учётом лимитов, проход очереди внешних действий, предупреждение об
// истечении токена ГИС МТ, уборка старых событий.
type Scheduler struct {
	C        *coord.Coordinator
	Live     *market.Live
	Interval time.Duration // опрос площадок (по умолчанию 30 с)
	Tick     time.Duration // шаг планировщика (по умолчанию 5 с)

	mu    sync.Mutex
	state map[string]*orgSched
	prune time.Time
}

type orgSched struct {
	next    time.Time
	backoff time.Duration
	running bool
}

func (s *Scheduler) Run(ctx context.Context) {
	if s.Interval == 0 {
		s.Interval = 30 * time.Second
	}
	if s.Tick == 0 {
		s.Tick = 5 * time.Second
	}
	s.state = map[string]*orgSched{}
	t := time.NewTicker(s.Tick)
	defer t.Stop()
	for {
		s.step(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (s *Scheduler) step(ctx context.Context) {
	orgs, err := s.C.Store.ListOrgs(ctx)
	if err != nil {
		slog.Error("планировщик: список организаций", "err", err)
		return
	}
	for _, org := range orgs {
		org := org
		if n, err := s.C.ExpireLeases(ctx, org); err != nil {
			slog.Error("уборка аренд", "org", org, "err", err)
		} else if n > 0 {
			slog.Info("истекли аренды", "org", org, "n", n)
		}
		if s.Live != nil {
			if err := s.Live.WarnExpiring(ctx, org); err != nil {
				slog.Error("gismt.expiring", "org", org, "err", err)
			}
		}
		s.mu.Lock()
		st := s.state[org]
		if st == nil {
			st = &orgSched{}
			s.state[org] = st
		}
		due := !st.running && !time.Now().Before(st.next)
		if due {
			st.running = true
		}
		s.mu.Unlock()
		if !due {
			continue
		}
		go func() {
			err := s.C.SyncOrg(ctx, org)
			s.mu.Lock()
			defer s.mu.Unlock()
			st.running = false
			if err != nil {
				// Лимиты и сбои площадок: интервал растёт вдвое до 5 минут, успех возвращает обычный.
				if st.backoff == 0 {
					st.backoff = s.Interval
				}
				st.backoff = min(st.backoff*2, 5*time.Minute)
				st.next = time.Now().Add(st.backoff)
				slog.Warn("опрос площадок", "org", org, "err", err, "повтор через", st.backoff)
				return
			}
			st.backoff = 0
			st.next = time.Now().Add(s.Interval)
		}()
	}
	if time.Since(s.prune) > time.Hour {
		s.prune = time.Now()
		cutoff := s.C.Now() - 24*3600*1000
		for _, org := range orgs {
			if err := s.C.Store.Update(ctx, org, func(tx coord.Tx) error { return tx.Prune(cutoff) }); err != nil {
				slog.Error("уборка событий", "org", org, "err", err)
			}
		}
	}
}
