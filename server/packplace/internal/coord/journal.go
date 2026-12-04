package coord

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"

	"packplace/internal/canon"
)

const Genesis = "0000000000000000000000000000000000000000000000000000000000000000"

// HashRecord — SHA-256 hex канонического JSON записи без поля hash
// (hashRecord из journal.js).
func HashRecord(rec map[string]any) (string, error) {
	body := make(map[string]any, len(rec))
	for k, v := range rec {
		if k != "hash" {
			body[k] = v
		}
	}
	text, err := canon.Value(body)
	if err != nil {
		return "", err
	}
	return canon.SHA256Hex(text), nil
}

func parseRecord(raw json.RawMessage) (map[string]any, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil || m == nil {
		return nil, Err("journal.chainBroken", "reason", "record.invalid")
	}
	return m, nil
}

func num(v any) (int, bool) {
	n, ok := v.(json.Number)
	if !ok {
		return 0, false
	}
	i, err := n.Int64()
	return int(i), err == nil
}

// collect собирает строки записи для поиска; поля цепочки в индекс не идут.
func collect(v any, b *strings.Builder) {
	switch t := v.(type) {
	case string:
		if len(t) <= 256 {
			b.WriteString(strings.ToLower(t))
			b.WriteByte('\n')
		}
	case []any:
		for _, e := range t {
			collect(e, b)
		}
	case map[string]any:
		for k, e := range t {
			if k == "hash" || k == "prev" {
				continue
			}
			collect(e, b)
		}
	}
}

type JournalHead struct {
	Head  string `json:"head"`
	Count int    `json:"count"`
}

// AcceptJournal принимает записи потока «место/смена» (ТЗ 5.5). Цепочка
// проверяется от последнего принятого хеша: правка записи рвёт её
// (journal.chainBroken), а отправка потока короче принятого — укорачивание
// хвоста (journal.shrunk). Повторная отправка уже принятого префикса не ошибка.
func (c *Coordinator) AcceptJournal(ctx context.Context, org, workstation, shift string, raws []json.RawMessage) (*JournalHead, error) {
	var out *JournalHead
	// Запись, отвергнутая по цепочке, не должна откатывать ничего, кроме себя,
	// но и записывать нечего — обычный откат подходит.
	err := c.update(ctx, org, func(tx Tx) error {
		head, err := tx.Head(workstation, shift)
		if err != nil {
			return err
		}
		recs := make([]map[string]any, 0, len(raws))
		for _, r := range raws {
			m, err := parseRecord(r)
			if err != nil {
				return err
			}
			recs = append(recs, m)
		}
		// 1. Внутренняя согласованность пачки.
		prev := ""
		for i, m := range recs {
			p, _ := m["prev"].(string)
			h, _ := m["hash"].(string)
			if i > 0 && p != prev {
				return Err("journal.chainBroken", "at", i, "reason", "chain.prevMismatch")
			}
			want, err := HashRecord(m)
			if err != nil {
				return err
			}
			if want != h {
				return Err("journal.chainBroken", "at", i, "reason", "chain.hashMismatch")
			}
			prev = h
		}
		have, count, headHash := 0, 0, Genesis
		if head != nil {
			have, count, headHash = head.Count, head.Count, head.Hash
		}
		_ = have
		if len(recs) == 0 {
			out = &JournalHead{headHash, count}
			return nil
		}
		// 2. Где в пачке кончается уже принятое.
		start := 0
		if head != nil {
			idx := -1
			for i, m := range recs {
				if m["hash"] == head.Hash {
					idx = i
					break
				}
			}
			if idx < 0 {
				if last, ok := num(recs[len(recs)-1]["seq"]); ok && last < head.Count {
					return Err("journal.shrunk", "had", head.Count, "now", last)
				}
				return Err("journal.chainBroken", "at", 0, "reason", "chain.tailMissing")
			}
			start = idx + 1
		} else if recs[0]["prev"] != Genesis {
			return Err("journal.chainBroken", "at", 0, "reason", "chain.prevMismatch")
		}
		fresh := recs[start:]
		if len(fresh) == 0 {
			out = &JournalHead{headHash, count}
			return nil
		}
		var rows []AuditRecord
		seq := count
		for _, m := range fresh {
			s, ok := num(m["seq"])
			if !ok || s != seq+1 {
				return Err("journal.chainBroken", "at", seq+1, "reason", "chain.seqMismatch")
			}
			seq = s
			var sb strings.Builder
			collect(m, &sb)
			raw, _ := json.Marshal(m)
			at, _ := m["at"].(string)
			rows = append(rows, AuditRecord{Workstation: workstation, Shift: shift, Seq: s, Prev: m["prev"].(string), Hash: m["hash"].(string), At: at, SearchText: sb.String(), Record: string(raw)})
		}
		if err := tx.AppendAudit(rows); err != nil {
			return err
		}
		last := fresh[len(fresh)-1]
		op, _ := fresh[0]["operator"].(string)
		if err := tx.PutShift(shift, workstation, op, c.Now()); err != nil {
			return err
		}
		h := Head{Workstation: workstation, Shift: shift, Hash: last["hash"].(string), Count: seq, At: c.Now()}
		out = &JournalHead{h.Hash, h.Count}
		return tx.PutHead(h)
	})
	return out, err
}

// SearchJournal ищет записи всех мест по заказу, товару, КИЗ или стикеру.
// Журнал хранит КИЗ по идентификатору, заказы — по id, поэтому запрос
// раскрывается: код КИЗ → его kizId, код стикера → id заказа.
func (c *Coordinator) SearchJournal(ctx context.Context, org, q string) ([]json.RawMessage, error) {
	q = strings.TrimSpace(q)
	if q == "" {
		return nil, Err("request.invalid", "field", "q")
	}
	var out []json.RawMessage
	err := c.Store.View(ctx, org, func(tx Tx) error {
		terms := []string{strings.ToLower(q)}
		ms, err := tx.MarkingByCIS(q)
		if err != nil {
			return err
		}
		for _, m := range ms {
			terms = append(terms, strings.ToLower(m.ID))
		}
		if o, err := tx.OrderByStickerCode(q); err != nil {
			return err
		} else if o != nil {
			terms = append(terms, strings.ToLower(o.ID))
		}
		rows, err := tx.SearchAudit(terms, 200)
		for _, r := range rows {
			out = append(out, json.RawMessage(r))
		}
		return err
	})
	return out, err
}

type SyncConflict struct {
	OrderID string `json:"orderId"`
	Code    string `json:"code"`
}

type SyncResult struct {
	Accepted  int            `json:"accepted"`
	Conflicts []SyncConflict `json:"conflicts"`
}

// SyncEvents — события, накопленные офлайн: дедупликация по event.id; заказ,
// отменённый, пока место было без связи, — конфликт к старшему (ТЗ 8.2).
func (c *Coordinator) SyncEvents(ctx context.Context, org string, raws []json.RawMessage) (*SyncResult, error) {
	res := &SyncResult{Conflicts: []SyncConflict{}}
	err := c.update(ctx, org, func(tx Tx) error {
		res.Accepted, res.Conflicts = 0, []SyncConflict{}
		seen := map[string]bool{}
		for _, r := range raws {
			m, err := parseRecord(r)
			if err != nil {
				return Err("request.invalid", "field", "events")
			}
			ev, _ := m["event"].(map[string]any)
			id, _ := ev["id"].(string)
			if id == "" {
				continue
			}
			dup, err := tx.SyncSeen(id, c.Now())
			if err != nil {
				return err
			}
			if dup {
				continue
			}
			res.Accepted++
			snap, _ := m["snapshot"].(map[string]any)
			ctxm, _ := snap["ctx"].(map[string]any)
			orderID, _ := ctxm["orderId"].(string)
			if orderID == "" || seen[orderID] {
				continue
			}
			o, err := tx.Order(orderID)
			if err != nil {
				return err
			}
			if o != nil && o.Status == "cancelled" {
				seen[orderID] = true
				res.Conflicts = append(res.Conflicts, SyncConflict{orderID, "order.cancelled"})
			}
		}
		return nil
	})
	return res, err
}
