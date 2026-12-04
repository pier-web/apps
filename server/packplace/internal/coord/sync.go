package coord

import (
	"context"
	"sort"
	"sync"
)

func (c *Coordinator) orgLock(org string) *sync.Mutex {
	c.mu.Lock()
	defer c.mu.Unlock()
	m := c.syncing[org]
	if m == nil {
		m = &sync.Mutex{}
		c.syncing[org] = m
	}
	return m
}

// SyncOrg — опрос площадок организации: новые задания, стикеры заранее (печать
// за 300 мс без скачивания), отмены; затем проход очереди внешних действий.
func (c *Coordinator) SyncOrg(ctx context.Context, org string) error {
	lock := c.orgLock(org)
	lock.Lock()
	defer lock.Unlock()
	mps, err := c.Prov.Marketplaces(ctx, org)
	if err != nil {
		return err
	}
	ids := make([]string, 0, len(mps))
	for id := range mps {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	var firstErr error
	for _, id := range ids {
		if err := c.syncOne(ctx, org, id, mps[id]); err != nil {
			c.setStatus(org, func(s *OrgStatus) {
				s.Integrations[id] = "degraded"
				code := err.Error()
				if ae, ok := err.(*AdapterError); ok {
					code = ae.Code
				}
				s.LastError = map[string]string{"integration": id, "code": code}
			})
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		c.setStatus(org, func(s *OrgStatus) { s.Integrations[id] = "online" })
	}
	c.setStatus(org, func(s *OrgStatus) { s.LastSync = c.Now() })
	if _, err := c.RunOutbox(ctx, org); err != nil && firstErr == nil {
		firstErr = err
	}
	if err := c.RecheckDeferred(ctx, org); err != nil && firstErr == nil {
		firstErr = err
	}
	return firstErr
}

func (c *Coordinator) syncOne(ctx context.Context, org, id string, mp Marketplace) error {
	fresh, err := mp.FetchNewOrders(ctx)
	if err != nil {
		return err
	}
	if err := c.update(ctx, org, func(tx Tx) error {
		for _, ext := range fresh {
			key := id + ":" + ext.ExternalID
			for _, p := range ext.Products {
				bc, _ := p["barcode"].(string)
				old, err := tx.Product(bc)
				if err != nil {
					return err
				}
				merged := Product{}
				for k, v := range old {
					merged[k] = v
				}
				for k, v := range p {
					merged[k] = v
				}
				if err := tx.PutProduct(bc, merged); err != nil {
					return err
				}
			}
			if o, err := tx.Order(key); err != nil {
				return err
			} else if o != nil {
				continue
			}
			if err := tx.PutOrder(&Order{
				ID: key, Marketplace: id, ExternalID: ext.ExternalID, CreatedAt: ext.CreatedAt, ShipBy: NStr(ext.ShipBy),
				Warehouse: NStr(ext.Warehouse), Items: ext.Items, Status: "new", Units: []Unit{}, Ops: []string{},
			}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return err
	}
	var need, active []*Order
	if err := c.Store.View(ctx, org, func(tx Tx) error {
		ns, err := tx.OrdersByStatus("new", "leased")
		if err != nil {
			return err
		}
		for _, o := range ns {
			if o.Marketplace == id && o.Sticker == nil {
				need = append(need, o)
			}
		}
		as, err := tx.OrdersByStatus("new", "leased", "review", "assembled", "in_supply")
		for _, o := range as {
			if o.Marketplace == id {
				active = append(active, o)
			}
		}
		return err
	}); err != nil {
		return err
	}
	if len(need) > 0 {
		stickers, err := mp.FetchStickers(ctx, need)
		if err != nil {
			return err
		}
		if err := c.update(ctx, org, func(tx Tx) error {
			for _, st := range stickers {
				o, err := tx.Order(id + ":" + st.ExternalID)
				if err != nil {
					return err
				}
				if o == nil {
					continue
				}
				if st.Version == 0 {
					st.Version = 1
				}
				if err := tx.PutSticker(o.ID, st); err != nil {
					return err
				}
				o.Sticker = &StickerRef{Code: st.Code, Format: st.Format, Version: st.Version}
				if err := tx.PutOrder(o); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return err
		}
	}
	if len(active) > 0 {
		sts, err := mp.OrderStatuses(ctx, active)
		if err != nil {
			return err
		}
		for _, st := range sts {
			if st.Cancelled {
				if _, err := c.CancelOrder(ctx, org, id+":"+st.ExternalID); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// RecheckDeferred повторяет отложенные проверки КИЗ (организация включила
// отсрочку, пока ГИС МТ был недоступен): после этого заказ можно поставить в поставку.
func (c *Coordinator) RecheckDeferred(ctx context.Context, org string) error {
	var list []*Marking
	if err := c.Store.View(ctx, org, func(tx Tx) (err error) { list, err = tx.MarkingDeferred(); return }); err != nil || len(list) == 0 {
		return err
	}
	for _, m := range list {
		chk, err := c.checkKiz(ctx, org, m.CIS, m.Raw)
		if err != nil {
			return nil // ГИС МТ всё ещё недоступен — в следующий раз
		}
		if err := c.update(ctx, org, func(tx Tx) error {
			cur, err := tx.Marking(m.ID)
			if err != nil || cur == nil || cur.Check != "deferred" {
				return err
			}
			if err := tx.PutKizCheck(cur.CIS, *chk, c.Now()); err != nil {
				return err
			}
			if chk.Status == "ok" {
				cur.Check = "ok"
				return tx.PutMarking(cur)
			}
			cur.Status, cur.Reason, cur.Check = "quarantine", chk.Status, ""
			if err := tx.PutMarking(cur); err != nil {
				return err
			}
			if o, err := tx.Order(cur.OrderID); err != nil || o == nil || o.Status == "cancelled" {
				return err
			} else {
				o.Review = &Review{Reason: "kiz." + chk.Status, At: c.Now()}
				return tx.PutOrder(o)
			}
		}); err != nil {
			return err
		}
	}
	return nil
}
