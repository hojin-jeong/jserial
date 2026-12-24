package jserial_test

import (
	"encoding/hex"
	"errors"
	"math/big"
	"strings"
	"testing"
	"time"

	jserial "github.com/hojin-jeong/jserial/go"
)

// Frames below were produced by jserial 0.2.8 with
// new JsonSerializer({ options: { copyBuffers: true } }).
const (
	frameBasic       = "01011a1cf00bd4724093a161a162a16301a2686993c3c0cb3ff8000000000000"
	frameDate        = "01010a0ba0d7ff1d5353006553f100"
	frameBigInt      = "0101090a90d30020000000000001"
	frameBigIntNeg   = "01011214f003d842fffffffe7116f0093c8c1f11b1c0f52e"
	frameSet         = "0101080980d473009301a178c0"
	frameUint8       = "0101080980c7057401000102ff"
	frameString      = "01010c0dc0ab68c3a96c6c6f20f09fa7aa"
	frameRegExp      = "01010c0dc0d4780092a461622b63a26769"
	frameError       = "01011214f003d4650093a54572726f72a4626f6f6dd40000"
	frameInvalidDate = "0101030430d4ffff"
	frameFloat32     = "01010c0dc0c70974070000c03f000000c0"
	frameInt8        = "0101060760c7037400ff02"
	frameUint8Typed  = "0101070870c7047401070809"
	frameArrayBuffer = "0101070870c7047410010203"
	frameDataView    = "0101060760c70374110405"
	frameCustom      = "01010a0ba0d40b00d4724091a17801"
)

func decodeHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatalf("hex.DecodeString(%q): %v", s, err)
	}
	return b
}

func TestCustomExtensionFrames(t *testing.T) {
	c := newCodec(t)
	good := decodeHex(t, frameBasic)
	goodValue, err := c.Decode(good)
	if err != nil {
		t.Fatalf("Decode basic: %v", err)
	}
	const want = "custom class (extension 0x01)"
	// Frames produced by jserial 0.2.8 for a custom class extension with type 1:
	// pack/unpack payloads of several lengths and write/read markers with a
	// child value, at the top level and nested in arrays and objects.
	frames := []struct {
		name  string
		frame string
	}{
		{"pack empty", "0101030430c70001"},
		{"pack one byte", "0101030430d40105"},
		{"pack two bytes", "0101040540d5010506"},
		{"pack three bytes", "0101060760c70301050607"},
		{"pack sixteen bytes", "01011214f003d8010102030405060708090a0b0c0d0e0f10"},
		{"write read", "01010a0ba0d40100d4724091a16107"},
		{"array pack", "010104054091d40105"},
		{"object pack", "0101090a90d4724091a16bd40105"},
		{"array write read", "01010b0cb091d40100d4724091a16107"},
		{"object write read", "01011012f001d4724091a16bd40100d4724191a16107"},
	}
	for _, tc := range frames {
		t.Run(tc.name, func(t *testing.T) {
			frame := decodeHex(t, tc.frame)
			_, err := c.Decode(frame)
			var target *jserial.UnsupportedTypeError
			if !errors.As(err, &target) || target.Type != want {
				t.Fatalf("Decode error = %v, want UnsupportedTypeError %q", err, want)
			}
			if !strings.Contains(err.Error(), want) {
				t.Fatalf("error %q does not name %q", err, want)
			}
			got, err := c.Decode(good)
			if err != nil {
				t.Fatalf("Decode after error: %v", err)
			}
			assertValue(t, got, goodValue)

			target = nil
			_, err = c.DecodeJSON(frame)
			if !errors.As(err, &target) || target.Type != want {
				t.Fatalf("DecodeJSON error = %v, want UnsupportedTypeError %q", err, want)
			}
			got, err = c.Decode(good)
			if err != nil {
				t.Fatalf("Decode after JSON error: %v", err)
			}
			assertValue(t, got, goodValue)
		})
	}
}

func TestFixedFramesFromJS028(t *testing.T) {
	c := newCodec(t)
	bigNeg, ok := new(big.Int).SetString("-123456789012345678901234567890", 10)
	if !ok {
		t.Fatal("bad big int literal")
	}
	cases := []struct {
		name  string
		frame string
		want  any
	}{
		{"basic", frameBasic, map[string]any{
			"a": float64(1), "b": "hi",
			"c": []any{true, nil, float64(1.5)},
		}},
		{"date", frameDate, time.UnixMilli(1700000000123).UTC()},
		{"bigint", frameBigInt, big.NewInt(9007199254740993)},
		{"bigint negative", frameBigIntNeg, bigNeg},
		{"set", frameSet, jserial.Set{float64(1), "x", nil}},
		{"uint8array", frameUint8, []byte{0, 1, 2, 255}},
		{"string", frameString, "héllo 🧪"},
		{"uint8array typed ext", frameUint8Typed, []byte{7, 8, 9}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			frame := decodeHex(t, tc.frame)
			got, err := c.Decode(frame)
			if err != nil {
				t.Fatalf("Decode: %v", err)
			}
			assertValue(t, got, tc.want)
		})
	}

	// JSON text conventions for a 0.2.8 frame.
	jsonData, err := c.DecodeJSON(decodeHex(t, frameBasic))
	if err != nil {
		t.Fatalf("DecodeJSON basic: %v", err)
	}
	if !strings.Contains(string(jsonData), `"a":1`) || !strings.Contains(string(jsonData), `"b":"hi"`) {
		t.Fatalf("basic JSON = %s", jsonData)
	}
	jsonData, err = c.DecodeJSON(decodeHex(t, frameUint8))
	if err != nil {
		t.Fatalf("DecodeJSON uint8: %v", err)
	}
	if string(jsonData) != `"AAEC/w=="` {
		t.Fatalf("binary JSON = %s", jsonData)
	}
	jsonData, err = c.DecodeJSON(decodeHex(t, frameDate))
	if err != nil {
		t.Fatalf("DecodeJSON date: %v", err)
	}
	if string(jsonData) != `"2023-11-14T22:13:20.123Z"` {
		t.Fatalf("date JSON = %s", jsonData)
	}
	jsonData, err = c.DecodeJSON(decodeHex(t, frameSet))
	if err != nil {
		t.Fatalf("DecodeJSON set: %v", err)
	}
	if string(jsonData) != `[1,"x",null]` {
		t.Fatalf("set JSON = %s", jsonData)
	}
	jsonData, err = c.DecodeJSON(decodeHex(t, frameBigInt))
	if err != nil {
		t.Fatalf("DecodeJSON bigint: %v", err)
	}
	if string(jsonData) != `9007199254740993` {
		t.Fatalf("bigint JSON = %s", jsonData)
	}

	// Invalid Date becomes null in JSON text, but is an explicit error in a
	// value tree.
	jsonData, err = c.DecodeJSON(decodeHex(t, frameInvalidDate))
	if err != nil {
		t.Fatalf("DecodeJSON invalid date: %v", err)
	}
	if string(jsonData) != "null" {
		t.Fatalf("invalid date JSON = %s", jsonData)
	}

	unsupported := []struct {
		name  string
		frame string
		kind  string
	}{
		{"regexp", frameRegExp, "RegExp"},
		{"error", frameError, "Error"},
		{"invalid date", frameInvalidDate, "invalid Date"},
		{"float32array", frameFloat32, "Float32Array"},
		{"int8array", frameInt8, "Int8Array"},
		{"arraybuffer", frameArrayBuffer, "ArrayBuffer"},
		{"dataview", frameDataView, "DataView"},
		{"custom class", frameCustom, "custom class (extension 0x0b)"},
	}
	for _, tc := range unsupported {
		t.Run("unsupported "+tc.name, func(t *testing.T) {
			frame := decodeHex(t, tc.frame)
			_, err := c.Decode(frame)
			var target *jserial.UnsupportedTypeError
			if !errors.As(err, &target) {
				t.Fatalf("Decode error = %v, want UnsupportedTypeError", err)
			}
			if target.Type != tc.kind {
				t.Fatalf("Type = %q, want %q", target.Type, tc.kind)
			}
			if !strings.Contains(err.Error(), tc.kind) {
				t.Fatalf("error %q does not name %q", err, tc.kind)
			}

			_, err = c.DecodeJSON(frame)
			if tc.kind == "invalid Date" {
				return
			}
			if !errors.As(err, &target) || target.Type != tc.kind {
				t.Fatalf("DecodeJSON error = %v, want UnsupportedTypeError %q", err, tc.kind)
			}
		})
	}
}
