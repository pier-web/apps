package canon

import "testing"

func TestCanonicalMatchesJS(t *testing.T) {
	// Ожидаемые строки получены из canonical() в journal.js (node 24).
	cases := map[string]string{
		`{"b":1,"a":[true,null,"x<y>& "],"c":{"z":1.5,"y":"\u001d"}}`: `{"a":[true,null,"x<y>&` + " " + `"],"b":1,"c":{"y":"\u001d","z":1.5}}`,
		`{"k":1.0,"é":2,"😀":3,"￿":4}`:                                 `{"k":1,"é":2,"😀":3,"￿":4}`,
		`[1e3,-0,0.000001,1e21]`:                                      `[1000,0,0.000001,1e+21]`,
	}
	for in, want := range cases {
		got, err := Marshal([]byte(in))
		if err != nil {
			t.Fatal(err)
		}
		if string(got) != want {
			t.Errorf("%s\n got  %s\n want %s", in, got, want)
		}
	}
}
