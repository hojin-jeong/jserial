package jserial

import "encoding/json"

// EncodeJSON converts JSON text into a jserial frame.
func (c *Codec) EncodeJSON(text []byte) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.checkOpen(); err != nil {
		return nil, err
	}
	ptr, err := c.writeInput(text)
	if err != nil {
		return nil, err
	}
	res, err := c.call("js_encode_json", uint64(ptr), uint64(len(text)))
	if err != nil {
		return nil, err
	}
	if code := uint32(res) & statusMask; code != 0 {
		return nil, statusError("encode JSON", code)
	}
	st, err := c.sync()
	if err != nil {
		return nil, err
	}
	return c.readCopy(st[12], st[13])
}

// DecodeJSON converts a jserial frame into JSON text.
func (c *Codec) DecodeJSON(frame []byte) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.checkOpen(); err != nil {
		return nil, err
	}
	ptr, err := c.writeInput(frame)
	if err != nil {
		return nil, err
	}
	res, err := c.call("js_decode_json", uint64(ptr), uint64(len(frame)))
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
			return nil, &UnsupportedTypeError{Type: subtypeName(uint32(sub))}
		}
		return nil, statusError("decode JSON", code)
	}
	st, err := c.sync()
	if err != nil {
		return nil, err
	}
	return c.readCopy(st[14], st[15])
}

// Marshal encodes v as JSON, then converts that JSON into a jserial frame so
// structs work.
func (c *Codec) Marshal(v any) ([]byte, error) {
	data, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return c.EncodeJSON(data)
}

// Unmarshal converts a jserial frame into JSON, then decodes that JSON into
// v so structs work.
func (c *Codec) Unmarshal(frame []byte, v any) error {
	data, err := c.DecodeJSON(frame)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, v)
}
