package coord

import (
	"context"
	"sort"
)

func (c *Coordinator) enqueue(tx Tx, key, typ string, in TaskInput) error {
	if t, err := tx.Task(key); err != nil || t != nil {
		return err // ключ идемпотентности
	}
	return tx.PutTask(&Task{Key: key, Type: typ, Input: in, Status: "pending", NextAt: c.Now(), CreatedAt: c.Now(), UpdatedAt: c.Now()})
}

func (c *Coordinator) finishTask(ctx context.Context, org, key, st, code string) error {
	return c.update(ctx, org, func(tx Tx) error {
		t, err := tx.Task(key)
		if err != nil || t == nil {
			return err
		}
		t.Status = st
		t.Code = code
		// Экспоненциальная задержка с потолком; после 8 попыток — к старшему.
		delay := int64(1000) << uint(min(t.Attempts, 30))
		if delay > OutboxMaxDelay.Milliseconds() {
			delay = OutboxMaxDelay.Milliseconds()
		}
		t.NextAt = c.Now() + delay
		t.UpdatedAt = c.Now()
		if t.Attempts >= OutboxMaxAttempts && st != "completed" {
			t.NeedsSupervisor = true
		}
		return tx.PutTask(t)
	})
}

// RunOutbox — один проход очереди внешних действий. executing фиксируется до
// вызова; оборванное аварией executing превращается в unknown, и такая задача
// сначала сверяется (reconcile), а не повторяется. Возвращает число
// незавершённых задач.
func (c *Coordinator) RunOutbox(ctx context.Context, org string) (int, error) {
	mps, err := c.Prov.Marketplaces(ctx, org)
	if err != nil {
		return 0, err
	}
	var stale bool
	var due []*Task
	err = c.Store.View(ctx, org, func(tx Tx) error {
		ts, err := tx.Tasks("executing", "pending", "failed", "unknown")
		for _, t := range ts {
			if t.Status == "executing" && c.Now()-t.UpdatedAt >= ExecutingStale.Milliseconds() {
				stale = true
			}
		}
		return err
	})
	if err != nil {
		return 0, err
	}
	if stale {
		if err := c.update(ctx, org, func(tx Tx) error {
			ts, err := tx.Tasks("executing")
			for _, t := range ts {
				if c.Now()-t.UpdatedAt >= ExecutingStale.Milliseconds() {
					t.Status = "unknown"
					t.UpdatedAt = c.Now()
					if err := tx.PutTask(t); err != nil {
						return err
					}
				}
			}
			return err
		}); err != nil {
			return 0, err
		}
	}
	err = c.Store.View(ctx, org, func(tx Tx) error {
		ts, err := tx.Tasks("pending", "failed", "unknown")
		for _, t := range ts {
			if t.NextAt <= c.Now() {
				due = append(due, t)
			}
		}
		return err
	})
	if err != nil {
		return 0, err
	}
	sort.SliceStable(due, func(i, j int) bool { return due[i].CreatedAt < due[j].CreatedAt })
	for _, task := range due {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		var ref TaskRef
		mpID := ""
		if err := c.Store.View(ctx, org, func(tx Tx) error {
			if task.Input.OrderID != "" {
				o, err := tx.Order(task.Input.OrderID)
				if err != nil {
					return err
				}
				if o != nil {
					v, err := c.orderView(tx, o)
					if err != nil {
						return err
					}
					ref.Order = &v
					mpID = o.Marketplace
				}
			}
			if task.Input.SupplyID != "" {
				s, err := tx.Supply(task.Input.SupplyID)
				if err != nil {
					return err
				}
				ref.Supply = s
				if s != nil {
					mpID = s.Marketplace
				}
			}
			return nil
		}); err != nil {
			return 0, err
		}
		if task.Type == "gismt.sendDocument" {
			if err := c.runDocumentTask(ctx, org, task); err != nil {
				return 0, err
			}
			continue
		}
		mp := mps[mpID]
		if mp == nil {
			if err := c.update(ctx, org, func(tx Tx) error {
				t, err := tx.Task(task.Key)
				if err != nil || t == nil {
					return err
				}
				t.Status, t.Note, t.UpdatedAt = "completed", "no-integration", c.Now()
				return tx.PutTask(t)
			}); err != nil {
				return 0, err
			}
			continue
		}
		if task.Status == "unknown" {
			if rc, ok := mp.(Reconciler); ok {
				outcome, err := rc.Reconcile(ctx, task.Type, task.Input, ref)
				if err != nil {
					outcome = "unknown"
				}
				if outcome == "completed" {
					if err := c.finishTask(ctx, org, task.Key, "completed", ""); err != nil {
						return 0, err
					}
					continue
				}
				if outcome == "unknown" {
					if err := c.finishTask(ctx, org, task.Key, "unknown", "reconcile.unknown"); err != nil {
						return 0, err
					}
					continue
				}
			}
		}
		// Захват: пока мы ходили за заказом, задачу мог взять другой экземпляр сервера.
		claimed := false
		if err := c.update(ctx, org, func(tx Tx) error {
			claimed = false
			t, err := tx.Task(task.Key)
			if err != nil || t == nil || t.Status == "executing" || t.Status == "completed" || t.NextAt > c.Now() {
				return err
			}
			t.Status = "executing"
			t.Attempts++
			t.UpdatedAt = c.Now()
			claimed = true
			return tx.PutTask(t)
		}); err != nil {
			return 0, err
		}
		if !claimed {
			continue
		}
		result, perr := mp.Perform(ctx, task.Type, task.Input, ref)
		if perr == nil {
			if err := c.update(ctx, org, func(tx Tx) error {
				t, err := tx.Task(task.Key)
				if err != nil || t == nil {
					return err
				}
				t.Status, t.Result, t.UpdatedAt = "completed", result, c.Now()
				if task.Type == "mp.createSupply" && task.Input.SupplyID != "" {
					if ext, _ := result["externalId"].(string); ext != "" {
						s, err := tx.Supply(task.Input.SupplyID)
						if err != nil {
							return err
						}
						if s != nil {
							s.ExternalID = ext
							if err := tx.PutSupply(s); err != nil {
								return err
							}
						}
					}
				}
				return tx.PutTask(t)
			}); err != nil {
				return 0, err
			}
			c.setStatus(org, func(s *OrgStatus) { s.Integrations[mp.ID()] = "online" })
			continue
		}
		c.setStatus(org, func(s *OrgStatus) { s.Integrations[mp.ID()] = "degraded" })
		code, definite := perr.Error(), false
		if ae, ok := perr.(*AdapterError); ok {
			code, definite = ae.Code, ae.Definite
		}
		st := "unknown"
		if definite {
			st = "failed"
		}
		if err := c.finishTask(ctx, org, task.Key, st, code); err != nil {
			return 0, err
		}
	}
	n := 0
	err = c.Store.View(ctx, org, func(tx Tx) error {
		ts, err := tx.Tasks("pending", "failed", "unknown", "executing")
		n = len(ts)
		return err
	})
	return n, err
}
