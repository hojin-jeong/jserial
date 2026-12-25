package jserial_test

import (
	"bytes"
	"math/big"
	"strings"
	"testing"
	"time"
)

func TestHugeBigIntJSONRoundTrip(t *testing.T) {
	c := newCodec(t)
	digits := strings.Repeat("1234567890", 21500)
	for _, text := range []string{digits, "-" + digits} {
		start := time.Now()
		frame, err := c.EncodeJSON([]byte(text))
		if err != nil {
			t.Fatalf("EncodeJSON(%d digits): %v", len(text), err)
		}
		encoded := time.Since(start)
		start = time.Now()
		got, err := c.DecodeJSON(frame)
		if err != nil {
			t.Fatalf("DecodeJSON(%d digits): %v", len(text), err)
		}
		decoded := time.Since(start)
		if string(got) != text {
			t.Fatalf("JSON roundtrip mismatch for %d digits: got %d chars", len(text), len(got))
		}
		t.Logf("%d digits: encode %v, decode %v, frame %d bytes", len(text), encoded, decoded, len(frame))
	}
}

func TestHugeBigIntValueRoundTrip(t *testing.T) {
	c := newCodec(t)
	raw := make([]byte, 10000)
	for i := range raw {
		raw[i] = byte(i*31 + 7)
	}
	raw[0] &= 0x7f
	pos := new(big.Int).SetBytes(raw)
	neg := new(big.Int).Neg(pos)
	for _, want := range []*big.Int{pos, neg} {
		frame, err := c.Encode(want)
		if err != nil {
			t.Fatalf("Encode(%d bits): %v", want.BitLen(), err)
		}
		got, err := c.Decode(frame)
		if err != nil {
			t.Fatalf("Decode(%d bits): %v", want.BitLen(), err)
		}
		value, ok := got.(*big.Int)
		if !ok || value.Cmp(want) != 0 {
			t.Fatalf("roundtrip mismatch for %d bits", want.BitLen())
		}
		jsonData, err := c.DecodeJSON(frame)
		if err != nil {
			t.Fatalf("DecodeJSON(%d bits): %v", want.BitLen(), err)
		}
		if bytes.Equal(jsonData, []byte(want.String())) == false {
			t.Fatalf("DecodeJSON(%d bits) mismatch", want.BitLen())
		}
	}
}
