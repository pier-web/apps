package sign

import (
	"encoding/json"
	"os"
	"os/exec"
	"testing"
)

func TestSignAndVerifyDefinitions(t *testing.T) {
	k, _ := Generate()
	list, err := SignedWorkflows(k)
	if err != nil || len(list) == 0 {
		t.Fatal(err, len(list))
	}
	for _, w := range list {
		var def any
		_ = json.Unmarshal(w.Definition, &def)
		if !VerifyJSON(k.Public(), def, w.Signature) {
			t.Fatal("подпись не сходится")
		}
		// Порядок ключей не влияет: переупорядоченный JSON подписан тем же текстом.
		var m map[string]any
		_ = json.Unmarshal(w.Definition, &m)
		m["version"] = float64(w.Version + 1)
		if VerifyJSON(k.Public(), m, w.Signature) {
			t.Fatal("правка определения не сломала подпись")
		}
	}
}

func TestLicenseSignature(t *testing.T) {
	k, _ := Generate()
	s, _ := k.IssueLicense(License{OrgID: "A", Seats: 2, ValidUntil: 10, GraceDays: 3, IssuedAt: 1})
	if !VerifyLicense(k.Public(), s) {
		t.Fatal("лицензия не проверяется")
	}
	s.License.Seats = 50
	if VerifyLicense(k.Public(), s) {
		t.Fatal("подделанные места приняты")
	}
}

// Определение FBS — копия src/packplace/workflows.js; расхождение ловим здесь.
func TestFBSMatchesJS(t *testing.T) {
	const src = "../../../../src/packplace/workflows.js"
	if _, err := os.Stat(src); err != nil {
		t.Skip("нет src/packplace/workflows.js рядом (тест запускается внутри репозитория apps.bythe.net)")
	}
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("нет node: сравнение с workflows.js пропущено")
	}
	out, err := exec.Command("node", "--input-type=module", "-e",
		`import {WORKFLOWS} from "`+mustAbs(t, src)+`"; process.stdout.write(JSON.stringify(WORKFLOWS))`).Output()
	if err != nil {
		t.Fatal(err)
	}
	var js map[string]any
	if err := json.Unmarshal(out, &js); err != nil {
		t.Fatal(err)
	}
	defs, _ := RawDefinitions()
	k, _ := Generate()
	for id, def := range js {
		raw, ok := defs[id]
		if !ok {
			t.Fatalf("в Go нет определения %s", id)
		}
		var goDef any
		_ = json.Unmarshal(raw, &goDef)
		a, _ := k.SignJSON(def)
		b, _ := k.SignJSON(goDef)
		_ = a
		_ = b
		// Ed25519 детерминирован: равные подписи — равный канонический текст.
		if a != b {
			t.Fatalf("определение %s разошлось с workflows.js — пересоберите JSON (см. README)", id)
		}
	}
}

func mustAbs(t *testing.T, p string) string {
	t.Helper()
	abs, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	return abs + "/" + p
}
