package coord

import (
	"context"
	"encoding/json"

	"packplace/internal/sign"
)

// ActivationTTLMs — сколько место держит лицензию без нового вызова activate:
// смена, с запасом. Явное освобождение — Deactivate.
const ActivationTTLMs = 16 * 3600 * 1000

func (c *Coordinator) License(ctx context.Context, org string) (*sign.SignedLicense, error) {
	var row *LicenseRow
	if err := c.Store.View(ctx, org, func(tx Tx) (err error) { row, err = tx.License(); return }); err != nil || row == nil {
		return nil, err
	}
	var s sign.SignedLicense
	if err := json.Unmarshal([]byte(row.License), &s.License); err != nil {
		return nil, err
	}
	s.Signature = row.Signature
	return &s, nil
}

// PutLicense принимает лицензию издателя: подпись и организация проверяются.
func (c *Coordinator) PutLicense(ctx context.Context, org string, s sign.SignedLicense) error {
	if c.Issuer == nil {
		return Err("license.invalid", "reason", "issuerKeyNotConfigured")
	}
	if s.License.OrgID != org || !sign.VerifyLicense(c.Issuer, s) {
		return Err("license.invalid")
	}
	raw, _ := json.Marshal(s.License)
	return c.update(ctx, org, func(tx Tx) error {
		return tx.PutLicense(LicenseRow{License: string(raw), Signature: s.Signature}, c.Now())
	})
}

type Activated struct {
	OK     bool `json:"ok"`
	Active int  `json:"active"`
	Seats  int  `json:"seats"`
}

// Activate — место занимает лицензию на смену (ТЗ 9.1). Превышение числа мест —
// license.seatsExceeded; истёкшая лицензия не открывает новые смены
// (license.expired), но начатая смена продолжается: сборка проверок лицензии
// не делает вовсе.
func (c *Coordinator) Activate(ctx context.Context, org, workstation, shift string) (*Activated, error) {
	if shift == "" {
		shift = "-"
	}
	var out *Activated
	err := c.update(ctx, org, func(tx Tx) error {
		acts, err := tx.Activations(c.Now())
		if err != nil {
			return err
		}
		mine := false
		for _, a := range acts {
			if a.Workstation == workstation {
				mine = true
			}
		}
		if c.LicenseOff {
			if !mine {
				acts = append(acts, Activation{Workstation: workstation})
			}
			out = &Activated{true, len(acts), 0}
			return tx.PutActivation(Activation{Workstation: workstation, Shift: shift, ExpiresAt: c.Now() + ActivationTTLMs}, c.Now())
		}
		row, err := tx.License()
		if err != nil {
			return err
		}
		if row == nil {
			return Err("license.missing")
		}
		var lic sign.License
		if err := json.Unmarshal([]byte(row.License), &lic); err != nil {
			return err
		}
		graceEnd := lic.ValidUntil + int64(lic.GraceDays)*24*3600*1000
		if c.Now() > graceEnd {
			return Err("license.expired", "validUntil", lic.ValidUntil)
		}
		if !mine && len(acts) >= lic.Seats {
			return Err("license.seatsExceeded", "seats", lic.Seats, "active", len(acts))
		}
		if !mine {
			acts = append(acts, Activation{Workstation: workstation})
		}
		out = &Activated{true, len(acts), lic.Seats}
		return tx.PutActivation(Activation{Workstation: workstation, Shift: shift, ExpiresAt: c.Now() + ActivationTTLMs}, c.Now())
	})
	return out, err
}

// Deactivate освобождает лицензию в конце смены или при замене ПК.
func (c *Coordinator) Deactivate(ctx context.Context, org, workstation string) error {
	return c.update(ctx, org, func(tx Tx) error { return tx.DeleteActivations(workstation) })
}
