package coord

import (
	"crypto/rand"
	"math/big"
	"strconv"
	"sync"
)

const b32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

var (
	ulidMu   sync.Mutex
	ulidLast int64 = -1
	ulidRand [10]byte
)

// ULID — как ulid() из events.js: монотонен внутри одной миллисекунды.
func ULID(nowMs int64) string {
	ulidMu.Lock()
	defer ulidMu.Unlock()
	if nowMs == ulidLast {
		for i := len(ulidRand) - 1; i >= 0; i-- {
			if ulidRand[i] == 255 {
				ulidRand[i] = 0
				continue
			}
			ulidRand[i]++
			break
		}
	} else {
		_, _ = rand.Read(ulidRand[:])
	}
	ulidLast = nowMs
	var time [10]byte
	t := nowMs
	for i := 9; i >= 0; i-- {
		time[i] = b32[t%32]
		t /= 32
	}
	bits := new(big.Int).SetBytes(ulidRand[:])
	var r [16]byte
	mask := big.NewInt(31)
	for i := 15; i >= 0; i-- {
		r[i] = b32[new(big.Int).And(bits, mask).Int64()]
		bits.Rsh(bits, 5)
	}
	return string(time[:]) + string(r[:])
}

func formatInt(n int64) string { return strconv.FormatInt(n, 10) }
