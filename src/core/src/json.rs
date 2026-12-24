//! JSON text <-> tape for Go/Rust JSON struct support.
//!
//! Follows JSON.stringify on output: undefined is dropped from objects, becomes
//! null in arrays; dates become ISO strings; BigInts become integer literals;
//! Sets become arrays; binary becomes base64; non-finite numbers become null.

use crate::bigint;
use crate::date;
use crate::error::{E_ALLOC, E_JSON, E_TAPE, E_UNSUPPORTED, E_UTF8, R};
use crate::shape::ShapeCache;
use crate::tape::*;
use crate::util::{base64_encode, str_end, utf16_units};
use serde::de::{DeserializeSeed, Error as DeError, MapAccess, SeqAccess, Visitor};
use serde::Deserializer;
use std::fmt;

pub const SAFE_INT: i64 = 9_007_199_254_740_992; // 2^53

fn ensure_vec<T>(v: &mut Vec<T>, n: usize) -> R<()> {
    if v.try_reserve(n).is_err() {
        Err(E_ALLOC)
    } else {
        Ok(())
    }
}

fn push_w(codec: &mut Codec, w: u32) -> R<()> {
    ensure_vec(&mut codec.w, 1)?;
    codec.w.push(w);
    Ok(())
}

fn push_f(codec: &mut Codec, v: f64) -> R<()> {
    ensure_vec(&mut codec.f, 1)?;
    codec.f.push(v);
    Ok(())
}

fn push_s(codec: &mut Codec, bytes: &[u8]) -> R<()> {
    ensure_vec(&mut codec.s, bytes.len())?;
    codec.s.extend_from_slice(bytes);
    Ok(())
}

fn push_b(codec: &mut Codec, bytes: &[u8]) -> R<()> {
    ensure_vec(&mut codec.b, bytes.len())?;
    codec.b.extend_from_slice(bytes);
    Ok(())
}

fn num_tape(codec: &mut Codec, v: f64) -> R<()> {
    let i = v as i32;
    if i as f64 == v && (-(1i32 << 27)..(1i32 << 27)).contains(&i) {
        push_w(codec, ((i as u32) << 4) | INT)
    } else {
        push_w(codec, F64)?;
        push_f(codec, v)
    }
}

fn number_text_tape(codec: &mut Codec, text: &str) -> R<()> {
    if !text.contains(['.', 'e', 'E']) {
        let canon = bigint::from_decimal(text).ok_or(E_JSON)?;
        if let Some(v) = bigint::to_i64(&canon) {
            num_tape(codec, v as f64)
        } else if let Some(v) = bigint::to_u64(&canon) {
            num_tape(codec, v as f64)
        } else {
            bigint_tape(codec, canon)
        }
    } else {
        let v: f64 = text.parse().map_err(|_| E_JSON)?;
        num_tape(codec, v)
    }
}

fn bigint_tape(codec: &mut Codec, canon: Vec<u8>) -> R<()> {
    if canon.len() > MAX_PAYLOAD {
        return Err(E_TAPE);
    }
    let len = canon.len();
    push_b(codec, &canon)?;
    push_w(codec, word(BIGINT, len))
}

struct TapeSeed<'a> {
    codec: &'a mut Codec,
}

impl<'de, 'a> DeserializeSeed<'de> for TapeSeed<'a> {
    type Value = ();

    fn deserialize<D>(self, deserializer: D) -> Result<(), D::Error>
    where
        D: Deserializer<'de>,
    {
        deserializer.deserialize_any(TapeVisitor { codec: self.codec })
    }
}

struct TapeVisitor<'a> {
    codec: &'a mut Codec,
}

impl<'de, 'a> Visitor<'de> for TapeVisitor<'a> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON value")
    }

    fn visit_bool<E: DeError>(self, v: bool) -> Result<(), E> {
        let tag = if v { TRUE } else { FALSE };
        push_w(self.codec, tag).map_err(|_| E::custom("jserial tape error"))
    }

    fn visit_i64<E: DeError>(self, v: i64) -> Result<(), E> {
        if v > SAFE_INT || v < -SAFE_INT {
            bigint_tape(self.codec, bigint::from_i64(v))
                .map_err(|_| E::custom("jserial tape error"))
        } else {
            num_tape(self.codec, v as f64).map_err(|_| E::custom("jserial tape error"))
        }
    }

    fn visit_u64<E: DeError>(self, v: u64) -> Result<(), E> {
        if v > SAFE_INT as u64 {
            bigint_tape(self.codec, bigint::from_u64(v))
                .map_err(|_| E::custom("jserial tape error"))
        } else {
            num_tape(self.codec, v as f64).map_err(|_| E::custom("jserial tape error"))
        }
    }

    fn visit_i128<E: DeError>(self, v: i128) -> Result<(), E> {
        let s = v.to_string();
        let canon = bigint::from_decimal(&s).ok_or_else(|| E::custom("bad integer"))?;
        bigint_tape(self.codec, canon).map_err(|_| E::custom("jserial tape error"))
    }

    fn visit_u128<E: DeError>(self, v: u128) -> Result<(), E> {
        let s = v.to_string();
        let canon = bigint::from_decimal(&s).ok_or_else(|| E::custom("bad integer"))?;
        bigint_tape(self.codec, canon).map_err(|_| E::custom("jserial tape error"))
    }

    fn visit_f64<E: DeError>(self, v: f64) -> Result<(), E> {
        num_tape(self.codec, v).map_err(|_| E::custom("jserial tape error"))
    }

    fn visit_str<E: DeError>(self, v: &str) -> Result<(), E> {
        if v.len() > MAX_PAYLOAD * 4 {
            return Err(E::custom("string too large"));
        }
        let units = utf16_units(v.as_bytes());
        if units > MAX_PAYLOAD {
            return Err(E::custom("string too large"));
        }
        push_s(self.codec, v.as_bytes()).map_err(|_| E::custom("jserial tape error"))?;
        push_w(self.codec, word(STR, units)).map_err(|_| E::custom("jserial tape error"))
    }

    fn visit_string<E: DeError>(self, v: String) -> Result<(), E> {
        if v.len() > MAX_PAYLOAD * 4 {
            return Err(E::custom("string too large"));
        }
        let units = utf16_units(v.as_bytes());
        if units > MAX_PAYLOAD {
            return Err(E::custom("string too large"));
        }
        push_s(self.codec, v.as_bytes()).map_err(|_| E::custom("jserial tape error"))?;
        push_w(self.codec, word(STR, units)).map_err(|_| E::custom("jserial tape error"))
    }

    fn visit_unit<E: DeError>(self) -> Result<(), E> {
        push_w(self.codec, NULL).map_err(|_| E::custom("jserial tape error"))
    }

    fn visit_none<E: DeError>(self) -> Result<(), E> {
        push_w(self.codec, NULL).map_err(|_| E::custom("jserial tape error"))
    }

    fn visit_some<D>(self, deserializer: D) -> Result<(), D::Error>
    where
        D: Deserializer<'de>,
    {
        TapeSeed { codec: self.codec }.deserialize(deserializer)
    }

    fn visit_seq<A>(self, mut seq: A) -> Result<(), A::Error>
    where
        A: SeqAccess<'de>,
    {
        let at = self.codec.w.len();
        push_w(self.codec, 0).map_err(|_| A::Error::custom("jserial tape error"))?;
        let mut count: usize = 0;
        while seq
            .next_element_seed(TapeSeed {
                codec: &mut *self.codec,
            })?
            .is_some()
        {
            count += 1;
            if count > MAX_PAYLOAD {
                return Err(A::Error::custom("array too large"));
            }
        }
        self.codec.w[at] = word(ARR, count);
        Ok(())
    }

    fn visit_map<A>(self, mut map: A) -> Result<(), A::Error>
    where
        A: MapAccess<'de>,
    {
        // serde_json's arbitrary_precision represents integers that do not fit
        // u64/i128 as a synthetic single-field map with this private key.
        if let Some(key) = map.next_key::<String>()? {
            if key == "$serde_json::private::Number" {
                let text = map.next_value::<String>()?;
                number_text_tape(self.codec, &text)
                    .map_err(|_| A::Error::custom("jserial number error"))?;
                return Ok(());
            }
            let at = self.codec.w.len();
            push_w(self.codec, 0).map_err(|_| A::Error::custom("jserial tape error"))?;
            let mut keys: Vec<String> = Vec::new();
            keys.push(key);
            map.next_value_seed(TapeSeed {
                codec: &mut *self.codec,
            })?;
            while let Some(key) = map.next_key::<String>()? {
                if keys.len() >= MAX_PAYLOAD {
                    return Err(A::Error::custom("object too large"));
                }
                keys.push(key);
                map.next_value_seed(TapeSeed {
                    codec: &mut *self.codec,
                })?;
            }
            let id = self
                .codec
                .shapes
                .intern_keys(&keys)
                .map_err(|_| A::Error::custom("jserial shape error"))?;
            if id as usize > MAX_PAYLOAD {
                return Err(A::Error::custom("too many shapes"));
            }
            self.codec.w[at] = word(OBJ, id as usize);
            return Ok(());
        }
        let at = self.codec.w.len();
        push_w(self.codec, 0).map_err(|_| A::Error::custom("jserial tape error"))?;
        let mut keys: Vec<String> = Vec::new();
        while let Some(key) = map.next_key::<String>()? {
            if keys.len() >= MAX_PAYLOAD {
                return Err(A::Error::custom("object too large"));
            }
            keys.push(key);
            map.next_value_seed(TapeSeed {
                codec: &mut *self.codec,
            })?;
        }
        let id = self
            .codec
            .shapes
            .intern_keys(&keys)
            .map_err(|_| A::Error::custom("jserial shape error"))?;
        if id as usize > MAX_PAYLOAD {
            return Err(A::Error::custom("too many shapes"));
        }
        self.codec.w[at] = word(OBJ, id as usize);
        Ok(())
    }
}

/// Parse UTF-8 JSON into the codec tape lanes (clears them first).
pub fn json_in(codec: &mut Codec, json: &[u8]) -> R<()> {
    codec.clear_tape();
    let mut de = serde_json::Deserializer::from_slice(json);
    let seed = TapeSeed { codec };
    seed.deserialize(&mut de).map_err(|_| E_JSON)?;
    de.end().map_err(|_| E_JSON)?;
    codec.ascii = false;
    Ok(())
}

// ─── tape -> JSON text (iterative) ───────────────────────────────────────────

enum JFrame {
    Arr { left: u64, first: bool },
    Obj { shape: u32, idx: usize, first: bool },
}

struct JsonWriter<'a> {
    w: &'a [u32],
    f: &'a [f64],
    s: &'a [u8],
    b: &'a [u8],
    shapes: &'a ShapeCache,
    wi: usize,
    fi: usize,
    si: usize,
    bi: usize,
    out: Vec<u8>,
    subtype: u32,
}

impl<'a> JsonWriter<'a> {
    fn write_str_json(&mut self, bytes: &[u8]) -> R<()> {
        let s = std::str::from_utf8(bytes).map_err(|_| E_UTF8)?;
        serde_json::to_writer(&mut self.out, s).map_err(|_| E_JSON)
    }

    fn write_key(&mut self, key: &str) -> R<()> {
        serde_json::to_writer(&mut self.out, key).map_err(|_| E_JSON)?;
        self.out.push(b':');
        Ok(())
    }

    fn write_value(&mut self, stack: &mut Vec<JFrame>) -> R<()> {
        let wd = *self.w.get(self.wi).ok_or(E_TAPE)?;
        self.wi += 1;
        let n = payload(wd);
        match wd & T_MASK {
            NULL => self.out.extend_from_slice(b"null"),
            FALSE => self.out.extend_from_slice(b"false"),
            TRUE => self.out.extend_from_slice(b"true"),
            UNDEF => {
                // At root; arrays convert child UNDEF to null before calling
                // write_value, objects skip it.
                self.out.extend_from_slice(b"null");
            }
            INT => {
                serde_json::to_writer(&mut self.out, &int_payload(wd)).map_err(|_| E_JSON)?;
            }
            F64 => {
                let v = *self.f.get(self.fi).ok_or(E_TAPE)?;
                self.fi += 1;
                if !v.is_finite() {
                    self.out.extend_from_slice(b"null");
                } else if v.fract() == 0.0
                    && v.abs() < 1e21
                    && v >= i64::MIN as f64
                    && v <= i64::MAX as f64
                {
                    serde_json::to_writer(&mut self.out, &(v as i64)).map_err(|_| E_JSON)?;
                } else {
                    serde_json::to_writer(&mut self.out, &v).map_err(|_| E_JSON)?;
                }
            }
            STR => {
                let end = str_end(self.s, self.si, n).ok_or(E_TAPE)?;
                let bytes = self.s.get(self.si..end).ok_or(E_TAPE)?;
                self.si = end;
                self.write_str_json(bytes)?;
            }
            ARR => {
                if n > MAX_PAYLOAD {
                    return Err(E_TAPE);
                }
                self.out.push(b'[');
                stack.push(JFrame::Arr {
                    left: n as u64,
                    first: true,
                });
            }
            SET => {
                if n > MAX_PAYLOAD {
                    return Err(E_TAPE);
                }
                self.out.push(b'[');
                stack.push(JFrame::Arr {
                    left: n as u64,
                    first: true,
                });
            }
            OBJ => {
                if self.shapes.shapes.get(n).is_none() {
                    return Err(E_TAPE);
                }
                self.out.push(b'{');
                stack.push(JFrame::Obj {
                    shape: n as u32,
                    idx: 0,
                    first: true,
                });
            }
            BIN => {
                let end = self.bi.checked_add(n).ok_or(E_TAPE)?;
                let bytes = self.b.get(self.bi..end).ok_or(E_TAPE)?;
                self.bi = end;
                let enc = base64_encode(bytes);
                self.out.push(b'"');
                self.out.extend_from_slice(&enc);
                self.out.push(b'"');
            }
            DATE => {
                let ms = *self.f.get(self.fi).ok_or(E_TAPE)?;
                self.fi += 1;
                match date::iso_string(ms) {
                    Some(s) => serde_json::to_writer(&mut self.out, &s).map_err(|_| E_JSON)?,
                    None => self.out.extend_from_slice(b"null"),
                }
            }
            BIGINT => {
                let end = self.bi.checked_add(n).ok_or(E_TAPE)?;
                let bytes = self.b.get(self.bi..end).ok_or(E_TAPE)?;
                self.bi = end;
                let dec = bigint::to_decimal(bytes);
                self.out.extend_from_slice(dec.as_bytes());
            }
            TYPED => {
                let len = *self.w.get(self.wi).ok_or(E_TAPE)? as usize;
                self.wi += 1;
                let end = self.bi.checked_add(len).ok_or(E_TAPE)?;
                let bytes = self.b.get(self.bi..end).ok_or(E_TAPE)?;
                self.bi = end;
                if n == 1 {
                    let enc = base64_encode(bytes);
                    self.out.push(b'"');
                    self.out.extend_from_slice(&enc);
                    self.out.push(b'"');
                } else {
                    self.subtype = n as u32;
                    return Err(E_UNSUPPORTED);
                }
            }
            MAP => return Err(E_TAPE),
            EXT => {
                self.subtype = 0x100 | n as u32;
                return Err(E_UNSUPPORTED);
            }
            _ => return Err(E_TAPE),
        }
        Ok(())
    }

    fn finish(&mut self) -> R<()> {
        let mut stack: Vec<JFrame> = Vec::new();
        let mut root_done = false;
        loop {
            if !root_done {
                root_done = true;
                self.write_value(&mut stack)?;
                if stack.is_empty() {
                    break;
                }
                continue;
            }
            let frame = match stack.last_mut() {
                Some(f) => f,
                None => break,
            };
            match frame {
                JFrame::Arr { left, first } => {
                    if *left == 0 {
                        self.out.push(b']');
                        stack.pop();
                        if stack.is_empty() {
                            break;
                        }
                    } else {
                        if !*first {
                            self.out.push(b',');
                        }
                        *first = false;
                        *left -= 1;
                        // Array undefined elements become null.
                        if self.w.get(self.wi).map(|&x| x & T_MASK) == Some(UNDEF) {
                            self.wi += 1;
                            self.out.extend_from_slice(b"null");
                        } else {
                            self.write_value(&mut stack)?;
                        }
                    }
                }
                JFrame::Obj { shape, idx, first } => {
                    let key_count = self
                        .shapes
                        .shapes
                        .get(*shape as usize)
                        .ok_or(E_TAPE)?
                        .keys
                        .len();
                    if *idx >= key_count {
                        self.out.push(b'}');
                        stack.pop();
                        if stack.is_empty() {
                            break;
                        }
                        continue;
                    }
                    // Object properties whose value is undefined are dropped.
                    if self.w.get(self.wi).map(|&x| x & T_MASK) == Some(UNDEF) {
                        self.wi += 1;
                        *idx += 1;
                        continue;
                    }
                    if !*first {
                        self.out.push(b',');
                    }
                    *first = false;
                    let key = {
                        let sh = self.shapes.shapes.get(*shape as usize).ok_or(E_TAPE)?;
                        sh.keys.get(*idx).ok_or(E_TAPE)?.clone()
                    };
                    *idx += 1;
                    self.write_key(&key)?;
                    self.write_value(&mut stack)?;
                }
            }
        }
        Ok(())
    }
}

/// Convert the current tape lanes into JSON text in `codec.json`.
pub fn json_out(codec: &mut Codec) -> R<()> {
    let old = std::mem::take(&mut codec.json);
    let mut writer = JsonWriter {
        w: &codec.w,
        f: &codec.f,
        s: &codec.s,
        b: &codec.b,
        shapes: &codec.shapes,
        wi: 0,
        fi: 0,
        si: 0,
        bi: 0,
        out: old,
        subtype: 0,
    };
    writer.out.clear();
    let result = writer.finish();
    let subtype = writer.subtype;
    let consumed = writer.wi == writer.w.len()
        && writer.fi == writer.f.len()
        && writer.si == writer.s.len()
        && writer.bi == writer.b.len();
    codec.json = writer.out;
    match result {
        Ok(()) if !consumed => Err(E_TAPE),
        Ok(()) => Ok(()),
        Err(e) => {
            codec.subtype = subtype;
            Err(e)
        }
    }
}
