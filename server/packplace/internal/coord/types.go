// Package coord — бизнес-логика координатора (ТЗ 2, 6): аренды, выбор заказа,
// КИЗ, поставки, очередь внешних действий. Порт src/packplace/coordinator.js;
// правила и коды ошибок совпадают дословно. Хранилище скрыто за Store/Tx,
// поэтому одна и та же логика работает на PostgreSQL и SQLite.
package coord

import (
	"context"
	"encoding/json"
	"fmt"
	"time"
)

const (
	LeaseTTL          = 10 * time.Minute
	KizCacheTTL       = 12 * time.Hour
	OutboxMaxAttempts = 8
	OutboxMaxDelay    = 15 * time.Minute
	// ExecutingStale — через сколько executing считается оборванным аварией.
	// В JS (один процесс) executing на входе прохода всегда остаток аварии; на
	// сервере проход может идти параллельно в другом экземпляре, поэтому ждём.
	ExecutingStale = 2 * time.Minute
)

// CodeError — ошибка бизнес-правила: код и параметры, текста нет (ТЗ 8.5).
type CodeError struct {
	Code   string         `json:"code"`
	Params map[string]any `json:"params,omitempty"`
}

func (e *CodeError) Error() string { return e.Code }

// Err собирает ошибку из пар ключ-значение.
func Err(code string, kv ...any) *CodeError {
	e := &CodeError{Code: code}
	if len(kv) > 0 {
		e.Params = map[string]any{}
		for i := 0; i+1 < len(kv); i += 2 {
			e.Params[fmt.Sprint(kv[i])] = kv[i+1]
		}
	}
	return e
}

// NStr — строка, которая в JSON null, когда пуста (как null в JS-координаторе).
type NStr string

func (s NStr) MarshalJSON() ([]byte, error) {
	if s == "" {
		return []byte("null"), nil
	}
	return json.Marshal(string(s))
}

func (s *NStr) UnmarshalJSON(b []byte) error {
	if string(b) == "null" {
		*s = ""
		return nil
	}
	var v string
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	*s = NStr(v)
	return nil
}

type Settings struct {
	DeferKizCheck bool     `json:"deferKizCheck"`
	Languages     []string `json:"languages"`
	// UrgentHours — за сколько часов до срока отгрузки заказ считается срочным;
	// 0 (не задано) — UrgentHoursDefault. UrgentPolicy: "warn" (по умолчанию —
	// клиенты только показывают) или "block" (в режиме «от товара» несрочный
	// товар не берётся, пока есть срочные заказы).
	UrgentHours  float64 `json:"urgentHours,omitempty"`
	UrgentPolicy string  `json:"urgentPolicy,omitempty"`
}

type Org struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	INN      string   `json:"inn"`
	Lang     string   `json:"lang"`
	Settings Settings `json:"settings"`
	Counters Counters `json:"-"`
	OrgKey   string   `json:"-"`
}

type Counters struct {
	Assembled int `json:"assembled"`
}

// Product — карточка товара; поля свободные (площадки добавляют своё, например
// productId у Ozon, который нужен для отгрузки), обязательны barcode/gtin/marked.
type Product map[string]any

func (p Product) GTIN() string {
	s, _ := p["gtin"].(string)
	return s
}
func (p Product) Marked() bool {
	b, _ := p["marked"].(bool)
	return b
}

type OrderItem struct {
	Barcode string `json:"barcode"`
	Qty     int    `json:"qty"`
}

type Unit struct {
	Barcode string `json:"barcode"`
	KizID   string `json:"kizId"`
}

func (u Unit) MarshalJSON() ([]byte, error) {
	type out struct {
		Barcode string `json:"barcode"`
		KizID   NStr   `json:"kizId"`
	}
	return json.Marshal(out{u.Barcode, NStr(u.KizID)})
}

func (u *Unit) UnmarshalJSON(b []byte) error {
	var in struct {
		Barcode string `json:"barcode"`
		KizID   NStr   `json:"kizId"`
	}
	if err := json.Unmarshal(b, &in); err != nil {
		return err
	}
	u.Barcode, u.KizID = in.Barcode, string(in.KizID)
	return nil
}

type StickerRef struct {
	Code    string `json:"code"`
	Format  string `json:"format"`
	Version int    `json:"version"`
}

type Review struct {
	Reason string `json:"reason"`
	At     int64  `json:"at"`
}

// Order — заказ, форма как в state JS-координатора.
type Order struct {
	ID             string      `json:"id"`
	Marketplace    string      `json:"marketplace"`
	ExternalID     string      `json:"externalId"`
	CreatedAt      string      `json:"createdAt"`
	ShipBy         NStr        `json:"shipBy"`
	Warehouse      NStr        `json:"warehouse"`
	Items          []OrderItem `json:"items"`
	Status         string      `json:"status"`
	Units          []Unit      `json:"units"`
	Ops            []string    `json:"ops"`
	Lease          NStr        `json:"lease"`
	Sticker        *StickerRef `json:"sticker"`
	StickerPrinted bool        `json:"stickerPrinted,omitempty"`
	StickerPrintAt int64       `json:"stickerPrintedAt,omitempty"`
	Review         *Review     `json:"review,omitempty"`
	CompletedAt    int64       `json:"completedAt,omitempty"`
	CompletedLease string      `json:"completedLease,omitempty"`
	CompletedBy    string      `json:"completedBy,omitempty"`
	CancelledAt    int64       `json:"cancelledAt,omitempty"`
	SupplyID       string      `json:"supplyId,omitempty"`
	// Seq — порядок появления заказа (как порядок ключей объекта в JS):
	// сортировка выбора устойчива относительно него.
	Seq       int64 `json:"-"`
	UpdatedAt int64 `json:"-"`
}

type Lease struct {
	ID          string `json:"id"`
	OrderID     string `json:"orderId"`
	Workstation string `json:"workstation"`
	InstanceID  string `json:"instanceId"`
	ExpiresAt   int64  `json:"expiresAt"`
	CreatedAt   int64  `json:"createdAt"`
	Batch       bool   `json:"batch,omitempty"`
}

type Marking struct {
	ID       string `json:"id"`
	CIS      string `json:"cis"`
	GTIN     string `json:"gtin"`
	OrderID  string `json:"orderId"`
	Status   string `json:"status"` // reserved | attached | quarantine
	Reason   string `json:"reason,omitempty"`
	Check    string `json:"check,omitempty"` // ok | deferred
	Decision string `json:"decision,omitempty"`
	Raw      string `json:"raw,omitempty"`
	At       int64  `json:"at"`
}

type KizCheck struct {
	Status   string `json:"status"`
	OwnerINN string `json:"ownerInn,omitempty"`
	GTIN     string `json:"gtin,omitempty"`
}

type Supply struct {
	ID          string   `json:"id"`
	Marketplace string   `json:"marketplace"`
	Status      string   `json:"status"`
	CreatedAt   int64    `json:"createdAt"`
	ClosedAt    int64    `json:"closedAt,omitempty"`
	ExternalID  string   `json:"externalId,omitempty"`
	Orders      []string `json:"orders"`
	Scanned     []string `json:"scanned"`
}

type Task struct {
	Key             string         `json:"key"`
	Type            string         `json:"type"`
	Input           TaskInput      `json:"input"`
	Status          string         `json:"status"`
	Attempts        int            `json:"attempts"`
	NextAt          int64          `json:"nextAt"`
	CreatedAt       int64          `json:"createdAt"`
	UpdatedAt       int64          `json:"updatedAt"`
	Result          map[string]any `json:"result,omitempty"`
	Code            string         `json:"code,omitempty"`
	Note            string         `json:"note,omitempty"`
	NeedsSupervisor bool           `json:"needsSupervisor,omitempty"`
}

type TaskInput struct {
	OrderID    string   `json:"orderId,omitempty"`
	SupplyID   string   `json:"supplyId,omitempty"`
	CIS        []string `json:"cis,omitempty"`
	DocumentID string   `json:"documentId,omitempty"`
}

type Workstation struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	RegisteredAt int64    `json:"registeredAt"`
	LastSeen     int64    `json:"lastSeen"`
	Revoked      bool     `json:"revoked"`
	Workflows    []string `json:"workflows"`
	Accepts      string   `json:"accepts"`
	Warehouse    NStr     `json:"warehouse"`
}

// Sticker — стикер площадки (хранится в mp_labels).
type Sticker struct {
	ExternalID string         `json:"externalId"`
	Format     string         `json:"format"`
	Data       string         `json:"data,omitempty"`
	Model      map[string]any `json:"model,omitempty"`
	Code       string         `json:"code"`
	Version    int            `json:"version"`
}

// ---------- представления для API ----------

type ItemView struct {
	Barcode string  `json:"barcode"`
	Qty     int     `json:"qty"`
	Done    int     `json:"done"`
	Product Product `json:"product"`
}

type UnitView struct {
	Barcode string `json:"barcode"`
	KizID   NStr   `json:"kizId"`
	Kiz     NStr   `json:"kiz"`
	Check   NStr   `json:"check"`
}

type OrderView struct {
	ID             string     `json:"id"`
	Marketplace    string     `json:"marketplace"`
	ExternalID     string     `json:"externalId"`
	ShipBy         NStr       `json:"shipBy"`
	Status         string     `json:"status"`
	StickerCode    NStr       `json:"stickerCode"`
	LabelVersion   int        `json:"labelVersion"`
	StickerPrinted bool       `json:"stickerPrinted"`
	Items          []ItemView `json:"items"`
	Units          []UnitView `json:"units"`
	Multi          bool       `json:"multi"`
	// Urgent — заказ свободен и срок отгрузки ближе порога (см. urgentLimit).
	Urgent bool `json:"urgent,omitempty"`
}

type LeaseResult struct {
	OrderID      string    `json:"orderId"`
	LeaseID      string    `json:"leaseId"`
	ExpiresAt    int64     `json:"expiresAt"`
	StickerCode  NStr      `json:"stickerCode"`
	LabelVersion int       `json:"labelVersion"`
	NeedsKiz     bool      `json:"needsKiz"`
	Complete     bool      `json:"complete"`
	Multi        bool      `json:"multi"`
	Order        OrderView `json:"order"`
}

// Event — событие SSE, хранится в таблице events (повтор по Last-Event-ID).
type Event struct {
	Seq  int64           `json:"seq"`
	Type string          `json:"type"`
	Data json.RawMessage `json:"data"`
	At   int64           `json:"at"`
}

type Pin struct {
	Salt string `json:"salt"`
	Hash string `json:"hash"`
}

// User — человек организации. PIN приходит уже хешем (PBKDF2 на клиенте), открытый
// PIN на сервер не попадает.
type User struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Role        string `json:"role"`
	Lang        string `json:"lang"`
	Pin         *Pin   `json:"pin"`
	CardVersion int    `json:"cardVersion"`
}

// ---------- возвраты (ТЗ 6.7) ----------

type ReturnItem struct {
	Barcode    string `json:"barcode"`
	InOrder    bool   `json:"inOrder"`
	CIS        NStr   `json:"cis"`
	KizID      NStr   `json:"kizId"`
	KizMatches *bool  `json:"kizMatches"`
	Condition  NStr   `json:"condition"`
	Raw        string `json:"raw,omitempty"`
	Decision   string `json:"decision,omitempty"`
	DecidedAt  int64  `json:"decidedAt,omitempty"`
	DocumentID string `json:"documentId,omitempty"`
}

type Return struct {
	ID          string       `json:"id"`
	OrderID     string       `json:"orderId"`
	Workstation string       `json:"workstation"`
	InstanceID  string       `json:"instanceId"`
	Status      string       `json:"status"` // open | quarantine | empty | resolved
	Items       []ReturnItem `json:"items"`
	At          int64        `json:"at"`
	Ops         []string     `json:"ops"`
}

type ReturnItemView struct {
	Barcode    string  `json:"barcode"`
	InOrder    bool    `json:"inOrder"`
	CIS        NStr    `json:"cis"`
	KizID      NStr    `json:"kizId"`
	KizMatches *bool   `json:"kizMatches"`
	Condition  NStr    `json:"condition"`
	Decision   string  `json:"decision,omitempty"`
	DecidedAt  int64   `json:"decidedAt,omitempty"`
	DocumentID string  `json:"documentId,omitempty"`
	Product    Product `json:"product"`
}

type ExpectedView struct {
	Barcode string  `json:"barcode"`
	Qty     int     `json:"qty"`
	Product Product `json:"product"`
}

type ReturnView struct {
	ReturnID       string           `json:"returnId"`
	OrderID        string           `json:"orderId"`
	ExternalID     string           `json:"externalId"`
	Marketplace    string           `json:"marketplace"`
	Status         string           `json:"status"`
	Items          []ReturnItemView `json:"items"`
	Expected       []ExpectedView   `json:"expected"`
	NeedsKiz       bool             `json:"needsKiz"`
	NeedsCondition bool             `json:"needsCondition"`
}

// ---------- документы ГИС МТ (ТЗ 6.5) ----------

type DocTitle struct {
	Code   string         `json:"code"`
	Params map[string]any `json:"params"`
}

type Document struct {
	ID        string   `json:"id"`
	Type      string   `json:"type"`
	Status    string   `json:"status"` // draft signed sending sent unknown accepted rejected failed
	CreatedAt int64    `json:"createdAt"`
	ReturnID  string   `json:"returnId,omitempty"`
	CIS       []string `json:"cises"`
	Title     DocTitle `json:"title"`
	Signature string   `json:"signature,omitempty"`
	Content   string   `json:"content,omitempty"`
	SignedBy  string   `json:"signedBy,omitempty"`
	SignedAt  int64    `json:"signedAt,omitempty"`
	GisID     string   `json:"gisId,omitempty"`
}

// DocumentSender — отправка документа в ГИС МТ. Status отвечает accepted,
// rejected, processing или notFound.
type DocumentSender interface {
	Send(ctx context.Context, id, typ, content, signature string) (gisID string, err error)
	Status(ctx context.Context, gisID string) (string, error)
}
