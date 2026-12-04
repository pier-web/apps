package market

import (
	"bytes"
	"encoding/json"
)

// jsonUnmarshalArrayOrObject: True API отвечает то массивом, то одним объектом.
func jsonUnmarshalArrayOrObject[T any](data []byte, out *[]T) error {
	data = bytes.TrimSpace(data)
	if len(data) > 0 && data[0] == '[' {
		return json.Unmarshal(data, out)
	}
	var one T
	if err := json.Unmarshal(data, &one); err != nil {
		return err
	}
	*out = []T{one}
	return nil
}
