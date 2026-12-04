package coord

import "context"

// Store — хранилище координатора. Две реализации (internal/store): PostgreSQL с
// row-level security и SQLite. Организация — всегда параметр, а не часть тела
// запроса: PostgreSQL получает её как `SET app.org_id` на транзакцию, и
// политики RLS отсекают чужие строки независимо от WHERE в коде.
type Store interface {
	Kind() string // "postgres" | "sqlite"

	// Update — запись под замком организации: все мутации одной организации
	// идут по очереди (в JS это lock в mutate). Ошибка из fn откатывает всё.
	Update(ctx context.Context, org string, fn func(Tx) error) error
	// View — чтение без блокировки.
	View(ctx context.Context, org string, fn func(Tx) error) error

	// Операции без известной организации (токен, код регистрации, фоновые
	// обходы). В PostgreSQL это SECURITY DEFINER-функции, а не обход RLS.
	ResolveToken(ctx context.Context, hash string) (*TokenInfo, error)
	RegistrationOrg(ctx context.Context, codeHash string) (string, error)
	ListOrgs(ctx context.Context) ([]string, error)
	CreateOrg(ctx context.Context, org Org, fn func(Tx) error) error
	TouchWorkstation(ctx context.Context, org, id string, at int64) error
	Close() error
}

type TokenInfo struct {
	Org     string
	Role    string // workstation | owner | admin | supervisor | auditor | signer
	Subject string
	Revoked bool // токен отозван: 403, а не 401 — «отозвано» отличимо от «неизвестно»
}

type Registration struct {
	CodeHash  string
	ExpiresAt int64
}

type IntegrationRow struct {
	Kind      string
	Enabled   bool
	Config    string // несекретные настройки (JSON)
	UpdatedAt int64
}

type SecretRow struct {
	Kind       string
	Ciphertext string
	ExpiresAt  int64
	Warned     bool
	UpdatedAt  int64
}

type Head struct {
	Workstation string `json:"workstation"`
	Shift       string `json:"shift"`
	Hash        string `json:"hash"`
	Count       int    `json:"count"`
	At          int64  `json:"at"`
}

type AuditRecord struct {
	Workstation string
	Shift       string
	Seq         int
	Prev, Hash  string
	At          string
	SearchText  string
	Record      string // исходный JSON записи
}

type LicenseRow struct {
	License   string
	Signature string
}

type Activation struct {
	Workstation string
	Shift       string
	ExpiresAt   int64
}

// Tx — все операции над данными одной организации.
type Tx interface {
	Org() (*Org, error)
	SaveOrg(*Org) error

	Order(id string) (*Order, error)
	OrdersByBarcode(barcode string) ([]*Order, error)
	// OrdersByStatus — заказы в статусах, по порядку появления.
	OrdersByStatus(statuses ...string) ([]*Order, error)
	OrderByStickerCode(code string) (*Order, error)
	// RecentOrders — для /v1/state: незавершённые и изменённые после since.
	RecentOrders(since int64) ([]*Order, error)
	PutOrder(*Order) error

	Lease(id string) (*Lease, error)
	Leases() ([]*Lease, error)
	LeaseByInstance(workstation, instance string) (*Lease, error)
	PutLease(*Lease) error
	DeleteLease(id string) error

	Marking(id string) (*Marking, error)
	MarkingByCIS(cis string) ([]*Marking, error)
	MarkingByOrder(orderID string) ([]*Marking, error)
	// MarkingRecent — для /v1/state: активные коды и изменённые после since.
	MarkingDeferred() ([]*Marking, error)
	MarkingRecent(since int64) ([]*Marking, error)
	PutMarking(*Marking) error
	DeleteMarking(id string) error
	KizCheck(cis string) (*KizCheck, int64, error)
	PutKizCheck(cis string, c KizCheck, at int64) error

	Product(barcode string) (Product, error)
	Products() (map[string]Product, error)
	PutProduct(barcode string, p Product) error

	Supply(id string) (*Supply, error)
	OpenSupply(marketplace string) (*Supply, error)
	Supplies() ([]*Supply, error)
	PutSupply(*Supply) error

	Task(key string) (*Task, error)
	// Tasks — задачи очереди в статусах (пусто = все незавершённые и недавно завершённые).
	Tasks(statuses ...string) ([]*Task, error)
	PutTask(*Task) error

	Return(id string) (*Return, error)
	// OpenReturnByInstance — открытый возврат экземпляра процесса (повтор после аварии).
	OpenReturnByInstance(instanceID string) (*Return, error)
	Returns() ([]*Return, error)
	PutReturn(*Return) error

	Document(id string) (*Document, error)
	Documents() ([]*Document, error)
	PutDocument(*Document) error

	Sticker(orderID string) (*Sticker, error)
	PutSticker(orderID string, s Sticker) error

	Workstation(id string) (*Workstation, error)
	Workstations() ([]*Workstation, error)
	PutWorkstation(*Workstation) error

	// События SSE; changed схлопывается в одну строку.
	AddEvent(typ string, data any) error
	Events(after int64, limit int) ([]Event, error)
	// EventSeq — номер последнего события организации (с него начинается свежее SSE-подключение).
	EventSeq() (int64, error)

	// Регистрация, токены, пользователи.
	PutRegistration(Registration) error
	// ConsumeRegistration удаляет код и сообщает, был ли он действующим.
	ConsumeRegistration(codeHash string, now int64) (bool, error)
	PutToken(hash, role, subject, name string, at int64) error
	RevokeTokensOf(subject string) error
	PutUser(User) error
	User(id string) (*User, error)
	Users() ([]User, error)

	// Интеграции и секреты.
	Integration(kind string) (*IntegrationRow, error)
	Integrations() ([]IntegrationRow, error)
	PutIntegration(IntegrationRow) error
	Secret(kind string) (*SecretRow, error)
	PutSecret(SecretRow) error
	DeleteSecret(kind string) error

	// Журнал.
	Head(workstation, shift string) (*Head, error)
	Heads(workstation string) ([]Head, error)
	PutHead(Head) error
	AppendAudit(records []AuditRecord) error
	SearchAudit(terms []string, limit int) ([]string, error)
	PutShift(id, workstation, operator string, at int64) error
	SyncSeen(eventID string, at int64) (bool, error) // true — уже было
	Prune(before int64) error

	// Определения процессов.
	PutWorkflow(id string, version int, definition, signature string, at int64) error
	Workflows() ([]WorkflowRow, error)

	// Лицензия.
	License() (*LicenseRow, error)
	PutLicense(LicenseRow, int64) error
	Activations(now int64) ([]Activation, error)
	PutActivation(Activation, int64) error
	DeleteActivations(workstation string) error
}

type WorkflowRow struct {
	ID         string
	Version    int
	Definition string
	Signature  string
}
