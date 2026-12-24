package jserial

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/big"
	"reflect"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	tagMask  = 0xf
	tagNull  = 0
	tagFalse = 1
	tagTrue  = 2
	tagUndef = 3
	tagInt   = 4
	tagF64   = 5
	tagStr   = 6
	tagArr   = 7
	tagObj   = 8
	tagBin   = 9
	tagDate  = 10
	tagBig   = 11
	tagSet   = 12
	tagTyped = 13
	tagMap   = 14
	tagExt   = 15

	maxPayload = 0x0fffffff
	safeInt    = int64(1) << 53
)

var (
	timeType       = reflect.TypeOf(time.Time{})
	bigIntPtrType  = reflect.TypeOf((*big.Int)(nil))
	undefinedType  = reflect.TypeOf(Undefined{})
	setType        = reflect.TypeOf(Set{})
	byteSliceType  = reflect.TypeOf([]byte(nil))
	errEncodeCycle = errors.New("jserial: cyclic value")
)

type visit struct {
	ptr uintptr
	typ reflect.Type
	n   int
}

type tapeBuilder struct {
	c      *Codec
	words  []uint32
	floats []float64
	utf8   []byte
	raw    []byte
	ascii  bool
	shapes map[string]uint32
	seen   map[visit]bool
}

// Encode converts a Go value tree into a jserial frame. Use Marshal for
// structs. Big integers are accepted only as *big.Int, and time.Time keeps
// millisecond precision.
func (c *Codec) Encode(v any) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.checkOpen(); err != nil {
		return nil, err
	}
	b := &tapeBuilder{
		c:      c,
		ascii:  true,
		shapes: make(map[string]uint32),
		seen:   make(map[visit]bool),
	}
	if err := b.value(reflect.ValueOf(v)); err != nil {
		return nil, c.failShapes(err)
	}
	out, err := b.finish()
	if err != nil {
		return nil, c.failShapes(err)
	}
	return out, nil
}

func visitKey(v reflect.Value) visit {
	key := visit{ptr: v.Pointer(), typ: v.Type()}
	if v.Kind() == reflect.Slice {
		key.n = v.Len()
	}
	return key
}

func (b *tapeBuilder) enter(v reflect.Value) error {
	key := visitKey(v)
	if b.seen[key] {
		return errEncodeCycle
	}
	b.seen[key] = true
	return nil
}

func (b *tapeBuilder) leave(v reflect.Value) {
	delete(b.seen, visitKey(v))
}

func (b *tapeBuilder) pushWord(tag, payload uint32) error {
	if payload > maxPayload {
		return errors.New("jserial: value too large")
	}
	b.words = append(b.words, payload<<4|tag)
	return nil
}

func (b *tapeBuilder) null() error {
	b.words = append(b.words, tagNull)
	return nil
}

func (b *tapeBuilder) number(v float64) {
	if !math.IsNaN(v) && !math.IsInf(v, 0) && math.Trunc(v) == v && v >= -134217728 && v < 134217728 {
		b.words = append(b.words, uint32(int32(v))<<4|tagInt)
		return
	}
	b.words = append(b.words, tagF64)
	b.floats = append(b.floats, v)
}

func (b *tapeBuilder) intValue(x int64) error {
	if x >= -safeInt && x <= safeInt {
		b.number(float64(x))
		return nil
	}
	return b.bigInt(big.NewInt(x))
}

func (b *tapeBuilder) uintValue(x uint64) error {
	if x <= uint64(safeInt) {
		b.number(float64(x))
		return nil
	}
	return b.bigInt(new(big.Int).SetUint64(x))
}

func (b *tapeBuilder) bigInt(x *big.Int) error {
	canon := bigIntTwosComplement(x)
	if len(canon) > maxPayload {
		return errors.New("jserial: big integer too large")
	}
	b.raw = append(b.raw, canon...)
	b.words = append(b.words, uint32(len(canon))<<4|tagBig)
	return nil
}

func (b *tapeBuilder) str(s string) error {
	s = sanitizeUTF8(s)
	ascii := isASCII(s)
	var units int
	if ascii {
		units = len(s)
	} else {
		units = utf16Units(s)
		b.ascii = false
	}
	if units > maxPayload {
		return errors.New("jserial: string too large")
	}
	b.utf8 = append(b.utf8, s...)
	b.words = append(b.words, uint32(units)<<4|tagStr)
	return nil
}

func (b *tapeBuilder) bytes(v reflect.Value) error {
	if v.IsNil() {
		return b.null()
	}
	n := v.Len()
	if n > maxPayload {
		return errors.New("jserial: binary too large")
	}
	b.words = append(b.words, uint32(n)<<4|tagBin)
	if v.Type() == byteSliceType {
		b.raw = append(b.raw, v.Bytes()...)
		return nil
	}
	start := len(b.raw)
	b.raw = append(b.raw, make([]byte, n)...)
	for i := range n {
		b.raw[start+i] = byte(v.Index(i).Uint())
	}
	return nil
}

func (b *tapeBuilder) shape(keys []string) (uint32, error) {
	data, err := json.Marshal(keys)
	if err != nil {
		return 0, fmt.Errorf("jserial: encode shape: %w", err)
	}
	sig := string(data)
	if id, ok := b.shapes[sig]; ok {
		return id, nil
	}
	id, err := b.c.shapeID(data)
	if err != nil {
		return 0, err
	}
	if id > maxPayload {
		return 0, errors.New("jserial: too many shapes")
	}
	b.shapes[sig] = id
	return id, nil
}

func (b *tapeBuilder) value(v reflect.Value) error {
	for v.IsValid() && v.Kind() == reflect.Interface {
		if v.IsNil() {
			return b.null()
		}
		v = v.Elem()
	}
	if !v.IsValid() {
		return b.null()
	}
	t := v.Type()
	if t == timeType {
		ms, err := millisecondsFromTime(v.Interface().(time.Time))
		if err != nil {
			return err
		}
		b.words = append(b.words, tagDate)
		b.floats = append(b.floats, ms)
		return nil
	}
	if t == bigIntPtrType {
		if v.IsNil() {
			return b.null()
		}
		return b.bigInt(v.Interface().(*big.Int))
	}
	if t == undefinedType {
		return b.pushWord(tagUndef, 0)
	}
	if t == setType {
		if v.IsNil() {
			return b.null()
		}
		n := v.Len()
		if n > maxPayload {
			return errors.New("jserial: set too large")
		}
		if err := b.enter(v); err != nil {
			return err
		}
		b.words = append(b.words, uint32(n)<<4|tagSet)
		for i := range n {
			if err := b.value(v.Index(i)); err != nil {
				return err
			}
		}
		b.leave(v)
		return nil
	}
	switch v.Kind() {
	case reflect.Bool:
		if v.Bool() {
			b.words = append(b.words, tagTrue)
		} else {
			b.words = append(b.words, tagFalse)
		}
		return nil
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return b.intValue(v.Int())
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		return b.uintValue(v.Uint())
	case reflect.Float32, reflect.Float64:
		b.number(v.Float())
		return nil
	case reflect.String:
		return b.str(v.String())
	case reflect.Ptr:
		if v.IsNil() {
			return b.null()
		}
		if err := b.enter(v); err != nil {
			return err
		}
		if err := b.value(v.Elem()); err != nil {
			return err
		}
		b.leave(v)
		return nil
	case reflect.Slice:
		if v.IsNil() {
			return b.null()
		}
		if v.Type().Elem().Kind() == reflect.Uint8 {
			return b.bytes(v)
		}
		n := v.Len()
		if n > maxPayload {
			return errors.New("jserial: array too large")
		}
		if err := b.enter(v); err != nil {
			return err
		}
		b.words = append(b.words, uint32(n)<<4|tagArr)
		for i := range n {
			if err := b.value(v.Index(i)); err != nil {
				return err
			}
		}
		b.leave(v)
		return nil
	case reflect.Map:
		if v.IsNil() {
			return b.null()
		}
		if v.Type().Key().Kind() != reflect.String {
			return fmt.Errorf("jserial: unsupported Go map key type %s", v.Type().Key())
		}
		if err := b.enter(v); err != nil {
			return err
		}
		keys := v.MapKeys()
		n := len(keys)
		if n > maxPayload {
			return errors.New("jserial: object too large")
		}
		type entry struct {
			key string
			val reflect.Value
		}
		entries := make([]entry, 0, n)
		for _, k := range keys {
			entries = append(entries, entry{key: sanitizeUTF8(k.String()), val: v.MapIndex(k)})
		}
		sort.Slice(entries, func(i, j int) bool { return entries[i].key < entries[j].key })
		for i := 1; i < n; i++ {
			if entries[i].key == entries[i-1].key {
				return fmt.Errorf("jserial: duplicate map key %q after UTF-8 normalization", entries[i].key)
			}
		}
		names := make([]string, n)
		for i := range entries {
			names[i] = entries[i].key
		}
		id, err := b.shape(names)
		if err != nil {
			return err
		}
		b.words = append(b.words, id<<4|tagObj)
		for i := range entries {
			if err := b.value(entries[i].val); err != nil {
				return err
			}
		}
		b.leave(v)
		return nil
	case reflect.Struct:
		return errors.New("jserial: structs are not supported by Encode; use Marshal")
	default:
		return fmt.Errorf("jserial: unsupported Go type %s", t)
	}
}

func (b *tapeBuilder) finish() ([]byte, error) {
	c := b.c
	if len(b.words) > math.MaxUint32/4 || len(b.floats) > math.MaxUint32/8 ||
		uint64(len(b.utf8)) > math.MaxUint32 || uint64(len(b.raw)) > math.MaxUint32 {
		return nil, errors.New("jserial: value too large")
	}
	res, err := c.call("js_tape_prepare",
		uint64(len(b.words)), uint64(len(b.floats)), uint64(len(b.utf8)), uint64(len(b.raw)))
	if err != nil {
		return nil, err
	}
	if code := uint32(res) & statusMask; code != 0 {
		return nil, statusError("encode", code)
	}
	st, err := c.sync()
	if err != nil {
		return nil, err
	}
	if int(st[2]) < len(b.words) || int(st[5]) < len(b.floats) ||
		int(st[8]) < len(b.utf8) || int(st[11]) < len(b.raw) {
		return nil, errors.New("jserial: tape lane capacity too small")
	}
	for i, w := range b.words {
		if !c.mem.WriteUint32Le(st[0]+uint32(i)*4, w) {
			return nil, errors.New("jserial: core memory write failed")
		}
	}
	for i, f := range b.floats {
		if !c.mem.WriteFloat64Le(st[3]+uint32(i)*8, f) {
			return nil, errors.New("jserial: core memory write failed")
		}
	}
	if len(b.utf8) > 0 && !c.mem.Write(st[6], b.utf8) {
		return nil, errors.New("jserial: core memory write failed")
	}
	if len(b.raw) > 0 && !c.mem.Write(st[9], b.raw) {
		return nil, errors.New("jserial: core memory write failed")
	}
	ascii := uint64(0)
	if b.ascii {
		ascii = 1
	}
	res, err = c.call("js_tape_commit",
		uint64(len(b.words)), uint64(len(b.floats)), uint64(len(b.utf8)), uint64(len(b.raw)), ascii)
	if err != nil {
		return nil, err
	}
	if code := uint32(res) & statusMask; code != 0 {
		return nil, statusError("encode", code)
	}
	res, err = c.call("js_encode")
	if err != nil {
		return nil, err
	}
	status := uint32(res)
	if code := status & statusMask; code != 0 {
		return nil, statusError("encode", code)
	}
	st, err = c.sync()
	if err != nil {
		return nil, err
	}
	out, err := c.readCopy(st[12], st[13])
	if err != nil {
		return nil, err
	}
	if status&flagShapesOver != 0 {
		if _, err := c.call("js_shapes_clear"); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func isASCII(s string) bool {
	for i := range len(s) {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

func utf16Units(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xffff {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// sanitizeUTF8 replaces ill-formed UTF-8 with U+FFFD using the maximal
// subpart rule, matching the core's WHATWG-style replacement.
func sanitizeUTF8(s string) string {
	if utf8.ValidString(s) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s) + 4)
	for i := 0; i < len(s); {
		c := s[i]
		if c < 0x80 {
			b.WriteByte(c)
			i++
			continue
		}
		var need int
		lo, hi := byte(0x80), byte(0xbf)
		switch {
		case c >= 0xc2 && c <= 0xdf:
			need = 2
		case c == 0xe0:
			need = 3
			lo = 0xa0
		case c >= 0xe1 && c <= 0xec:
			need = 3
		case c == 0xed:
			need = 3
			hi = 0x9f
		case c >= 0xee && c <= 0xef:
			need = 3
		case c == 0xf0:
			need = 4
			lo = 0x90
		case c >= 0xf1 && c <= 0xf3:
			need = 4
		case c == 0xf4:
			need = 4
			hi = 0x8f
		default:
			b.WriteString("\ufffd")
			i++
			continue
		}
		j := 1
		for ; j < need; j++ {
			if i+j >= len(s) {
				break
			}
			cb := s[i+j]
			if j == 1 {
				if cb < lo || cb > hi {
					break
				}
			} else if cb < 0x80 || cb > 0xbf {
				break
			}
		}
		if j < need {
			b.WriteString("\ufffd")
			i += j
			continue
		}
		b.WriteString(s[i : i+need])
		i += need
	}
	return b.String()
}
