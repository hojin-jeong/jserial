package jserial

import (
	"fmt"
	"math"
	"math/big"
	"time"
)

// Set is the Go representation of a JS Set. Element order is preserved.
type Set []any

// Undefined is the Go representation of JS undefined.
type Undefined struct{}

// UnsupportedTypeError reports a JS-only value that Go cannot represent,
// naming the JS type (for example "RegExp", "Error", "Float32Array",
// "custom class (extension 0x0b)", "ArrayBuffer", "DataView" or
// "invalid Date").
type UnsupportedTypeError struct {
	Type string
}

func (e *UnsupportedTypeError) Error() string {
	return "jserial: unsupported JS type: " + e.Type
}

var typedArrayNames = map[uint32]string{
	0:  "Int8Array",
	1:  "Uint8Array",
	2:  "Uint8ClampedArray",
	3:  "Int16Array",
	4:  "Uint16Array",
	5:  "Int32Array",
	6:  "Uint32Array",
	7:  "Float32Array",
	8:  "Float64Array",
	9:  "BigInt64Array",
	10: "BigUint64Array",
	16: "ArrayBuffer",
	17: "DataView",
}

func typedArrayName(code uint32) string {
	if name, ok := typedArrayNames[code]; ok {
		return name
	}
	return fmt.Sprintf("typed array (code %d)", code)
}

func extTypeName(ty uint32) string {
	switch ty {
	case 0x78:
		return "RegExp"
	case 0x65:
		return "Error"
	}
	return fmt.Sprintf("custom class (extension 0x%02x)", ty)
}

func subtypeName(sub uint32) string {
	if sub <= 17 {
		return typedArrayName(sub)
	}
	if sub&0x100 != 0 {
		return extTypeName(sub & 0xff)
	}
	return fmt.Sprintf("type %d", sub)
}

// bigIntFromTwosComplement parses minimal big-endian two's-complement bytes.
func bigIntFromTwosComplement(b []byte) (*big.Int, error) {
	if len(b) == 0 {
		return nil, fmt.Errorf("jserial: empty big integer")
	}
	x := new(big.Int).SetBytes(b)
	if b[0]&0x80 != 0 {
		mod := new(big.Int).Lsh(big.NewInt(1), uint(len(b))*8)
		x.Sub(x, mod)
	}
	return x, nil
}

// bigIntTwosComplement returns minimal big-endian two's-complement bytes.
func bigIntTwosComplement(x *big.Int) []byte {
	if x.Sign() == 0 {
		return []byte{0}
	}
	mag := x.Bytes()
	if x.Sign() > 0 {
		if mag[0]&0x80 != 0 {
			out := make([]byte, len(mag)+1)
			copy(out[1:], mag)
			return out
		}
		return mag
	}
	out := make([]byte, len(mag))
	for i, b := range mag {
		out[i] = ^b
	}
	carry := 1
	for i := len(out) - 1; i >= 0 && carry != 0; i-- {
		sum := int(out[i]) + carry
		out[i] = byte(sum)
		carry = sum >> 8
	}
	if out[0]&0x80 == 0 {
		withSign := make([]byte, len(out)+1)
		withSign[0] = 0xff
		copy(withSign[1:], out)
		return withSign
	}
	return out
}

const maxDateMS = 8_640_000_000_000_000.0

func dateFromMilliseconds(ms float64) (time.Time, error) {
	if math.IsNaN(ms) || math.IsInf(ms, 0) {
		return time.Time{}, &UnsupportedTypeError{Type: "invalid Date"}
	}
	t := math.Trunc(ms)
	if t > maxDateMS || t < -maxDateMS {
		return time.Time{}, &UnsupportedTypeError{Type: "invalid Date"}
	}
	return time.UnixMilli(int64(t)).UTC(), nil
}

func millisecondsFromTime(t time.Time) (float64, error) {
	ms := t.UnixMilli()
	if ms > int64(maxDateMS) || ms < -int64(maxDateMS) {
		return 0, fmt.Errorf("jserial: time out of JS Date range")
	}
	return float64(ms), nil
}
