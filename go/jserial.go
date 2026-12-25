// Package jserial encodes and decodes values with the jserial Rust core
// compiled to WebAssembly.
package jserial

import (
	"context"
	_ "embed"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sync"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
)

//go:embed core.wasm
var coreWASM []byte

const (
	statusMask     = 0x7fffffff
	flagShapesOver = 0x80000000
	syncSize       = 18 * 4

	statusJSON        = 1
	statusEOF         = 2
	statusExt         = 3
	statusRec         = 4
	statusUTF8        = 5
	statusLZ4         = 6
	statusHeader      = 7
	statusTape        = 8
	statusKey         = 9
	statusNeedShared  = 10
	statusUnsupported = 11
	statusAlloc       = 12
	statusDict        = 13
	statusTrailing    = 14
)

var errClosed = errors.New("jserial: codec is closed")

var (
	runtimeOnce    sync.Once
	sharedRuntime  wazero.Runtime
	sharedCompiled wazero.CompiledModule
	sharedErr      error
)

func loadCore() (wazero.Runtime, wazero.CompiledModule, error) {
	runtimeOnce.Do(func() {
		ctx := context.Background()
		sharedRuntime = wazero.NewRuntime(ctx)
		sharedCompiled, sharedErr = sharedRuntime.CompileModule(ctx, coreWASM)
	})
	return sharedRuntime, sharedCompiled, sharedErr
}

// Codec encodes and decodes values using one core WASM instance. It is safe
// for concurrent use through a mutex; use one Codec per worker for parallel
// speed.
type Codec struct {
	mu     sync.Mutex
	ctx    context.Context
	module api.Module
	mem    api.Memory
	retPtr uint32

	inPtr uint32
	inCap int

	closed bool
}

// initInstance creates a fresh WASM instance over the shared compiled
// module.
func (c *Codec) initInstance() error {
	rt, compiled, err := loadCore()
	if err != nil {
		return fmt.Errorf("jserial: compile core: %w", err)
	}
	mod, err := rt.InstantiateModule(c.ctx, compiled, wazero.NewModuleConfig().WithName(""))
	if err != nil {
		return fmt.Errorf("jserial: instantiate core: %w", err)
	}
	mem := mod.Memory()
	if mem == nil {
		_ = mod.Close(c.ctx)
		return errors.New("jserial: core module has no memory")
	}
	c.module = mod
	c.mem = mem
	c.retPtr = 0
	c.inPtr = 0
	c.inCap = 0
	ret, err := c.call("js_alloc", 72)
	if err != nil {
		_ = c.dropInstance()
		return err
	}
	if uint32(ret) == 0 {
		_ = c.dropInstance()
		return errors.New("jserial: core allocation failed")
	}
	c.retPtr = uint32(ret)
	// Go has no extension callbacks: reject custom extension types by name.
	extKinds := make([]byte, 256)
	for i := range extKinds {
		extKinds[i] = 3
	}
	ptr, err := c.writeInput(extKinds)
	if err != nil {
		_ = c.dropInstance()
		return err
	}
	status, err := c.call("js_ext_set", uint64(ptr), uint64(len(extKinds)))
	if err != nil {
		_ = c.dropInstance()
		return err
	}
	if uint32(status) != 0 {
		_ = c.dropInstance()
		return fmt.Errorf("jserial: extension kinds failed: %d", status)
	}
	return nil
}

// New creates a Codec with a fresh WASM instance over the shared compiled
// module.
func New() (*Codec, error) {
	c := &Codec{ctx: context.Background()}
	if err := c.initInstance(); err != nil {
		return nil, err
	}
	return c, nil
}

// dropInstance releases the current WASM instance, if any.
func (c *Codec) dropInstance() error {
	mod := c.module
	c.module = nil
	c.mem = nil
	c.retPtr = 0
	c.inPtr = 0
	c.inCap = 0
	if mod == nil {
		return nil
	}
	return mod.Close(context.Background())
}

// Close releases the Codec's WASM instance. It is safe to call more than
// once.
func (c *Codec) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil
	}
	c.closed = true
	return c.dropInstance()
}

func (c *Codec) checkOpen() error {
	if c.closed || c.ctx == nil {
		return errClosed
	}
	if c.module == nil {
		if err := c.initInstance(); err != nil {
			return err
		}
	}
	return nil
}

func (c *Codec) call(name string, args ...uint64) (uint64, error) {
	if c.module == nil {
		return 0, errClosed
	}
	fn := c.module.ExportedFunction(name)
	if fn == nil {
		return 0, fmt.Errorf("jserial: core export %s is missing", name)
	}
	res, err := fn.Call(c.ctx, args...)
	if err != nil {
		_ = c.dropInstance()
		return 0, fmt.Errorf("jserial: core %s trap: %w", name, err)
	}
	if len(res) == 0 {
		return 0, nil
	}
	return res[0], nil
}

type syncInfo [18]uint32

// sync reads the core's lane and result pointers. It must be called again
// after any core call that can allocate, and consumers must copy bytes out
// before the next call because wazero memory views are not copies.
func (c *Codec) sync() (syncInfo, error) {
	if _, err := c.call("js_sync", uint64(c.retPtr)); err != nil {
		return syncInfo{}, err
	}
	view, ok := c.mem.Read(c.retPtr, syncSize)
	if !ok {
		return syncInfo{}, errors.New("jserial: core sync buffer out of range")
	}
	var out syncInfo
	for i := range out {
		out[i] = binary.LittleEndian.Uint32(view[i*4:])
	}
	return out, nil
}

func (c *Codec) readCopy(ptr, n uint32) ([]byte, error) {
	if n == 0 {
		return []byte{}, nil
	}
	view, ok := c.mem.Read(ptr, n)
	if !ok {
		return nil, fmt.Errorf("jserial: core memory read out of range (ptr=%d len=%d)", ptr, n)
	}
	out := make([]byte, n)
	copy(out, view)
	return out, nil
}

func (c *Codec) writeInput(data []byte) (uint32, error) {
	if len(data) == 0 {
		return 0, nil
	}
	if uint64(len(data)) > math.MaxUint32 {
		return 0, errors.New("jserial: input too large")
	}
	if len(data) > c.inCap {
		ptr, err := c.call("js_alloc", uint64(len(data)))
		if err != nil {
			return 0, err
		}
		p := uint32(ptr)
		if p == 0 {
			return 0, errors.New("jserial: core allocation failed")
		}
		if c.inPtr != 0 {
			if _, err := c.call("js_free", uint64(c.inPtr), uint64(c.inCap)); err != nil {
				return 0, err
			}
		}
		c.inPtr = p
		c.inCap = len(data)
	}
	if !c.mem.Write(c.inPtr, data) {
		return 0, errors.New("jserial: core memory write failed")
	}
	return c.inPtr, nil
}

func (c *Codec) shapeID(keysJSON []byte) (uint32, error) {
	ptr, err := c.writeInput(keysJSON)
	if err != nil {
		return 0, err
	}
	res, err := c.call("js_shape", uint64(ptr), uint64(len(keysJSON)))
	if err != nil {
		return 0, err
	}
	id := uint32(res)
	if id == math.MaxUint32 {
		return 0, errors.New("jserial: invalid shape")
	}
	return id, nil
}

func (c *Codec) shapeKeys(id uint32) ([]string, error) {
	res, err := c.call("js_shape_keys", uint64(id))
	if err != nil {
		return nil, err
	}
	if uint32(res) == math.MaxUint32 {
		return nil, fmt.Errorf("jserial: unknown shape %d", id)
	}
	st, err := c.sync()
	if err != nil {
		return nil, err
	}
	data, err := c.readCopy(st[16], st[17])
	if err != nil {
		return nil, err
	}
	var keys []string
	if err := json.Unmarshal(data, &keys); err != nil {
		return nil, fmt.Errorf("jserial: invalid shape keys: %w", err)
	}
	return keys, nil
}

// failShapes clears shapes interned by a failed operation so the core cache
// cannot grow across repeated errors.
func (c *Codec) failShapes(err error) error {
	if err == nil || c.module == nil {
		return err
	}
	if _, clearErr := c.call("js_shapes_clear"); clearErr != nil {
		return errors.Join(err, clearErr)
	}
	return err
}

func statusError(op string, code uint32) error {
	switch code {
	case statusJSON:
		return fmt.Errorf("jserial: %s: invalid JSON", op)
	case statusEOF:
		return fmt.Errorf("jserial: %s: unexpected end of frame", op)
	case statusExt:
		return fmt.Errorf("jserial: %s: invalid extension", op)
	case statusRec:
		return fmt.Errorf("jserial: %s: invalid record reference", op)
	case statusUTF8:
		return fmt.Errorf("jserial: %s: invalid UTF-8", op)
	case statusLZ4:
		return fmt.Errorf("jserial: %s: LZ4 decompression failed", op)
	case statusHeader:
		return fmt.Errorf("jserial: %s: invalid frame header", op)
	case statusTape:
		return fmt.Errorf("jserial: %s: invalid tape", op)
	case statusKey:
		return fmt.Errorf("jserial: %s: invalid map key", op)
	case statusNeedShared:
		return fmt.Errorf("jserial: %s: dictionary structures required", op)
	case statusUnsupported:
		return fmt.Errorf("jserial: %s: unsupported type", op)
	case statusAlloc:
		return fmt.Errorf("jserial: %s: out of memory", op)
	case statusDict:
		return fmt.Errorf("jserial: %s: invalid dictionary", op)
	case statusTrailing:
		return fmt.Errorf("jserial: %s: trailing bytes", op)
	}
	return fmt.Errorf("jserial: %s: core error %d", op, code)
}
