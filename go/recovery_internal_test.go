package jserial

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/tetratelabs/wazero"
)

func newLimitedCodec(t *testing.T, pages uint32) *Codec {
	t.Helper()
	ctx := context.Background()
	rt := wazero.NewRuntimeWithConfig(ctx, wazero.NewRuntimeConfig().WithMemoryLimitPages(pages))
	t.Cleanup(func() {
		if err := rt.Close(ctx); err != nil {
			t.Errorf("runtime Close: %v", err)
		}
	})
	compiled, err := rt.CompileModule(ctx, coreWASM)
	if err != nil {
		t.Fatalf("CompileModule: %v", err)
	}
	mod, err := rt.InstantiateModule(ctx, compiled, wazero.NewModuleConfig().WithName(""))
	if err != nil {
		t.Fatalf("InstantiateModule: %v", err)
	}
	c := &Codec{ctx: ctx, module: mod, mem: mod.Memory()}
	ret, err := c.call("js_alloc", 72)
	if err != nil {
		t.Fatalf("js_alloc: %v", err)
	}
	if uint32(ret) == 0 {
		t.Fatal("js_alloc returned 0")
	}
	c.retPtr = uint32(ret)
	extKinds := make([]byte, 256)
	for i := range extKinds {
		extKinds[i] = 3
	}
	ptr, err := c.writeInput(extKinds)
	if err != nil {
		t.Fatalf("writeInput ext kinds: %v", err)
	}
	status, err := c.call("js_ext_set", uint64(ptr), uint64(len(extKinds)))
	if err != nil || uint32(status) != 0 {
		t.Fatalf("js_ext_set: status=%d err=%v", status, err)
	}
	return c
}

func forceTrap(t *testing.T, c *Codec) {
	t.Helper()
	_, err := c.call("js_sync", uint64(0xffff_fff0))
	if err == nil {
		t.Fatal("out-of-bounds call unexpectedly succeeded")
	}
	if !strings.Contains(err.Error(), "trap") {
		t.Fatalf("out-of-bounds call error = %v, want trap", err)
	}
	if c.module != nil {
		t.Fatal("trapped module was not dropped")
	}
}

func TestTrapRecovery(t *testing.T) {
	c := newLimitedCodec(t, 18)
	forceTrap(t, c)
	want := []any{"after", float64(1), []byte{1, 2}}
	out, err := c.Encode(want)
	if err != nil {
		t.Fatalf("Encode after trap: %v", err)
	}
	got, err := c.Decode(out)
	if err != nil {
		t.Fatalf("Decode after trap: %v", err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("Decode after trap = %#v, want %#v", got, want)
	}
	if err := c.Close(); err != nil {
		t.Fatalf("Close after recovery: %v", err)
	}
	if _, err := c.Encode(1); !errors.Is(err, errClosed) {
		t.Fatalf("Encode after Close error = %v, want %v", err, errClosed)
	}
}

func TestTrapClose(t *testing.T) {
	c := newLimitedCodec(t, 18)
	forceTrap(t, c)
	if err := c.Close(); err != nil {
		t.Fatalf("Close after trap: %v", err)
	}
	if err := c.Close(); err != nil {
		t.Fatalf("second Close after trap: %v", err)
	}
	if _, err := c.Encode(1); !errors.Is(err, errClosed) {
		t.Fatalf("Encode after Close error = %v, want %v", err, errClosed)
	}
	if _, err := c.Decode(nil); !errors.Is(err, errClosed) {
		t.Fatalf("Decode after Close error = %v, want %v", err, errClosed)
	}
}

func TestLowMemoryEncodeKeepsCodec(t *testing.T) {
	c := newLimitedCodec(t, 18)
	if _, err := c.Encode(make([]int, 10000)); err == nil || err.Error() != "jserial: encode: out of memory" {
		t.Fatalf("Encode under 18-page limit error = %v, want out of memory", err)
	}
	want := []any{"after", float64(1), []byte{1, 2}}
	out, err := c.Encode(want)
	if err != nil {
		t.Fatalf("Encode after out of memory: %v", err)
	}
	got, err := c.Decode(out)
	if err != nil {
		t.Fatalf("Decode after out of memory: %v", err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("Decode after out of memory = %#v, want %#v", got, want)
	}
	if err := c.Close(); err != nil {
		t.Fatalf("Close after out of memory: %v", err)
	}
}

func TestFailShapesWithNilModule(t *testing.T) {
	c := &Codec{}
	base := errors.New("original")
	if got := c.failShapes(base); got != base {
		t.Fatalf("failShapes(nil module) = %v, want %v", got, base)
	}
	if got := c.failShapes(nil); got != nil {
		t.Fatalf("failShapes(nil) = %v, want nil", got)
	}
}

func TestZeroValueCodecReturnsClosedError(t *testing.T) {
	var c Codec
	if _, err := c.Encode(1); !errors.Is(err, errClosed) {
		t.Fatalf("zero-value Codec Encode error = %v, want %v", err, errClosed)
	}
}
