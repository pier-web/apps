// Package canon — канонический JSON, одинаковый с canonical() из journal.js.
//
// Хеш цепочки журнала и подпись определений считаются над текстом, который
// должны воспроизвести две реализации (JS на рабочем месте и Go здесь) до
// байта. Поэтому здесь свой сериализатор, а не encoding/json: тот экранирует
// <, > и & (JS — нет), а ключи сортирует по байтам UTF-8, тогда как JS — по
// кодовым единицам UTF-16.
package canon

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strconv"
	"unicode/utf16"
	"unicode/utf8"
)

// Marshal разбирает JSON-текст и возвращает его канонический вид.
func Marshal(raw []byte) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	return Value(v)
}

// Of сериализует произвольное значение Go через JSON и канонизирует.
func Of(v any) ([]byte, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return Marshal(raw)
}

// Value канонизирует уже разобранное значение (число — json.Number или float64).
func Value(v any) ([]byte, error) {
	var b bytes.Buffer
	if err := write(&b, v); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

func write(b *bytes.Buffer, v any) error {
	switch t := v.(type) {
	case nil:
		b.WriteString("null")
	case bool:
		if t {
			b.WriteString("true")
		} else {
			b.WriteString("false")
		}
	case string:
		quote(b, t)
	case json.Number:
		b.WriteString(number(t.String()))
	case float64:
		b.WriteString(jsFloat(t))
	case []any:
		b.WriteByte('[')
		for i, e := range t {
			if i > 0 {
				b.WriteByte(',')
			}
			if err := write(b, e); err != nil {
				return err
			}
		}
		b.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool { return less16(keys[i], keys[j]) })
		b.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				b.WriteByte(',')
			}
			quote(b, k)
			b.WriteByte(':')
			if err := write(b, t[k]); err != nil {
				return err
			}
		}
		b.WriteByte('}')
	default:
		return fmt.Errorf("canon: неподдерживаемый тип %T", v)
	}
	return nil
}

// less16 сравнивает строки по кодовым единицам UTF-16, как Array.prototype.sort в JS.
func less16(a, b string) bool {
	ua, ub := utf16.Encode([]rune(a)), utf16.Encode([]rune(b))
	for i := 0; i < len(ua) && i < len(ub); i++ {
		if ua[i] != ub[i] {
			return ua[i] < ub[i]
		}
	}
	return len(ua) < len(ub)
}

// quote — JSON.stringify для строки: экранируются ", \, управляющие символы;
// всё остальное, включая <, > и U+2028, остаётся как есть.
func quote(b *bytes.Buffer, s string) {
	b.WriteByte('"')
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		switch {
		case r == '"':
			b.WriteString(`\"`)
		case r == '\\':
			b.WriteString(`\\`)
		case r == '\b':
			b.WriteString(`\b`)
		case r == '\f':
			b.WriteString(`\f`)
		case r == '\n':
			b.WriteString(`\n`)
		case r == '\r':
			b.WriteString(`\r`)
		case r == '\t':
			b.WriteString(`\t`)
		case r < 0x20:
			fmt.Fprintf(b, `\u%04x`, r)
		case r == utf8.RuneError && size == 1:
			b.WriteString(`�`)
		default:
			b.WriteString(s[i : i+size])
		}
		i += size
	}
	b.WriteByte('"')
}

// number переводит литерал числа в вид JS: целые — без точки и экспоненты.
func number(lit string) string {
	if i, err := strconv.ParseInt(lit, 10, 64); err == nil && i > -(1<<53) && i < 1<<53 {
		return strconv.FormatInt(i, 10)
	}
	f, err := strconv.ParseFloat(lit, 64)
	if err != nil {
		return lit
	}
	return jsFloat(f)
}

func jsFloat(f float64) string {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return "null"
	}
	if f == 0 {
		return "0"
	}
	abs := math.Abs(f)
	if abs >= 1e21 || abs < 1e-6 {
		s := strconv.FormatFloat(f, 'e', -1, 64)
		// Go печатает e+06 / e-07, JS — e+6 / e-7.
		if i := bytes.IndexByte([]byte(s), 'e'); i >= 0 {
			mant, exp := s[:i], s[i+1:]
			sign := exp[0]
			digits := bytes.TrimLeft([]byte(exp[1:]), "0")
			if len(digits) == 0 {
				digits = []byte("0")
			}
			return mant + "e" + string(sign) + string(digits)
		}
		return s
	}
	return strconv.FormatFloat(f, 'f', -1, 64)
}

// SHA256Hex — SHA-256 текста в hex.
func SHA256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
