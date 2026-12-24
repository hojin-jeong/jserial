package jserial

import (
	"fmt"
	"strings"
	"testing"
)

func TestFailedEncodeClearsCoreShapes(t *testing.T) {
	c, err := New()
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() {
		if err := c.Close(); err != nil {
			t.Errorf("Close: %v", err)
		}
	})

	encodeFail := func(i int) {
		t.Helper()
		key := strings.Repeat("k", 1024) + fmt.Sprintf("%04d", i)
		if _, err := c.Encode(map[string]any{key: make(chan int)}); err == nil {
			t.Fatalf("Encode iteration %d succeeded", i)
		} else if !strings.Contains(err.Error(), "unsupported Go type") {
			t.Fatalf("Encode iteration %d: %v", i, err)
		}
	}
	for i := 0; i < 8; i++ {
		encodeFail(i)
	}
	before := c.mem.Size()
	for i := 8; i < 512; i++ {
		encodeFail(i)
	}
	after := c.mem.Size()
	if after > before+4*65536 {
		t.Fatalf("core memory grew from %d to %d bytes across failed encodes", before, after)
	}

	frame, err := c.Encode(map[string]any{"ok": true})
	if err != nil {
		t.Fatalf("Encode after failures: %v", err)
	}
	got, err := c.Decode(frame)
	if err != nil {
		t.Fatalf("Decode after failures: %v", err)
	}
	obj, ok := got.(map[string]any)
	if !ok || obj["ok"] != true {
		t.Fatalf("got %#v, want map[ok:true]", got)
	}
}
