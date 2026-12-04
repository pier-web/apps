package coord

import "context"

// CreateSupply — поставка собирает готовые заказы площадки (ТЗ 6.6).
func (c *Coordinator) CreateSupply(ctx context.Context, org, marketplace string) (*Supply, error) {
	var out *Supply
	err := c.update(ctx, org, func(tx Tx) error {
		if open, err := tx.OpenSupply(marketplace); err != nil {
			return err
		} else if open != nil {
			out = open
			return nil
		}
		s := &Supply{ID: ULID(c.Now()), Marketplace: marketplace, Status: "open", CreatedAt: c.Now(), Orders: []string{}, Scanned: []string{}}
		orders, err := tx.OrdersByStatus("assembled")
		if err != nil {
			return err
		}
		for _, o := range orders {
			if o.Marketplace == marketplace && o.SupplyID == "" {
				o.SupplyID = s.ID
				o.Status = "in_supply"
				s.Orders = append(s.Orders, o.ID)
				if err := tx.PutOrder(o); err != nil {
					return err
				}
			}
		}
		if err := tx.PutSupply(s); err != nil {
			return err
		}
		if err := c.enqueue(tx, "supply:"+s.ID+":create", "mp.createSupply", TaskInput{SupplyID: s.ID}); err != nil {
			return err
		}
		for _, id := range s.Orders {
			if err := c.enqueue(tx, "supply:"+s.ID+":add:"+id, "mp.addToSupply", TaskInput{SupplyID: s.ID, OrderID: id}); err != nil {
				return err
			}
		}
		out = s
		return nil
	})
	return out, err
}

type ScanResult struct {
	OrderID string `json:"orderId"`
	Scanned int    `json:"scanned"`
	Total   int    `json:"total"`
}

// ScanForSupply — погрузка: скан стикера каждого заказа поставки.
func (c *Coordinator) ScanForSupply(ctx context.Context, org, supplyID, code string) (*ScanResult, error) {
	var out *ScanResult
	err := c.update(ctx, org, func(tx Tx) error {
		s, err := tx.Supply(supplyID)
		if err != nil {
			return err
		}
		if s == nil || s.Status != "open" {
			return Err("supply.notOpen")
		}
		var found *Order
		for _, id := range s.Orders {
			o, err := tx.Order(id)
			if err != nil {
				return err
			}
			if o != nil && o.Sticker != nil && o.Sticker.Code == code {
				found = o
				break
			}
		}
		if found == nil {
			return Err("supply.notInSupply", "code", code)
		}
		if found.Status == "cancelled" {
			return Err("order.cancelled")
		}
		if contains(s.Scanned, found.ID) {
			return Err("supply.alreadyScanned", "order", found.ExternalID)
		}
		s.Scanned = append(s.Scanned, found.ID)
		out = &ScanResult{found.ID, len(s.Scanned), len(s.Orders)}
		return tx.PutSupply(s)
	})
	return out, err
}

// CloseSupply — закрытие только когда отсканирован каждый заказ и все КИЗ проверены.
func (c *Coordinator) CloseSupply(ctx context.Context, org, supplyID string) (*Supply, error) {
	var out *Supply
	err := c.update(ctx, org, func(tx Tx) error {
		s, err := tx.Supply(supplyID)
		if err != nil {
			return err
		}
		if s == nil || s.Status != "open" {
			return Err("supply.notOpen")
		}
		var live []*Order
		for _, id := range s.Orders {
			o, err := tx.Order(id)
			if err != nil {
				return err
			}
			if o != nil && o.Status != "cancelled" {
				live = append(live, o)
			}
		}
		missing := 0
		for _, o := range live {
			if !contains(s.Scanned, o.ID) {
				missing++
			}
		}
		if missing > 0 {
			return Err("supply.notAllScanned", "missing", missing)
		}
		deferred := 0
		for _, o := range live {
			for _, u := range o.Units {
				if u.KizID == "" {
					continue
				}
				if m, err := tx.Marking(u.KizID); err != nil {
					return err
				} else if m != nil && m.Check == "deferred" {
					deferred++
					break
				}
			}
		}
		if deferred > 0 {
			return Err("supply.kizNotChecked", "count", deferred)
		}
		s.Status = "closed"
		s.ClosedAt = c.Now()
		for _, o := range live {
			o.Status = "shipped"
			if err := tx.PutOrder(o); err != nil {
				return err
			}
		}
		if err := tx.PutSupply(s); err != nil {
			return err
		}
		out = s
		return c.enqueue(tx, "supply:"+s.ID+":deliver", "mp.closeSupply", TaskInput{SupplyID: s.ID})
	})
	return out, err
}
