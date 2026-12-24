package jserial

import (
	"encoding/binary"
	"errors"
	"math"
)

// Decode converts a jserial frame into a Go value tree.
func (c *Codec) Decode(frame []byte) (any, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.checkOpen(); err != nil {
		return nil, err
	}
	ptr, err := c.writeInput(frame)
	if err != nil {
		return nil, err
	}
	res, err := c.call("js_decode", uint64(ptr), uint64(len(frame)))
	if err != nil {
		return nil, err
	}
	status := uint32(res)
	if code := status & statusMask; code != 0 {
		if code == statusUnsupported {
			sub, err := c.call("js_subtype")
			if err != nil {
				return nil, err
			}
			return nil, c.failShapes(&UnsupportedTypeError{Type: subtypeName(uint32(sub))})
		}
		return nil, c.failShapes(statusError("decode", code))
	}
	over := status&flagShapesOver != 0
	var value any
	d, err := c.newDecoder()
	if err == nil {
		value, err = d.decode()
	}
	if err != nil {
		return nil, c.failShapes(err)
	}
	if over {
		if _, err := c.call("js_shapes_clear"); err != nil {
			return nil, err
		}
	}
	return value, nil
}

type decoder struct {
	c         *Codec
	words     []uint32
	floats    []float64
	utf8      []byte
	raw       []byte
	wi        int
	fi        int
	si        int
	bi        int
	shapeKeys map[uint32][]string
}

func (c *Codec) newDecoder() (*decoder, error) {
	st, err := c.sync()
	if err != nil {
		return nil, err
	}
	if st[1] > math.MaxUint32/4 {
		return nil, errors.New("jserial: corrupt tape: word lane too long")
	}
	if st[4] > math.MaxUint32/8 {
		return nil, errors.New("jserial: corrupt tape: float lane too long")
	}
	words := make([]uint32, st[1])
	if st[1] > 0 {
		view, ok := c.mem.Read(st[0], st[1]*4)
		if !ok {
			return nil, errors.New("jserial: corrupt tape: word lane out of range")
		}
		for i := range words {
			words[i] = binary.LittleEndian.Uint32(view[i*4:])
		}
	}
	floats := make([]float64, st[4])
	if st[4] > 0 {
		view, ok := c.mem.Read(st[3], st[4]*8)
		if !ok {
			return nil, errors.New("jserial: corrupt tape: float lane out of range")
		}
		for i := range floats {
			floats[i] = math.Float64frombits(binary.LittleEndian.Uint64(view[i*8:]))
		}
	}
	utf8Bytes, err := c.readCopy(st[6], st[7])
	if err != nil {
		return nil, err
	}
	raw, err := c.readCopy(st[9], st[10])
	if err != nil {
		return nil, err
	}
	return &decoder{
		c:         c,
		words:     words,
		floats:    floats,
		utf8:      utf8Bytes,
		raw:       raw,
		shapeKeys: make(map[uint32][]string),
	}, nil
}

func (d *decoder) word() (uint32, error) {
	if d.wi >= len(d.words) {
		return 0, errors.New("jserial: corrupt tape: unexpected end of words")
	}
	w := d.words[d.wi]
	d.wi++
	return w, nil
}

func (d *decoder) float() (float64, error) {
	if d.fi >= len(d.floats) {
		return 0, errors.New("jserial: corrupt tape: unexpected end of floats")
	}
	v := d.floats[d.fi]
	d.fi++
	return v, nil
}

func (d *decoder) bytes(n int) ([]byte, error) {
	if n < 0 || n > len(d.raw)-d.bi {
		return nil, errors.New("jserial: corrupt tape: bytes lane ended early")
	}
	out := make([]byte, n)
	copy(out, d.raw[d.bi:d.bi+n])
	d.bi += n
	return out, nil
}

func (d *decoder) stringValue(units int) (string, error) {
	end, err := strEnd(d.utf8, d.si, units)
	if err != nil {
		return "", err
	}
	s := string(d.utf8[d.si:end])
	d.si = end
	return s, nil
}

func strEnd(data []byte, start, units int) (int, error) {
	e := start
	u := 0
	for u < units {
		if e >= len(data) {
			return 0, errors.New("jserial: corrupt tape: string lane ended early")
		}
		c := data[e]
		var l, k int
		switch {
		case c <= 0x7f:
			l, k = 1, 1
		case c >= 0xc0 && c <= 0xdf:
			l, k = 2, 1
		case c >= 0xe0 && c <= 0xef:
			l, k = 3, 1
		case c >= 0xf0:
			l, k = 4, 2
		default:
			return 0, errors.New("jserial: corrupt tape: invalid UTF-8")
		}
		if e+l > len(data) {
			return 0, errors.New("jserial: corrupt tape: string lane ended early")
		}
		e += l
		u += k
	}
	if u != units {
		return 0, errors.New("jserial: corrupt tape: invalid UTF-16 length")
	}
	return e, nil
}

func (d *decoder) keys(id uint32) ([]string, error) {
	if k, ok := d.shapeKeys[id]; ok {
		return k, nil
	}
	k, err := d.c.shapeKeys(id)
	if err != nil {
		return nil, err
	}
	d.shapeKeys[id] = k
	return k, nil
}

type frameKind byte

const (
	frameArr frameKind = iota
	frameSet
	frameObj
	frameMap
)

type decodeFrame struct {
	kind    frameKind
	arr     []any
	set     Set
	obj     map[string]any
	keys    []string
	idx     int
	count   int
	key     string
	haveKey bool
}

func (d *decoder) decode() (any, error) {
	var stack []decodeFrame
	var root any
	hasRoot := false

	attach := func(v any) error {
		if len(stack) == 0 {
			if hasRoot {
				return errors.New("jserial: corrupt tape: extra value")
			}
			root = v
			hasRoot = true
			return nil
		}
		top := &stack[len(stack)-1]
		switch top.kind {
		case frameArr:
			top.arr[top.idx] = v
		case frameSet:
			top.set[top.idx] = v
		case frameObj:
			top.obj[top.keys[top.idx]] = v
		case frameMap:
			if !top.haveKey {
				s, ok := v.(string)
				if !ok {
					return errors.New("jserial: corrupt tape: map key is not a string")
				}
				top.key = s
				top.haveKey = true
			} else {
				top.obj[top.key] = v
				top.haveKey = false
			}
		}
		top.idx++
		if top.idx == top.count {
			stack = stack[:len(stack)-1]
		}
		return nil
	}

	for d.wi < len(d.words) {
		if len(stack) == 0 && hasRoot {
			return nil, errors.New("jserial: corrupt tape: extra value")
		}
		w, err := d.word()
		if err != nil {
			return nil, err
		}
		payload := int(w >> 4)
		switch w & tagMask {
		case tagNull:
			if err := attach(nil); err != nil {
				return nil, err
			}
		case tagFalse:
			if err := attach(false); err != nil {
				return nil, err
			}
		case tagTrue:
			if err := attach(true); err != nil {
				return nil, err
			}
		case tagUndef:
			if err := attach(Undefined{}); err != nil {
				return nil, err
			}
		case tagInt:
			if err := attach(float64(int32(w) >> 4)); err != nil {
				return nil, err
			}
		case tagF64:
			v, err := d.float()
			if err != nil {
				return nil, err
			}
			if err := attach(v); err != nil {
				return nil, err
			}
		case tagStr:
			s, err := d.stringValue(payload)
			if err != nil {
				return nil, err
			}
			if err := attach(s); err != nil {
				return nil, err
			}
		case tagArr:
			arr := make([]any, payload)
			if err := attach(arr); err != nil {
				return nil, err
			}
			if payload > 0 {
				stack = append(stack, decodeFrame{kind: frameArr, arr: arr, count: payload})
			}
		case tagObj:
			keys, err := d.keys(uint32(payload))
			if err != nil {
				return nil, err
			}
			obj := make(map[string]any, len(keys))
			if err := attach(obj); err != nil {
				return nil, err
			}
			if len(keys) > 0 {
				stack = append(stack, decodeFrame{kind: frameObj, obj: obj, keys: keys, count: len(keys)})
			}
		case tagBin:
			b, err := d.bytes(payload)
			if err != nil {
				return nil, err
			}
			if err := attach(b); err != nil {
				return nil, err
			}
		case tagDate:
			ms, err := d.float()
			if err != nil {
				return nil, err
			}
			t, err := dateFromMilliseconds(ms)
			if err != nil {
				return nil, err
			}
			if err := attach(t); err != nil {
				return nil, err
			}
		case tagBig:
			if payload == 0 || payload > len(d.raw)-d.bi {
				return nil, errors.New("jserial: corrupt tape: invalid big integer length")
			}
			x, err := bigIntFromTwosComplement(d.raw[d.bi : d.bi+payload])
			if err != nil {
				return nil, err
			}
			d.bi += payload
			if err := attach(x); err != nil {
				return nil, err
			}
		case tagSet:
			set := make(Set, payload)
			if err := attach(set); err != nil {
				return nil, err
			}
			if payload > 0 {
				stack = append(stack, decodeFrame{kind: frameSet, set: set, count: payload})
			}
		case tagTyped:
			code := uint32(payload)
			lenWord, err := d.word()
			if err != nil {
				return nil, err
			}
			if uint64(lenWord) > uint64(len(d.raw)-d.bi) {
				return nil, errors.New("jserial: corrupt tape: typed bytes ended early")
			}
			if code != 1 {
				return nil, &UnsupportedTypeError{Type: typedArrayName(code)}
			}
			b, err := d.bytes(int(lenWord))
			if err != nil {
				return nil, err
			}
			if err := attach(b); err != nil {
				return nil, err
			}
		case tagMap:
			obj := make(map[string]any, payload)
			if err := attach(obj); err != nil {
				return nil, err
			}
			if payload > 0 {
				stack = append(stack, decodeFrame{kind: frameMap, obj: obj, count: 2 * payload})
			}
		case tagExt:
			return nil, &UnsupportedTypeError{Type: extTypeName(uint32(payload))}
		}
	}
	if len(stack) != 0 {
		return nil, errors.New("jserial: corrupt tape: truncated container")
	}
	if !hasRoot {
		return nil, errors.New("jserial: corrupt tape: empty value")
	}
	if d.fi != len(d.floats) || d.si != len(d.utf8) || d.bi != len(d.raw) {
		return nil, errors.New("jserial: corrupt tape: trailing lane data")
	}
	return root, nil
}
