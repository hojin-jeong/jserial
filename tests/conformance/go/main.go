package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"os"
	"sort"
	"strconv"
	"time"
	"unicode/utf16"

	jserial "github.com/hojin-jeong/jserial/go"
)

type request struct {
	Mode         string            `json:"mode"`
	Values       map[string]any    `json:"values"`
	Frames       map[string]string `json:"frames"`
	JsOnlyFrames map[string]string `json:"jsOnlyFrames"`
}

type response struct {
	Frames map[string]any `json:"frames"`
	JsOnly map[string]any `json:"jsOnly,omitempty"`
}

func fail(format string, args ...any) {
	fmt.Fprintf(os.Stderr, format+"\n", args...)
	os.Exit(1)
}

func scalarString(v any) (string, error) {
	switch x := v.(type) {
	case string:
		return x, nil
	case json.Number:
		return x.String(), nil
	default:
		return "", fmt.Errorf("expected a string scalar, got %T", v)
	}
}

func buildBytes(spec map[string]any) ([]byte, error) {
	if v, ok := spec["v"].(string); ok {
		out, err := base64.StdEncoding.DecodeString(v)
		if err != nil {
			return nil, fmt.Errorf("invalid base64 bytes: %w", err)
		}
		if out == nil {
			out = make([]byte, 0)
		}
		return out, nil
	}
	pattern, _ := spec["pattern"].(string)
	if pattern == "seq31" {
		size, err := scalarString(spec["size"])
		if err != nil {
			return nil, fmt.Errorf("bytes size: %w", err)
		}
		n, err := strconv.ParseInt(size, 10, 32)
		if err != nil || n < 0 {
			return nil, fmt.Errorf("invalid bytes size %q", size)
		}
		out := make([]byte, n)
		for i := range out {
			out[i] = byte(i*31 + 7)
		}
		return out, nil
	}
	return nil, fmt.Errorf("unknown bytes description")
}

func buildValue(raw any) (any, error) {
	spec, ok := raw.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("value spec must be an object")
	}
	tag, _ := spec["$"].(string)
	switch tag {
	case "null":
		return nil, nil
	case "undefined":
		return jserial.Undefined{}, nil
	case "bool":
		v, ok := spec["v"].(bool)
		if !ok {
			return nil, fmt.Errorf("bool spec missing v")
		}
		return v, nil
	case "number":
		text, err := scalarString(spec["v"])
		if err != nil {
			return nil, err
		}
		v, err := strconv.ParseFloat(text, 64)
		if err != nil {
			return nil, fmt.Errorf("invalid number %q: %w", text, err)
		}
		return v, nil
	case "string":
		v, ok := spec["v"].(string)
		if !ok {
			return nil, fmt.Errorf("string spec missing v")
		}
		return v, nil
	case "utf16":
		list, ok := spec["units"].([]any)
		if !ok {
			return nil, fmt.Errorf("utf16 spec missing units")
		}
		units := make([]uint16, len(list))
		for i, item := range list {
			text, err := scalarString(item)
			if err != nil {
				return nil, fmt.Errorf("utf16 unit[%d]: %w", i, err)
			}
			code, err := strconv.ParseUint(text, 10, 16)
			if err != nil {
				return nil, fmt.Errorf("invalid UTF-16 code unit %q", text)
			}
			units[i] = uint16(code)
		}
		return string(utf16.Decode(units)), nil
	case "bigint":
		text, err := scalarString(spec["v"])
		if err != nil {
			return nil, err
		}
		x, ok := new(big.Int).SetString(text, 10)
		if !ok {
			return nil, fmt.Errorf("invalid bigint %q", text)
		}
		return x, nil
	case "date":
		text, err := scalarString(spec["ms"])
		if err != nil {
			return nil, err
		}
		ms, err := strconv.ParseInt(text, 10, 64)
		if err != nil {
			return nil, fmt.Errorf("invalid date ms %q: %w", text, err)
		}
		return time.UnixMilli(ms).UTC(), nil
	case "bytes":
		return buildBytes(spec)
	case "array":
		list, ok := spec["v"].([]any)
		if !ok {
			return nil, fmt.Errorf("array spec missing v")
		}
		out := make([]any, len(list))
		for i, item := range list {
			v, err := buildValue(item)
			if err != nil {
				return nil, fmt.Errorf("array[%d]: %w", i, err)
			}
			out[i] = v
		}
		return out, nil
	case "set":
		list, ok := spec["v"].([]any)
		if !ok {
			return nil, fmt.Errorf("set spec missing v")
		}
		out := make(jserial.Set, len(list))
		for i, item := range list {
			v, err := buildValue(item)
			if err != nil {
				return nil, fmt.Errorf("set[%d]: %w", i, err)
			}
			out[i] = v
		}
		return out, nil
	case "object":
		pairs, ok := spec["v"].([]any)
		if !ok {
			return nil, fmt.Errorf("object spec missing v")
		}
		out := make(map[string]any, len(pairs))
		for i, pair := range pairs {
			entry, ok := pair.([]any)
			if !ok || len(entry) != 2 {
				return nil, fmt.Errorf("object[%d]: invalid entry", i)
			}
			key, ok := entry[0].(string)
			if !ok {
				return nil, fmt.Errorf("object[%d]: key must be a string", i)
			}
			v, err := buildValue(entry[1])
			if err != nil {
				return nil, fmt.Errorf("object[%d] %s: %w", i, key, err)
			}
			out[key] = v
		}
		return out, nil
	default:
		return nil, fmt.Errorf("unknown value tag %q", tag)
	}
}

func utf16Less(a, b string) bool {
	ua := utf16.Encode([]rune(a))
	ub := utf16.Encode([]rune(b))
	for i := 0; i < len(ua) && i < len(ub); i++ {
		if ua[i] != ub[i] {
			return ua[i] < ub[i]
		}
	}
	return len(ua) < len(ub)
}

func describeValue(value any) (any, error) {
	switch v := value.(type) {
	case nil:
		return map[string]any{"$": "null"}, nil
	case jserial.Undefined:
		return map[string]any{"$": "undefined"}, nil
	case bool:
		return map[string]any{"$": "bool", "v": v}, nil
	case float64:
		return map[string]any{"$": "number", "bits": fmt.Sprintf("%016x", math.Float64bits(v))}, nil
	case string:
		return map[string]any{"$": "string", "v": v}, nil
	case *big.Int:
		if v == nil {
			return map[string]any{"$": "null"}, nil
		}
		return map[string]any{"$": "bigint", "v": v.String()}, nil
	case time.Time:
		return map[string]any{"$": "date", "ms": strconv.FormatInt(v.UnixMilli(), 10)}, nil
	case []byte:
		return map[string]any{"$": "bytes", "v": base64.StdEncoding.EncodeToString(v)}, nil
	case jserial.Set:
		items := make([]any, len(v))
		for i, item := range v {
			d, err := describeValue(item)
			if err != nil {
				return nil, err
			}
			items[i] = d
		}
		return map[string]any{"$": "set", "v": items}, nil
	case []any:
		items := make([]any, len(v))
		for i, item := range v {
			d, err := describeValue(item)
			if err != nil {
				return nil, err
			}
			items[i] = d
		}
		return map[string]any{"$": "array", "v": items}, nil
	case map[string]any:
		keys := make([]string, 0, len(v))
		for key := range v {
			keys = append(keys, key)
		}
		sort.Slice(keys, func(i, j int) bool { return utf16Less(keys[i], keys[j]) })
		entries := make([]any, len(keys))
		for i, key := range keys {
			d, err := describeValue(v[key])
			if err != nil {
				return nil, fmt.Errorf("object %s: %w", key, err)
			}
			entries[i] = []any{key, d}
		}
		return map[string]any{"$": "object", "v": entries}, nil
	default:
		return nil, fmt.Errorf("cannot describe decoded Go value of type %T", value)
	}
}

func decodeFrame(codec *jserial.Codec, b64 string) (any, error) {
	data, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return nil, fmt.Errorf("invalid base64 frame: %w", err)
	}
	return codec.Decode(data)
}

func run(req request, codec *jserial.Codec) (response, error) {
	out := response{}
	switch req.Mode {
	case "encode":
		frames := make(map[string]any, len(req.Values))
		for name, spec := range req.Values {
			value, err := buildValue(spec)
			if err != nil {
				return out, fmt.Errorf("encode %s: %w", name, err)
			}
			frame, err := codec.Encode(value)
			if err != nil {
				return out, fmt.Errorf("encode %s: %w", name, err)
			}
			frames[name] = base64.StdEncoding.EncodeToString(frame)
		}
		out.Frames = frames
		return out, nil
	case "decode":
		frames := make(map[string]any, len(req.Frames))
		for key, b64 := range req.Frames {
			value, err := decodeFrame(codec, b64)
			if err != nil {
				return out, fmt.Errorf("decode %s: %w", key, err)
			}
			desc, err := describeValue(value)
			if err != nil {
				return out, fmt.Errorf("decode %s: %w", key, err)
			}
			frames[key] = desc
		}
		out.Frames = frames
		if req.JsOnlyFrames != nil {
			jsOnly := make(map[string]any, len(req.JsOnlyFrames))
			for name, b64 := range req.JsOnlyFrames {
				value, err := decodeFrame(codec, b64)
				if err != nil {
					jsOnly[name] = map[string]any{"error": err.Error()}
					continue
				}
				desc, descErr := describeValue(value)
				if descErr != nil {
					desc = fmt.Sprint(value)
				}
				jsOnly[name] = map[string]any{"decoded": desc}
			}
			out.JsOnly = jsOnly
		}
		return out, nil
	default:
		return out, fmt.Errorf("unknown mode %q", req.Mode)
	}
}

func main() {
	decoder := json.NewDecoder(os.Stdin)
	decoder.UseNumber()
	var req request
	if err := decoder.Decode(&req); err != nil {
		fail("parse request: %v", err)
	}
	codec, err := jserial.New()
	if err != nil {
		fail("init jserial: %v", err)
	}
	defer codec.Close()
	resp, err := run(req, codec)
	if err != nil {
		fail("%v", err)
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(resp); err != nil {
		fail("marshal response: %v", err)
	}
	if _, err := os.Stdout.Write(bytes.TrimSuffix(buf.Bytes(), []byte("\n"))); err != nil {
		fail("write response: %v", err)
	}
}
