package coord

import (
	"bytes"
	"context"
	"encoding/json"
)

// Возвраты (ТЗ 6.7) и документы ГИС МТ (ТЗ 6.5): порт openReturn … resolveReturn,
// signDocument и runDocumentTask из coordinator.js.

func (c *Coordinator) returnView(tx Tx, r *Return) (*ReturnView, error) {
	o, err := tx.Order(r.OrderID)
	if err != nil {
		return nil, err
	}
	v := &ReturnView{ReturnID: r.ID, OrderID: r.OrderID, Status: r.Status, Items: []ReturnItemView{}, Expected: []ExpectedView{}}
	if o != nil {
		v.ExternalID, v.Marketplace = o.ExternalID, o.Marketplace
		for _, it := range o.Items {
			p, err := tx.Product(it.Barcode)
			if err != nil {
				return nil, err
			}
			v.Expected = append(v.Expected, ExpectedView{it.Barcode, it.Qty, p})
		}
	}
	for _, it := range r.Items {
		p, err := tx.Product(it.Barcode)
		if err != nil {
			return nil, err
		}
		v.Items = append(v.Items, ReturnItemView{Barcode: it.Barcode, InOrder: it.InOrder, CIS: it.CIS, KizID: it.KizID, KizMatches: it.KizMatches,
			Condition: it.Condition, Decision: it.Decision, DecidedAt: it.DecidedAt, DocumentID: it.DocumentID, Product: p})
		if it.Condition == "" {
			v.NeedsCondition = true
			if p != nil && p.Marked() && it.CIS == "" {
				v.NeedsKiz = true
			}
		}
	}
	return v, nil
}

func (c *Coordinator) openReturnTx(tx Tx, id string) (*Return, error) {
	r, err := tx.Return(id)
	if err != nil {
		return nil, err
	}
	if r == nil || r.Status != "open" {
		return nil, Err("return.notOpen")
	}
	return r, nil
}

// OpenReturn: скан стикера возвращённого отправления → открытый возврат по исходному заказу.
func (c *Coordinator) OpenReturn(ctx context.Context, org, code, workstation, instanceID string) (*ReturnView, error) {
	var out *ReturnView
	err := c.update(ctx, org, func(tx Tx) error {
		if ex, err := tx.OpenReturnByInstance(instanceID); err != nil {
			return err
		} else if ex != nil && instanceID != "" {
			out, err = c.returnView(tx, ex)
			return err
		}
		o, err := tx.OrderByStickerCode(code)
		if err != nil {
			return err
		}
		if o == nil {
			return Err("return.unknownParcel", "code", code)
		}
		switch o.Status {
		case "assembled", "in_supply", "shipped", "cancelled":
		default:
			return Err("return.notShipped")
		}
		r := &Return{ID: ULID(c.Now()), OrderID: o.ID, Workstation: workstation, InstanceID: instanceID, Status: "open", Items: []ReturnItem{}, At: c.Now(), Ops: []string{}}
		if err := tx.PutReturn(r); err != nil {
			return err
		}
		out, err = c.returnView(tx, r)
		return err
	})
	return out, err
}

// ReturnItem принимает товар; чужой (не из заказа) — с пометкой inOrder=false.
func (c *Coordinator) ReturnItem(ctx context.Context, org, id, barcode, op string) (*ReturnView, error) {
	var out *ReturnView
	err := c.update(ctx, org, func(tx Tx) error {
		r, err := c.openReturnTx(tx, id)
		if err != nil {
			return err
		}
		if op != "" && contains(r.Ops, op) {
			out, err = c.returnView(tx, r)
			return err
		}
		o, err := tx.Order(r.OrderID)
		if err != nil {
			return err
		}
		in := false
		if o != nil {
			for _, it := range o.Items {
				in = in || it.Barcode == barcode
			}
		}
		r.Items = append(r.Items, ReturnItem{Barcode: barcode, InOrder: in})
		if op != "" {
			r.Ops = append(r.Ops, op)
		}
		if err := tx.PutReturn(r); err != nil {
			return err
		}
		out, err = c.returnView(tx, r)
		return err
	})
	return out, err
}

type ReturnKizReq struct{ ReturnID, KizID, CIS, GTIN, Raw, Op string }

// ReturnKiz: тот ли код уходил в этом заказе — подменённый экземпляр получает пометку kizMatches=false.
func (c *Coordinator) ReturnKiz(ctx context.Context, org string, q ReturnKizReq) (*ReturnView, error) {
	var out *ReturnView
	err := c.update(ctx, org, func(tx Tx) error {
		r, err := c.openReturnTx(tx, q.ReturnID)
		if err != nil {
			return err
		}
		if q.Op != "" && contains(r.Ops, q.Op) {
			out, err = c.returnView(tx, r)
			return err
		}
		idx := -1
		for i, it := range r.Items {
			if it.CIS == "" && it.Condition == "" {
				idx = i
				break
			}
		}
		if idx < 0 {
			return Err("kiz.notExpected")
		}
		p, err := tx.Product(r.Items[idx].Barcode)
		if err != nil {
			return err
		}
		if p.GTIN() != q.GTIN {
			return Err("kiz.wrongGtin", "expected", p.GTIN(), "got", q.GTIN)
		}
		o, err := tx.Order(r.OrderID)
		if err != nil {
			return err
		}
		shipped := false
		if o != nil {
			for _, u := range o.Units {
				if u.KizID == "" {
					continue
				}
				m, err := tx.Marking(u.KizID)
				if err != nil {
					return err
				}
				shipped = shipped || (m != nil && m.CIS == q.CIS)
			}
		}
		it := &r.Items[idx]
		it.CIS, it.KizID, it.KizMatches, it.Raw = NStr(q.CIS), NStr(q.KizID), &shipped, q.Raw
		if q.Op != "" {
			r.Ops = append(r.Ops, q.Op)
		}
		if err := tx.PutReturn(r); err != nil {
			return err
		}
		out, err = c.returnView(tx, r)
		return err
	})
	return out, err
}

// ReturnCondition — состояние товара; когда оценены все позиции, возврат уходит
// в карантин до решения старшего.
func (c *Coordinator) ReturnCondition(ctx context.Context, org, id, condition, op string) (*ReturnView, error) {
	switch condition {
	case "good", "defect", "wrongItem":
	default:
		return nil, Err("request.invalid", "field", "condition")
	}
	var out *ReturnView
	err := c.update(ctx, org, func(tx Tx) error {
		r, err := c.openReturnTx(tx, id)
		if err != nil {
			return err
		}
		if op != "" && contains(r.Ops, op) {
			out, err = c.returnView(tx, r)
			return err
		}
		idx := -1
		for i, it := range r.Items {
			if it.Condition == "" {
				idx = i
				break
			}
		}
		if idx < 0 {
			return Err("return.nothingToAssess")
		}
		r.Items[idx].Condition = NStr(condition)
		if op != "" {
			r.Ops = append(r.Ops, op)
		}
		all := true
		for _, it := range r.Items {
			all = all && it.Condition != ""
		}
		if all {
			r.Status = "quarantine"
		}
		if err := tx.PutReturn(r); err != nil {
			return err
		}
		out, err = c.returnView(tx, r)
		return err
	})
	return out, err
}

func (c *Coordinator) CloseReturn(ctx context.Context, org, id string) error {
	return c.update(ctx, org, func(tx Tx) error {
		r, err := tx.Return(id)
		if err != nil || r == nil || r.Status != "open" {
			return err
		}
		r.Status = "empty"
		if len(r.Items) > 0 {
			r.Status = "quarantine"
		}
		return tx.PutReturn(r)
	})
}

func (c *Coordinator) Return(ctx context.Context, org, id string) (*ReturnView, error) {
	var v *ReturnView
	err := c.Store.View(ctx, org, func(tx Tx) error {
		r, err := tx.Return(id)
		if err != nil || r == nil {
			return err
		}
		v, err = c.returnView(tx, r)
		return err
	})
	return v, err
}

// ResolveReturn — решение старшего по позиции. Возврат в оборот — только годный
// товар с проверенным КИЗ (статус и владелец в ГИС МТ); для маркированного
// создаётся документ «Возврат в оборот» в очередь подписанта.
func (c *Coordinator) ResolveReturn(ctx context.Context, org, id string, index int, decision string) error {
	if decision != "restock" && decision != "writeOff" {
		return Err("request.invalid", "field", "decision")
	}
	var item *ReturnItem
	if err := c.Store.View(ctx, org, func(tx Tx) error {
		r, err := tx.Return(id)
		if err != nil {
			return err
		}
		if r != nil && index >= 0 && index < len(r.Items) {
			cp := r.Items[index]
			item = &cp
		}
		return nil
	}); err != nil {
		return err
	}
	if item == nil {
		return Err("return.unknown")
	}
	if decision == "restock" {
		if item.Condition != "good" {
			return Err("return.notGood")
		}
		if item.CIS != "" {
			chk, err := c.checkKiz(ctx, org, string(item.CIS), item.Raw)
			if err != nil {
				return err
			}
			// Проданный код может быть «выбывшим» — для возврата годится и он, а чужой — нет.
			if chk.Status == "foreignOwner" {
				return Err("kiz.foreignOwner")
			}
		}
	}
	return c.update(ctx, org, func(tx Tx) error {
		r, err := tx.Return(id)
		if err != nil || r == nil || index >= len(r.Items) {
			return err
		}
		it := &r.Items[index]
		it.Decision, it.DecidedAt = decision, c.Now()
		if decision == "restock" && it.CIS != "" {
			o, err := tx.Order(r.OrderID)
			if err != nil {
				return err
			}
			ext := ""
			if o != nil {
				ext = o.ExternalID
			}
			doc := &Document{ID: ULID(c.Now()), Type: "LP_RETURN", Status: "draft", CreatedAt: c.Now(), ReturnID: id, CIS: []string{string(it.CIS)},
				Title: DocTitle{Code: "doc.LP_RETURN", Params: map[string]any{"order": ext}}}
			if err := tx.PutDocument(doc); err != nil {
				return err
			}
			it.DocumentID = doc.ID
		}
		all := true
		for _, x := range r.Items {
			all = all && x.Decision != ""
		}
		if all {
			r.Status = "resolved"
		}
		return tx.PutReturn(r)
	})
}

// ---------- документы ----------

func (c *Coordinator) Documents(ctx context.Context, org string) ([]*Document, error) {
	var ds []*Document
	err := c.Store.View(ctx, org, func(tx Tx) (err error) { ds, err = tx.Documents(); return })
	for _, d := range ds {
		d.Signature, d.Content = "", ""
	}
	if ds == nil {
		ds = []*Document{}
	}
	return ds, err
}

func jsEncode(v any) string {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false) // JSON.stringify не экранирует <, > и &
	_ = enc.Encode(v)
	return string(bytes.TrimRight(b.Bytes(), "\n"))
}

func documentContent(inn string, d *Document) string {
	if d.Type == "LP_RETURN" {
		type product struct {
			Ki   string `json:"ki"`
			Paid bool   `json:"paid"`
		}
		ps := []product{}
		for _, cis := range d.CIS {
			ps = append(ps, product{cis, false})
		}
		return jsEncode(struct {
			INN        string    `json:"trade_participant_inn"`
			ReturnType string    `json:"return_type"`
			Products   []product `json:"products"`
		}{inn, "RETAIL_RETURN", ps})
	}
	return "{}"
}

// DocumentContent — то, что видит подписант и что уйдёт в ГИС МТ, до байта.
func (c *Coordinator) DocumentContent(ctx context.Context, org, id string) (string, error) {
	var out string
	err := c.Store.View(ctx, org, func(tx Tx) error {
		d, err := tx.Document(id)
		if err != nil {
			return err
		}
		if d == nil {
			return Err("doc.unknown")
		}
		o, err := tx.Org()
		if err != nil {
			return err
		}
		out = documentContent(o.INN, d)
		return nil
	})
	return out, err
}

// SignDocument: подписант приложил подпись — документ уходит в очередь отправки.
// Подпись ставится над тем, что отдал DocumentContent, поэтому расхождение
// содержимого отклоняется: иначе в ГИС МТ ушло бы не то, что подписано.
func (c *Coordinator) SignDocument(ctx context.Context, org, id, signature, content, by string) error {
	if signature == "" {
		return Err("request.invalid", "field", "signature")
	}
	return c.update(ctx, org, func(tx Tx) error {
		d, err := tx.Document(id)
		if err != nil {
			return err
		}
		if d == nil || d.Status != "draft" {
			return Err("doc.notDraft")
		}
		o, err := tx.Org()
		if err != nil {
			return err
		}
		want := documentContent(o.INN, d)
		if content != "" && content != want {
			return Err("doc.contentMismatch")
		}
		d.Status, d.Signature, d.Content, d.SignedBy, d.SignedAt = "signed", signature, want, by, c.Now()
		if err := tx.PutDocument(d); err != nil {
			return err
		}
		// Ключ идемпотентности — идентификатор документа (ТЗ 3.4).
		return c.enqueue(tx, "doc:"+d.ID, "gismt.sendDocument", TaskInput{DocumentID: d.ID})
	})
}

// runDocumentTask: повторная отправка — только после запроса статуса предыдущей
// (ТЗ 6.5, 3.4), поэтому unknown сначала сверяется.
func (c *Coordinator) runDocumentTask(ctx context.Context, org string, task *Task) error {
	sender, err := c.Prov.DocumentSender(ctx, org)
	if err != nil {
		return err
	}
	var doc *Document
	if err := c.Store.View(ctx, org, func(tx Tx) (err error) { doc, err = tx.Document(task.Input.DocumentID); return }); err != nil {
		return err
	}
	if sender == nil || doc == nil {
		return c.finishTask(ctx, org, task.Key, "failed", "gismt.noSender")
	}
	setDoc := func(fn func(*Document), t func(*Task)) error {
		return c.update(ctx, org, func(tx Tx) error {
			d, err := tx.Document(doc.ID)
			if err != nil || d == nil {
				return err
			}
			fn(d)
			if err := tx.PutDocument(d); err != nil {
				return err
			}
			if t != nil {
				k, err := tx.Task(task.Key)
				if err != nil || k == nil {
					return err
				}
				t(k)
				k.UpdatedAt = c.Now()
				return tx.PutTask(k)
			}
			return nil
		})
	}
	if task.Status == "unknown" && doc.GisID != "" {
		st, err := sender.Status(ctx, doc.GisID)
		if err != nil {
			return c.finishTask(ctx, org, task.Key, "unknown", "reconcile.unknown")
		}
		if st == "accepted" || st == "rejected" {
			return setDoc(func(d *Document) { d.Status = st }, func(t *Task) { t.Status = "completed" })
		}
		if st != "notFound" {
			return c.finishTask(ctx, org, task.Key, "unknown", "doc.processing")
		}
	}
	claimed := false
	if err := c.update(ctx, org, func(tx Tx) error {
		claimed = false
		t, err := tx.Task(task.Key)
		if err != nil || t == nil || t.Status == "executing" || t.Status == "completed" || t.NextAt > c.Now() {
			return err
		}
		d, err := tx.Document(doc.ID)
		if err != nil || d == nil {
			return err
		}
		t.Status, t.UpdatedAt = "executing", c.Now()
		t.Attempts++
		d.Status = "sending"
		claimed = true
		if err := tx.PutDocument(d); err != nil {
			return err
		}
		return tx.PutTask(t)
	}); err != nil || !claimed {
		return err
	}
	gisID, serr := sender.Send(ctx, doc.ID, doc.Type, doc.Content, doc.Signature)
	if serr == nil {
		return setDoc(func(d *Document) { d.Status, d.GisID = "sent", gisID }, func(t *Task) { t.Status, t.NextAt = "unknown", c.Now()+5000 })
	}
	code, definite := serr.Error(), false
	if ae, ok := serr.(*AdapterError); ok {
		code, definite = ae.Code, ae.Definite
	}
	st := "unknown"
	if definite {
		st = "failed"
	}
	if err := setDoc(func(d *Document) { d.Status = st }, nil); err != nil {
		return err
	}
	return c.finishTask(ctx, org, task.Key, st, code)
}
