package secret

import (
	"encoding/base64"
	"strings"
	"testing"
)

func TestSealBoundToOrg(t *testing.T) {
	c, err := New(base64.StdEncoding.EncodeToString([]byte(strings.Repeat("k", 32))))
	if err != nil {
		t.Fatal(err)
	}
	s, _ := c.Seal("A", "wb", []byte("token"))
	if strings.Contains(s, "token") {
		t.Fatal("открытый текст в шифртексте")
	}
	if p, err := c.Open("A", "wb", s); err != nil || string(p) != "token" {
		t.Fatal(err, string(p))
	}
	if _, err := c.Open("B", "wb", s); err == nil {
		t.Fatal("шифртекст организации A открылся для B")
	}
	if _, err := New("short"); err == nil {
		t.Fatal("короткий ключ принят")
	}
}
