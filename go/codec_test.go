package jserial_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	jserial "github.com/hojin-jeong/jserial/go"
)

func newCodec(t *testing.T) *jserial.Codec {
	t.Helper()
	c, err := jserial.New()
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() {
		if err := c.Close(); err != nil {
			t.Errorf("Close: %v", err)
		}
	})
	return c
}

func mustDecode(t *testing.T, c *jserial.Codec, frame []byte) any {
	t.Helper()
	v, err := c.Decode(frame)
	if err != nil {
		t.Fatalf("Decode: %v", err)
	}
	return v
}

func assertValue(t *testing.T, got, want any) {
	t.Helper()
	switch w := want.(type) {
	case time.Time:
		g, ok := got.(time.Time)
		if !ok {
			t.Fatalf("got %T, want time.Time", got)
		}
		if !g.Equal(w) || g.Location() != time.UTC || g.UnixMilli() != w.UnixMilli() {
			t.Fatalf("got time %v, want %v", g, w)
		}
	case *big.Int:
		g, ok := got.(*big.Int)
		if !ok {
			t.Fatalf("got %T, want *big.Int", got)
		}
		if g.Cmp(w) != 0 {
			t.Fatalf("got %s, want %s", g, w)
		}
	case float64:
		g, ok := got.(float64)
		if !ok {
			t.Fatalf("got %T, want float64", got)
		}
		if math.IsNaN(w) {
			if !math.IsNaN(g) {
				t.Fatalf("got %v, want NaN", g)
			}
			return
		}
		if math.Signbit(g) != math.Signbit(w) || g != w {
			t.Fatalf("got %v, want %v", g, w)
		}
	case jserial.Undefined:
		if _, ok := got.(jserial.Undefined); !ok {
			t.Fatalf("got %T, want jserial.Undefined", got)
		}
	default:
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("got %#v (%T), want %#v (%T)", got, got, want, want)
		}
	}
}

func roundTrip(t *testing.T, c *jserial.Codec, in any) any {
	t.Helper()
	frame, err := c.Encode(in)
	if err != nil {
		t.Fatalf("Encode(%#v): %v", in, err)
	}
	return mustDecode(t, c, frame)
}

func TestRoundTripTable(t *testing.T) {
	c := newCodec(t)
	big5 := big.NewInt(5)
	bigNeg := big.NewInt(-5)
	bigHuge, ok := new(big.Int).SetString("123456789012345678901234567890", 10)
	if !ok {
		t.Fatal("bad big int literal")
	}
	bigHugeNeg, ok := new(big.Int).SetString("-123456789012345678901234567890", 10)
	if !ok {
		t.Fatal("bad big int literal")
	}
	when := time.UnixMilli(1700000000123).UTC()
	ptrInt := 7
	ptrValue := &ptrInt

	tests := []struct {
		name string
		in   any
		want any
	}{
		{"nil", nil, nil},
		{"true", true, true},
		{"false", false, false},
		{"int", int(42), float64(42)},
		{"int8", int8(-5), float64(-5)},
		{"int16", int16(300), float64(300)},
		{"int32", int32(-100000), float64(-100000)},
		{"int64", int64(1) << 40, float64(int64(1) << 40)},
		{"uint", uint(0), float64(0)},
		{"uint8", uint8(255), float64(255)},
		{"uint16", uint16(65535), float64(65535)},
		{"uint32", uint32(1) << 30, float64(uint32(1) << 30)},
		{"uint64", uint64(1) << 52, float64(uint64(1) << 52)},
		{"float32", float32(1.5), float64(1.5)},
		{"float64", float64(1.25), float64(1.25)},
		{"negative float", -3.5, -3.5},
		{"nan", math.NaN(), math.NaN()},
		{"inf", math.Inf(1), math.Inf(1)},
		{"neg inf", math.Inf(-1), math.Inf(-1)},
		{"empty string", "", ""},
		{"ascii string", "hello world", "hello world"},
		{"unicode string", "héllo 🧪 한글", "héllo 🧪 한글"},
		{"bom string", "\ufeffleading", "\ufeffleading"},
		{"nul string", "a\x00b", "a\x00b"},
		{"broken utf8 string", string([]byte{0xed, 0xa0, 0x80}), "\ufffd\ufffd\ufffd"},
		{"empty bytes", []byte{}, []byte{}},
		{"bytes", []byte{0, 1, 2, 255}, []byte{0, 1, 2, 255}},
		{"nil bytes", []byte(nil), nil},
		{"empty array", []any{}, []any{}},
		{"nil array", []any(nil), nil},
		{"array", []any{float64(1), "x", nil, true, []any{float64(2)}},
			[]any{float64(1), "x", nil, true, []any{float64(2)}}},
		{"int slice", []int{1, 2, 3}, []any{float64(1), float64(2), float64(3)}},
		{"string slice", []string{"a", "b"}, []any{"a", "b"}},
		{"float slice", []float64{1.5, -2.25}, []any{float64(1.5), float64(-2.25)}},
		{"empty map", map[string]any{}, map[string]any{}},
		{"nil map", map[string]any(nil), nil},
		{"map", map[string]any{"b": float64(2), "a": float64(1), "s": "v"},
			map[string]any{"a": float64(1), "b": float64(2), "s": "v"}},
		{"typed map", map[string]int{"x": 7, "y": 8},
			map[string]any{"x": float64(7), "y": float64(8)}},
		{"key alias map", map[myString]bool{"on": true}, map[string]any{"on": true}},
		{"nested", map[string]any{"rows": []any{map[string]any{"k": "v"}}},
			map[string]any{"rows": []any{map[string]any{"k": "v"}}}},
		{"date", when, when},
		{"bigint", big5, big.NewInt(5)},
		{"negative bigint", bigNeg, big.NewInt(-5)},
		{"huge bigint", bigHuge, new(big.Int).Set(bigHuge)},
		{"negative huge bigint", bigHugeNeg, new(big.Int).Set(bigHugeNeg)},
		{"set empty", jserial.Set{}, jserial.Set{}},
		{"set", jserial.Set{float64(1), "x", nil, jserial.Undefined{}},
			jserial.Set{float64(1), "x", nil, jserial.Undefined{}}},
		{"undefined", jserial.Undefined{}, jserial.Undefined{}},
		{"pointer", ptrValue, float64(7)},
		{"nil pointer", (*int)(nil), nil},
		{"bytes alias", bytesAlias{9, 8}, []byte{9, 8}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			assertValue(t, roundTrip(t, c, tc.in), tc.want)
		})
	}
}

type myString string
type bytesAlias []byte

func TestIntegerLimits(t *testing.T) {
	c := newCodec(t)
	bigInt := func(v int64) *big.Int { return big.NewInt(v) }
	bigUint := func(v uint64) *big.Int { return new(big.Int).SetUint64(v) }
	const safe = int64(1) << 53
	tests := []struct {
		name string
		in   any
		want any
	}{
		{"int64 +2^53 number", safe, float64(safe)},
		{"int64 -2^53 number", -safe, float64(-safe)},
		{"int64 2^53+1 bigint", safe + 1, bigInt(safe + 1)},
		{"int64 -2^53-1 bigint", -safe - 1, bigInt(-safe - 1)},
		{"int64 max bigint", int64(math.MaxInt64), bigInt(math.MaxInt64)},
		{"int64 min bigint", int64(math.MinInt64), bigInt(math.MinInt64)},
		{"uint64 2^53 number", uint64(safe), float64(safe)},
		{"uint64 2^53+1 bigint", uint64(safe) + 1, bigUint(uint64(safe) + 1)},
		{"uint64 max bigint", uint64(math.MaxUint64), bigUint(math.MaxUint64)},
		{"uint 2^53+2 bigint", uint(safe) + 2, bigUint(uint64(safe) + 2)},
		{"int 2^53+3 bigint", int(safe) + 3, bigInt(safe + 3)},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			assertValue(t, roundTrip(t, c, tc.in), tc.want)
		})
	}
}

func TestBigIntBoundaryFrames(t *testing.T) {
	c := newCodec(t)
	// Frames written by jserial 0.2.8 and by the new JS host for each
	// boundary value. Both sets are kept so a future encoder change stays
	// covered. Decoding them exercises the signed 8-byte and unsigned 9-byte
	// BIGINT tape nodes produced from msgpack int64/uint64 values.
	framesFrom028 := []struct{ decimal, hex string }{
		{"0", "0101090a90d30000000000000000"},
		{"1", "0101090a90d30000000000000001"},
		{"-1", "0101090a90d3ffffffffffffffff"},
		{"2147483648", "0101090a90d30000000080000000"},
		{"-2147483648", "0101090a90d3ffffffff80000000"},
		{"9007199254740992", "0101090a90d30020000000000000"},
		{"-9007199254740992", "0101090a90d3ffe0000000000000"},
		{"9223372036854775807", "0101090a90d37fffffffffffffff"},
		{"9223372036854775808", "0101090a90cf8000000000000000"},
		{"-9223372036854775808", "0101090a90d38000000000000000"},
		{"-9223372036854775809", "0101120f33d842ff0100807fffffffffffffff"},
		{"18446744073709551615", "0101090a90cfffffffffffffffff"},
		{"18446744073709551616", "0101121032d84200010090010000000000000000"},
	}
	framesFromNewJS := []struct{ decimal, hex string }{
		{"0", "0101090a90d30000000000000000"},
		{"1", "0101090a90d30000000000000001"},
		{"-1", "0101090a90d3ffffffffffffffff"},
		{"2147483648", "0101090a90d30000000080000000"},
		{"-2147483648", "0101090a90d3ffffffff80000000"},
		{"9007199254740992", "0101090a90d30020000000000000"},
		{"-9007199254740992", "0101090a90d3ffe0000000000000"},
		{"9223372036854775807", "0101090a90d37fffffffffffffff"},
		{"9223372036854775808", "0101090a90cf8000000000000000"},
		{"-9223372036854775808", "0101090a90d38000000000000000"},
		{"-9223372036854775809", "0101120f33d842ff0100807fffffffffffffff"},
		{"18446744073709551615", "0101090a90cfffffffffffffffff"},
		{"18446744073709551616", "0101121032d84200010090010000000000000000"},
	}
	sources := []struct {
		name   string
		frames []struct{ decimal, hex string }
	}{
		{"0.2.8", framesFrom028},
		{"new JS", framesFromNewJS},
	}
	for _, source := range sources {
		for _, tc := range source.frames {
			t.Run(source.name+"/"+tc.decimal, func(t *testing.T) {
				frame := decodeHex(t, tc.hex)
				want, ok := new(big.Int).SetString(tc.decimal, 10)
				if !ok {
					t.Fatalf("bad big int literal %q", tc.decimal)
				}
				assertValue(t, mustDecode(t, c, frame), want)
				jsonData, err := c.DecodeJSON(frame)
				if err != nil {
					t.Fatalf("DecodeJSON: %v", err)
				}
				if string(jsonData) != tc.decimal {
					t.Fatalf("DecodeJSON = %s, want %s", jsonData, tc.decimal)
				}
				encoded, err := c.Encode(want)
				if err != nil {
					t.Fatalf("Encode: %v", err)
				}
				assertValue(t, mustDecode(t, c, encoded), want)
				encodedJSON, err := c.DecodeJSON(encoded)
				if err != nil {
					t.Fatalf("DecodeJSON encoded: %v", err)
				}
				if string(encodedJSON) != tc.decimal {
					t.Fatalf("DecodeJSON encoded = %s, want %s", encodedJSON, tc.decimal)
				}
			})
		}
	}
}

func TestUnsupportedGoValues(t *testing.T) {
	c := newCodec(t)
	cycleMap := map[string]any{}
	cycleMap["self"] = cycleMap
	cycleSlice := make([]any, 1)
	cycleSlice[0] = cycleSlice
	var cyclePtr any
	cyclePtr = &cyclePtr

	cases := []struct {
		name string
		in   any
		want string
	}{
		{"struct", struct{ A int }{1}, "use Marshal"},
		{"channel", make(chan int), "unsupported Go type"},
		{"func", func() {}, "unsupported Go type"},
		{"complex", complex(1, 2), "unsupported Go type"},
		{"int key map", map[int]string{1: "a"}, "map key"},
		{"array", [2]int{1, 2}, "unsupported Go type"},
		{"cyclic map", cycleMap, "cyclic value"},
		{"cyclic slice", cycleSlice, "cyclic value"},
		{"cyclic pointer", cyclePtr, "cyclic value"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := c.Encode(tc.in); err == nil {
				t.Fatalf("Encode(%s) succeeded, want error", tc.name)
			} else if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error %q does not contain %q", err, tc.want)
			}
			assertValue(t, roundTrip(t, c, map[string]any{"ok": true}), map[string]any{"ok": true})
		})
	}
}

func TestSharedBackingSlices(t *testing.T) {
	c := newCodec(t)

	shared := []any{float64(1), nil}
	shared[1] = shared[:1]
	assertValue(t, roundTrip(t, c, shared), []any{float64(1), []any{float64(1)}})

	set := jserial.Set{float64(2), nil}
	set[1] = set[:1]
	assertValue(t, roundTrip(t, c, set), jserial.Set{float64(2), jserial.Set{float64(2)}})

	cycleSlice := make([]any, 2)
	cycleSlice[0] = cycleSlice[:1]
	if _, err := c.Encode(cycleSlice); err == nil || !strings.Contains(err.Error(), "cyclic value") {
		t.Fatalf("Encode(cyclic slice) error = %v, want cyclic value", err)
	}
	cycleSet := make(jserial.Set, 1)
	cycleSet[0] = cycleSet
	if _, err := c.Encode(cycleSet); err == nil || !strings.Contains(err.Error(), "cyclic value") {
		t.Fatalf("Encode(cyclic Set) error = %v, want cyclic value", err)
	}
}

func TestMapKeyNormalizationCollision(t *testing.T) {
	c := newCodec(t)

	if _, err := c.Encode(map[string]int{"\xff": 1, "\xfe": 2}); err == nil {
		t.Fatal("Encode accepted map keys that collide after UTF-8 normalization")
	} else if !strings.Contains(err.Error(), "duplicate map key") {
		t.Fatalf("error = %v, want duplicate map key", err)
	}

	got := roundTrip(t, c, map[string]int{"\xff": 1})
	assertValue(t, got, map[string]any{"\uFFFD": float64(1)})
}

func TestOutOfRangeTime(t *testing.T) {
	c := newCodec(t)
	far := time.Date(300000, 1, 1, 0, 0, 0, 0, time.UTC)
	if _, err := c.Encode(far); err == nil {
		t.Fatal("Encode accepted a time outside JS Date range")
	}
}

type sampleRecord struct {
	ID    int64     `json:"id"`
	Name  string    `json:"name"`
	When  time.Time `json:"when"`
	Data  []byte    `json:"data"`
	Tags  []string  `json:"tags"`
	Count uint64    `json:"count"`
}

func TestStructMarshal(t *testing.T) {
	c := newCodec(t)
	in := sampleRecord{
		ID:    9007199254740993,
		Name:  "한글 🧪",
		When:  time.Date(2023, 11, 14, 22, 13, 20, 123000000, time.UTC),
		Data:  []byte{0, 1, 2, 255},
		Tags:  []string{"a", "b"},
		Count: 42,
	}
	frame, err := c.Marshal(in)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	var out sampleRecord
	if err := c.Unmarshal(frame, &out); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	if out.ID != in.ID || out.Name != in.Name || out.Count != in.Count ||
		!out.When.Equal(in.When) || out.When.Location() != time.UTC ||
		!bytes.Equal(out.Data, in.Data) || !reflect.DeepEqual(out.Tags, in.Tags) {
		t.Fatalf("round-trip mismatch:\n got %+v\nwant %+v", out, in)
	}

	var generic map[string]any
	if err := c.Unmarshal(frame, &generic); err != nil {
		t.Fatalf("Unmarshal generic: %v", err)
	}
	if generic["id"] == nil || generic["name"] != in.Name {
		t.Fatalf("generic decode = %#v", generic)
	}

	if _, err := c.EncodeJSON([]byte("{bad json")); err == nil {
		t.Fatal("EncodeJSON accepted invalid JSON")
	}
	if _, err := c.Marshal(make(chan int)); err == nil {
		t.Fatal("Marshal accepted a channel")
	}
	if err := c.Unmarshal([]byte{0xff, 0xff}, &out); err == nil {
		t.Fatal("Unmarshal accepted a corrupt frame")
	}
}

func TestConcurrentUse(t *testing.T) {
	shared := newCodec(t)
	other := newCodec(t)

	// Multiple codecs use separate WASM instances over the shared module.
	frame, err := shared.Encode(map[string]any{"codec": "a"})
	if err != nil {
		t.Fatal(err)
	}
	assertValue(t, mustDecode(t, other, frame), map[string]any{"codec": "a"})

	const workers = 8
	const iterations = 40
	var wg sync.WaitGroup
	errc := make(chan error, workers)
	for w := range workers {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for i := range iterations {
				in := map[string]any{
					"worker": float64(w),
					"iter":   float64(i),
					"text":   fmt.Sprintf("value-%d-%d", w, i),
					"list":   []any{true, nil, float64(i)},
				}
				frame, err := shared.Encode(in)
				if err != nil {
					errc <- err
					return
				}
				got, err := shared.Decode(frame)
				if err != nil {
					errc <- err
					return
				}
				if !reflect.DeepEqual(got, in) {
					errc <- fmt.Errorf("worker %d iter %d: got %#v want %#v", w, i, got, in)
					return
				}
				jsonFrame, err := shared.Marshal(in)
				if err != nil {
					errc <- err
					return
				}
				var out map[string]any
				if err := shared.Unmarshal(jsonFrame, &out); err != nil {
					errc <- err
					return
				}
				if out["text"] != in["text"] {
					errc <- fmt.Errorf("worker %d iter %d: json text mismatch", w, i)
					return
				}
			}
		}(w)
	}
	wg.Wait()
	close(errc)
	for err := range errc {
		t.Fatal(err)
	}
}

func TestCorruptFrames(t *testing.T) {
	c := newCodec(t)
	good := map[string]any{"a": float64(1), "b": "two", "c": []any{true, nil}}
	goodFrame, err := c.Encode(good)
	if err != nil {
		t.Fatal(err)
	}
	if len(goodFrame) < 4 {
		t.Fatalf("unexpected short frame: %x", goodFrame)
	}

	badHeader := append([]byte(nil), goodFrame...)
	badHeader[0] = 0xff
	junk := make([]byte, 128)
	for i := range junk {
		junk[i] = byte(i*37 + 11)
	}
	junk[0] = 0xff
	junk[1] = 0xff

	var corrupt [][]byte
	corrupt = append(corrupt, nil, []byte{}, []byte{1}, []byte{0, 0}, []byte{0, 0, 0, 0},
		badHeader, junk, []byte("not a jserial frame"))
	for n := range len(goodFrame) {
		corrupt = append(corrupt, goodFrame[:n])
	}

	for i, frame := range corrupt {
		_, err := c.Decode(frame)
		if err == nil {
			t.Fatalf("corrupt case %d (%x) decoded without error", i, frame)
		}
		if strings.Contains(err.Error(), "trap") {
			t.Fatalf("corrupt case %d trapped the core: %v", i, err)
		}
		if _, err := c.DecodeJSON(frame); err == nil {
			t.Fatalf("corrupt case %d (%x) decoded as JSON without error", i, frame)
		}
		got := roundTrip(t, c, good)
		assertValue(t, got, good)
	}
}

func TestMoreShapesThanCacheBound(t *testing.T) {
	c := newCodec(t)
	buildBatch := func(prefix string, n int) []any {
		out := make([]any, n)
		for i := range n {
			out[i] = map[string]any{fmt.Sprintf("%s-%d", prefix, i): float64(i)}
		}
		return out
	}
	check := func(value []any) {
		t.Helper()
		frame, err := c.Encode(value)
		if err != nil {
			t.Fatalf("Encode: %v", err)
		}
		assertValue(t, mustDecode(t, c, frame), value)
		jsonFrame, err := c.Marshal(value)
		if err != nil {
			t.Fatalf("Marshal: %v", err)
		}
		var out []any
		if err := c.Unmarshal(jsonFrame, &out); err != nil {
			t.Fatalf("Unmarshal: %v", err)
		}
		assertValue(t, out, value)
	}
	check(buildBatch("shape-a", 300))
	check(buildBatch("shape-b", 300))

	// Exceed the shape cache's key-byte bound with one wide shape too.
	wide := make(map[string]any, 160)
	for i := range 160 {
		wide[strings.Repeat("k", 1000)+fmt.Sprintf("%d", i)] = float64(i)
	}
	frame, err := c.Encode(wide)
	if err != nil {
		t.Fatalf("Encode wide: %v", err)
	}
	assertValue(t, mustDecode(t, c, frame), wide)
}

func TestClose(t *testing.T) {
	c, err := jserial.New()
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if err := c.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}
	if _, err := c.Encode(1); err == nil {
		t.Fatal("Encode after Close succeeded")
	}
	if _, err := c.Decode([]byte{1, 1}); err == nil {
		t.Fatal("Decode after Close succeeded")
	}
}

func TestDecodeJSONConventions(t *testing.T) {
	c := newCodec(t)
	frame, err := c.Encode(map[string]any{"u": jserial.Undefined{}, "d": time.UnixMilli(0).UTC()})
	if err != nil {
		t.Fatal(err)
	}
	data, err := c.DecodeJSON(frame)
	if err != nil {
		t.Fatalf("DecodeJSON: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatalf("json.Unmarshal(%s): %v", data, err)
	}
	if _, ok := out["u"]; ok {
		t.Fatalf("undefined object member was not dropped: %s", data)
	}
	if out["d"] != "1970-01-01T00:00:00.000Z" {
		t.Fatalf("date JSON = %v (%s)", out["d"], data)
	}

	arrayFrame, err := c.Encode([]any{jserial.Undefined{}})
	if err != nil {
		t.Fatal(err)
	}
	data, err = c.DecodeJSON(arrayFrame)
	if err != nil {
		t.Fatalf("DecodeJSON array: %v", err)
	}
	if string(data) != "[null]" {
		t.Fatalf("array undefined JSON = %s", data)
	}

	if _, err := c.DecodeJSON([]byte{0xff, 0xff, 0xff}); err == nil {
		t.Fatal("DecodeJSON accepted corrupt frame")
	}
}
