// Package secret — шифрование токенов площадок и ГИС МТ ключом сервера.
//
// AES-256-GCM; в AAD кладётся организация и вид секрета, чтобы шифртекст одной
// организации нельзя было переложить в строку другой (в БД это одна колонка).
package secret

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
)

type Cipher struct{ aead cipher.AEAD }

// New принимает ключ в base64 (32 байта).
func New(keyB64 string) (*Cipher, error) {
	key, err := base64.StdEncoding.DecodeString(keyB64)
	if err != nil || len(key) != 32 {
		return nil, errors.New("secret: ключ — 32 байта в base64 (openssl rand -base64 32)")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &Cipher{aead}, nil
}

func aad(org, kind string) []byte { return []byte(org + "\x00" + kind) }

func (c *Cipher) Seal(org, kind string, plain []byte) (string, error) {
	nonce := make([]byte, c.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(c.aead.Seal(nonce, nonce, plain, aad(org, kind))), nil
}

func (c *Cipher) Open(org, kind, sealed string) ([]byte, error) {
	raw, err := base64.StdEncoding.DecodeString(sealed)
	if err != nil || len(raw) < c.aead.NonceSize() {
		return nil, errors.New("secret: повреждённый шифртекст")
	}
	n := c.aead.NonceSize()
	plain, err := c.aead.Open(nil, raw[:n], raw[n:], aad(org, kind))
	if err != nil {
		return nil, fmt.Errorf("secret: не расшифровать (другой ключ сервера?): %w", err)
	}
	return plain, nil
}
