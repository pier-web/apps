package coord

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"math/big"
	"sort"
	"strconv"
)

var Roles = map[string]bool{"owner": true, "admin": true, "supervisor": true, "operator": true, "signer": true, "auditor": true}

// NewToken — случайный токен; в БД лежит только его SHA-256 (токен длинный и
// случайный, поэтому соль и медленный хеш не нужны).
func NewToken(prefix string) string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return prefix + base64.RawURLEncoding.EncodeToString(b)
}

func HashToken(t string) string {
	sum := sha256.Sum256([]byte(t))
	return hex.EncodeToString(sum[:])
}

func randomID(n int) string {
	out := make([]byte, n)
	for i := range out {
		v, _ := rand.Int(rand.Reader, big.NewInt(int64(len(b32))))
		out[i] = b32[v.Int64()]
	}
	return string(out)
}

type NewOrg struct{ Name, INN, AdminName string }

type CreatedOrg struct {
	OrgID      string `json:"orgId"`
	AdminToken string `json:"adminToken"`
	SigningKey string `json:"signingKey"`
}

// CreateOrg создаёт организацию, владельца, его токен и ключ служебных штрихкодов.
func (c *Coordinator) CreateOrg(ctx context.Context, n NewOrg) (*CreatedOrg, error) {
	if n.Name == "" {
		return nil, Err("request.invalid", "field", "name")
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	org := Org{ID: randomID(8), Name: n.Name, INN: n.INN, Lang: "ru", Settings: Settings{Languages: []string{"ru", "en"}}, OrgKey: hex.EncodeToString(key)}
	token := NewToken("pa_")
	err := c.Store.CreateOrg(ctx, org, func(tx Tx) error {
		name := n.AdminName
		if name == "" {
			name = "Owner"
		}
		if err := tx.PutUser(User{ID: "U1", Name: name, Role: "owner", Lang: "ru", CardVersion: 1}); err != nil {
			return err
		}
		if err := tx.PutToken(HashToken(token), "owner", "U1", name, c.Now()); err != nil {
			return err
		}
		for _, w := range c.Workflows {
			if err := tx.PutWorkflow(w.ID, w.Version, w.Definition, w.Signature, c.Now()); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &CreatedOrg{org.ID, token, org.OrgKey}, nil
}

// SyncWorkflows обновляет определения во всех организациях (после смены ключа подписи или версии).
func (c *Coordinator) SyncWorkflows(ctx context.Context) error {
	orgs, err := c.Store.ListOrgs(ctx)
	if err != nil {
		return err
	}
	for _, o := range orgs {
		if err := c.Store.Update(ctx, o, func(tx Tx) error {
			for _, w := range c.Workflows {
				if err := tx.PutWorkflow(w.ID, w.Version, w.Definition, w.Signature, c.Now()); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return err
		}
	}
	return nil
}

// IssueToken выдаёт токен роли admin/supervisor/auditor/signer (токены мест — через регистрацию).
func (c *Coordinator) IssueToken(ctx context.Context, org, role, name string) (string, string, error) {
	switch role {
	case "admin", "supervisor", "auditor", "signer":
	default:
		return "", "", Err("request.invalid", "field", "role")
	}
	token := NewToken("pa_")
	id := ""
	err := c.update(ctx, org, func(tx Tx) error {
		us, err := tx.Users()
		if err != nil {
			return err
		}
		id = "U" + strconv.Itoa(len(us)+1)
		if err := tx.PutUser(User{ID: id, Name: name, Role: role, Lang: "ru", CardVersion: 1}); err != nil {
			return err
		}
		return tx.PutToken(HashToken(token), role, id, name, c.Now())
	})
	return token, id, err
}

func (c *Coordinator) OrgInfo(ctx context.Context, org string) (*Org, error) {
	var o *Org
	err := c.Store.View(ctx, org, func(tx Tx) (err error) { o, err = tx.Org(); return })
	return o, err
}

func (c *Coordinator) UpdateSettings(ctx context.Context, org string, fn func(*Org)) (*Org, error) {
	var out *Org
	err := c.update(ctx, org, func(tx Tx) error {
		o, err := tx.Org()
		if err != nil {
			return err
		}
		fn(o)
		out = o
		return tx.SaveOrg(o)
	})
	return out, err
}

type RegCode struct {
	Code      string `json:"code"`
	ExpiresAt int64  `json:"expiresAt"`
}

const RegistrationTTLMs = 15 * 60 * 1000

func (c *Coordinator) RegistrationCode(ctx context.Context, org string) (*RegCode, error) {
	for attempt := 0; attempt < 10; attempt++ {
		n, _ := rand.Int(rand.Reader, big.NewInt(900000))
		code := fmt.Sprintf("%06d", 100000+n.Int64())
		// Код ищут без организации, поэтому он должен быть уникален во всей БД.
		if existing, err := c.Store.RegistrationOrg(ctx, HashToken(code)); err != nil {
			return nil, err
		} else if existing != "" {
			continue
		}
		out := &RegCode{Code: code, ExpiresAt: c.Now() + RegistrationTTLMs}
		err := c.update(ctx, org, func(tx Tx) error {
			return tx.PutRegistration(Registration{CodeHash: HashToken(code), ExpiresAt: out.ExpiresAt})
		})
		return out, err
	}
	return nil, fmt.Errorf("не удалось выбрать код регистрации")
}

type Registered struct {
	WorkstationID string `json:"workstationId"`
	Token         string `json:"token"`
	OrgID         string `json:"orgId"`
	Org           any    `json:"org"`
	OrgKey        string `json:"orgKey"`
}

func orgPublic(o *Org) map[string]any {
	return map[string]any{"id": o.ID, "name": o.Name, "inn": o.INN, "lang": o.Lang, "languages": o.Settings.Languages, "settings": o.Settings}
}

func OrgPublic(o *Org) map[string]any { return orgPublic(o) }

// Register — регистрация места по одноразовому коду (ТЗ 5.3). Код удаляется при
// любой попытке, как в JS: перебор кодов не должен быть бесплатным.
func (c *Coordinator) Register(ctx context.Context, code, name string) (*Registered, error) {
	org, err := c.Store.RegistrationOrg(ctx, HashToken(code))
	if err != nil {
		return nil, err
	}
	if org == "" {
		return nil, Err("registration.invalid")
	}
	var out *Registered
	err = c.update(ctx, org, func(tx Tx) error {
		ok, err := tx.ConsumeRegistration(HashToken(code), c.Now())
		if err != nil {
			return err
		}
		if !ok {
			// Откат был бы вреден: просроченный код должен исчезнуть. Ошибку отдаём наружу после коммита.
			out = nil
			return nil
		}
		ws, err := tx.Workstations()
		if err != nil {
			return err
		}
		id := "WS" + strconv.Itoa(len(ws)+1)
		if name == "" {
			name = id
		}
		w := &Workstation{ID: id, Name: name, RegisteredAt: c.Now(), Workflows: []string{"fbs-packing"}, Accepts: "any"}
		if err := tx.PutWorkstation(w); err != nil {
			return err
		}
		token := NewToken("pw_")
		if err := tx.PutToken(HashToken(token), "workstation", id, name, c.Now()); err != nil {
			return err
		}
		o, err := tx.Org()
		if err != nil {
			return err
		}
		out = &Registered{WorkstationID: id, Token: token, OrgID: org, Org: orgPublic(o), OrgKey: o.OrgKey}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if out == nil {
		return nil, Err("registration.invalid")
	}
	return out, nil
}

func (c *Coordinator) Workstations(ctx context.Context, org string) ([]*Workstation, error) {
	var ws []*Workstation
	err := c.Store.View(ctx, org, func(tx Tx) (err error) { ws, err = tx.Workstations(); return })
	return ws, err
}

func (c *Coordinator) Workstation(ctx context.Context, org, id string) (*Workstation, error) {
	var w *Workstation
	err := c.Store.View(ctx, org, func(tx Tx) (err error) { w, err = tx.Workstation(id); return })
	return w, err
}

type WorkstationPatch struct {
	Accepts, Warehouse, Name *string
}

func (c *Coordinator) PatchWorkstation(ctx context.Context, org, id string, p WorkstationPatch) (*Workstation, error) {
	if p.Accepts != nil && *p.Accepts != "any" && *p.Accepts != "single" {
		return nil, Err("request.invalid", "field", "accepts")
	}
	var w *Workstation
	err := c.update(ctx, org, func(tx Tx) error {
		var err error
		if w, err = tx.Workstation(id); err != nil {
			return err
		}
		if w == nil {
			return Err("workstation.unknown")
		}
		if p.Accepts != nil {
			w.Accepts = *p.Accepts
		}
		if p.Warehouse != nil {
			w.Warehouse = NStr(*p.Warehouse)
		}
		if p.Name != nil && *p.Name != "" {
			w.Name = *p.Name
		}
		return tx.PutWorkstation(w)
	})
	return w, err
}

// RevokeWorkstation — отзыв потерянного места: аренды снимаются, токен перестаёт работать.
func (c *Coordinator) RevokeWorkstation(ctx context.Context, org, id string) error {
	return c.update(ctx, org, func(tx Tx) error {
		w, err := tx.Workstation(id)
		if err != nil {
			return err
		}
		if w == nil {
			return Err("workstation.unknown")
		}
		w.Revoked = true
		if err := tx.PutWorkstation(w); err != nil {
			return err
		}
		ls, err := tx.Leases()
		if err != nil {
			return err
		}
		for _, l := range ls {
			if l.Workstation == id {
				if err := c.releaseLeaseIn(tx, l, nil, "workstation.revoked"); err != nil {
					return err
				}
			}
		}
		if err := tx.RevokeTokensOf(id); err != nil {
			return err
		}
		if err := tx.DeleteActivations(id); err != nil {
			return err
		}
		return tx.AddEvent("workstation.revoked", map[string]any{"workstationId": id})
	})
}

func (c *Coordinator) Users(ctx context.Context, org string) ([]User, error) {
	var us []User
	err := c.Store.View(ctx, org, func(tx Tx) (err error) { us, err = tx.Users(); return })
	return us, err
}

func (c *Coordinator) PutUser(ctx context.Context, org string, u User) (*User, error) {
	if !Roles[u.Role] {
		return nil, Err("request.invalid", "field", "role")
	}
	if u.Pin != nil && (u.Pin.Salt == "" || u.Pin.Hash == "") {
		return nil, Err("request.invalid", "field", "pin")
	}
	err := c.update(ctx, org, func(tx Tx) error {
		if old, err := tx.User(u.ID); err != nil {
			return err
		} else if old != nil && u.Pin == nil {
			u.Pin = old.Pin
		}
		if u.Lang == "" {
			u.Lang = "ru"
		}
		if u.CardVersion == 0 {
			u.CardVersion = 1
		}
		return tx.PutUser(u)
	})
	return &u, err
}

// ---------- состояние для консоли ----------

type State struct {
	Org          map[string]any          `json:"org"`
	Orders       map[string]*Order       `json:"orders"`
	Leases       map[string]*Lease       `json:"leases"`
	Marking      map[string]*Marking     `json:"marking"`
	Supplies     map[string]*Supply      `json:"supplies"`
	Outbox       []*Task                 `json:"outbox"`
	Products     map[string]Product      `json:"products"`
	Counters     Counters                `json:"counters"`
	Heads        map[string]HeadShort    `json:"heads"`
	Workstations map[string]*Workstation `json:"workstations"`
	Returns      map[string]*Return      `json:"returns"`
	Documents    map[string]*Document    `json:"documents"`
	Status       OrgStatus               `json:"status"`
}

type HeadShort struct {
	Hash  string `json:"hash"`
	Count int    `json:"count"`
}

const stateWindowMs = 48 * 3600 * 1000

// State — форма coordinator.state из JS. Криптохвост КИЗ (raw) наружу не уходит.
func (c *Coordinator) State(ctx context.Context, org, workstation string) (*State, error) {
	st := &State{Orders: map[string]*Order{}, Leases: map[string]*Lease{}, Marking: map[string]*Marking{}, Supplies: map[string]*Supply{}, Heads: map[string]HeadShort{}, Workstations: map[string]*Workstation{}, Returns: map[string]*Return{}, Documents: map[string]*Document{}}
	err := c.Store.View(ctx, org, func(tx Tx) error {
		o, err := tx.Org()
		if err != nil {
			return err
		}
		st.Org, st.Counters = orgPublic(o), o.Counters
		since := c.Now() - stateWindowMs
		orders, err := tx.RecentOrders(since)
		if err != nil {
			return err
		}
		for _, x := range orders {
			st.Orders[x.ID] = x
		}
		ls, err := tx.Leases()
		if err != nil {
			return err
		}
		for _, l := range ls {
			st.Leases[l.ID] = l
		}
		ms, err := tx.MarkingRecent(since)
		if err != nil {
			return err
		}
		for _, m := range ms {
			cp := *m
			cp.Raw = ""
			st.Marking[m.ID] = &cp
		}
		ss, err := tx.Supplies()
		if err != nil {
			return err
		}
		for _, s := range ss {
			st.Supplies[s.ID] = s
		}
		if st.Outbox, err = tx.Tasks(); err != nil {
			return err
		}
		if st.Products, err = tx.Products(); err != nil {
			return err
		}
		if workstation != "" {
			hs, err := tx.Heads(workstation)
			if err != nil {
				return err
			}
			for _, h := range hs {
				st.Heads[h.Shift] = HeadShort{h.Hash, h.Count}
			}
		}
		ws, err := tx.Workstations()
		if err != nil {
			return err
		}
		for _, w := range ws {
			st.Workstations[w.ID] = w
		}
		rs, err := tx.Returns()
		if err != nil {
			return err
		}
		for _, r := range rs {
			for i := range r.Items {
				r.Items[i].Raw = ""
			}
			st.Returns[r.ID] = r
		}
		ds, err := tx.Documents()
		if err != nil {
			return err
		}
		for _, d := range ds {
			d.Signature = ""
			st.Documents[d.ID] = d
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if st.Outbox == nil {
		st.Outbox = []*Task{}
	}
	sort.SliceStable(st.Outbox, func(i, j int) bool { return st.Outbox[i].CreatedAt < st.Outbox[j].CreatedAt })
	st.Status = c.Status(org)
	return st, nil
}

func (c *Coordinator) Events(ctx context.Context, org string, after int64, limit int) ([]Event, error) {
	var ev []Event
	err := c.Store.View(ctx, org, func(tx Tx) (err error) { ev, err = tx.Events(after, limit); return })
	return ev, err
}

func (c *Coordinator) WorkflowList(ctx context.Context, org string) ([]WorkflowRow, error) {
	var ws []WorkflowRow
	err := c.Store.View(ctx, org, func(tx Tx) (err error) { ws, err = tx.Workflows(); return })
	return ws, err
}

func (c *Coordinator) EventSeq(ctx context.Context, org string) (int64, error) {
	var n int64
	err := c.Store.View(ctx, org, func(tx Tx) (err error) { n, err = tx.EventSeq(); return })
	return n, err
}
