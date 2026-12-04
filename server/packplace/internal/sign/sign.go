// Package sign — подписи Ed25519: определения процессов (ТЗ 8.3) и лицензия (ТЗ 9.1).
//
// Подписывается канонический JSON (ключи по алфавиту, как canonical() в
// journal.js), поэтому клиент проверяет подпись над тем же текстом, что
// получил, не заботясь о порядке полей.
package sign

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"embed"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"sort"

	"packplace/internal/canon"
)

type Key struct {
	Priv ed25519.PrivateKey
}

func Generate() (*Key, error) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	return &Key{priv}, nil
}

func (k *Key) Public() ed25519.PublicKey { return k.Priv.Public().(ed25519.PublicKey) }
func (k *Key) PublicB64() string         { return base64.StdEncoding.EncodeToString(k.Public()) }

// SignJSON — подпись (base64) над каноническим JSON значения.
func (k *Key) SignJSON(v any) (string, error) {
	text, err := canon.Of(v)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(ed25519.Sign(k.Priv, text)), nil
}

func VerifyJSON(pub ed25519.PublicKey, v any, sigB64 string) bool {
	sig, err := base64.StdEncoding.DecodeString(sigB64)
	if err != nil {
		return false
	}
	text, err := canon.Of(v)
	if err != nil {
		return false
	}
	return ed25519.Verify(pub, text, sig)
}

func ParsePublic(b64 string) (ed25519.PublicKey, error) {
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return nil, errors.New("sign: открытый ключ Ed25519 — 32 байта в base64")
	}
	return ed25519.PublicKey(raw), nil
}

// Save/Load — PKCS#8 PEM, формат, который понимает и openssl.
func (k *Key) Save(path string) error {
	der, err := x509.MarshalPKCS8PrivateKey(k.Priv)
	if err != nil {
		return err
	}
	return os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0o600)
}

func Load(path string) (*Key, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return Parse(raw)
}

func Parse(raw []byte) (*Key, error) {
	block, _ := pem.Decode(raw)
	if block == nil {
		return nil, errors.New("sign: не PEM")
	}
	k, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	priv, ok := k.(ed25519.PrivateKey)
	if !ok {
		return nil, errors.New("sign: ключ не Ed25519")
	}
	return &Key{priv}, nil
}

// ---------- Определения процессов ----------

//go:embed workflows/*.json
var workflowFS embed.FS

type Workflow struct {
	ID         string          `json:"id"`
	Version    int             `json:"version"`
	Definition json.RawMessage `json:"definition"`
	Signature  string          `json:"signature"`
}

// RawDefinitions — определения как данные (id → JSON). Копия src/packplace/workflows.js;
// совпадение проверяет тест TestFBSMatchesJS.
func RawDefinitions() (map[string]json.RawMessage, error) {
	entries, err := workflowFS.ReadDir("workflows")
	if err != nil {
		return nil, err
	}
	out := map[string]json.RawMessage{}
	for _, e := range entries {
		raw, err := workflowFS.ReadFile("workflows/" + e.Name())
		if err != nil {
			return nil, err
		}
		var head struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(raw, &head); err != nil || head.ID == "" {
			return nil, fmt.Errorf("sign: %s: нет id", e.Name())
		}
		out[head.ID] = raw
	}
	return out, nil
}

// SignedWorkflows — все определения с подписью, по id.
func SignedWorkflows(k *Key) ([]Workflow, error) {
	defs, err := RawDefinitions()
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(defs))
	for id := range defs {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	var out []Workflow
	for _, id := range ids {
		var generic any
		if err := json.Unmarshal(defs[id], &generic); err != nil {
			return nil, err
		}
		var head struct {
			Version int `json:"version"`
		}
		_ = json.Unmarshal(defs[id], &head)
		sig, err := k.SignJSON(generic)
		if err != nil {
			return nil, err
		}
		out = append(out, Workflow{ID: id, Version: head.Version, Definition: defs[id], Signature: sig})
	}
	return out, nil
}

// ---------- Лицензия ----------

type License struct {
	OrgID      string `json:"orgId"`
	Seats      int    `json:"seats"`
	ValidUntil int64  `json:"validUntil"`
	GraceDays  int    `json:"graceDays"`
	IssuedAt   int64  `json:"issuedAt"`
}

type SignedLicense struct {
	License   License `json:"license"`
	Signature string  `json:"signature"`
}

func (k *Key) IssueLicense(l License) (SignedLicense, error) {
	sig, err := k.SignJSON(l)
	return SignedLicense{l, sig}, err
}

func VerifyLicense(pub ed25519.PublicKey, s SignedLicense) bool {
	return VerifyJSON(pub, s.License, s.Signature)
}
