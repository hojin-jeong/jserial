//! JSON text <-> tape for Go/Rust JSON struct support.
//!
//! Parsing accepts arbitrary-size integer literals (sent as BigInt tape nodes
//! when outside +/-2^53) and JSON escapes including lone surrogates (mapped to
//! U+FFFD, matching JSON.parse/encoding/json and TextEncoder). Writing follows
//! JSON.stringify conventions: Date -> ISO string or null, BigInt -> integer
//! literal, Set -> array, binary/Uint8Array(code 1) -> base64 string, undefined
//! dropped from objects / null in arrays or root, non-finite numbers -> null.

use crate::bigint;
use crate::date;
use crate::error::{E_ALLOC, E_JSON, E_TAPE, E_UNSUPPORTED, E_UTF8, R};
use crate::shape::ShapeCache;
use crate::tape::*;
use crate::util::{base64_encode_into, reserve, str_end, utf16_units};

const SAFE_INT: i64 = 9_007_199_254_740_992; // 2^53
const MAX_DEPTH: u32 = 512;

fn ensure_vec<T>(v: &mut Vec<T>, n: usize) -> R<()> {
    reserve(v, n)
}

#[inline]
fn out_push(out: &mut Vec<u8>, b: u8) -> R<()> {
    reserve(out, 1)?;
    out.push(b);
    Ok(())
}

fn out_extend(out: &mut Vec<u8>, bytes: &[u8]) -> R<()> {
    reserve(out, bytes.len())?;
    out.extend_from_slice(bytes);
    Ok(())
}

#[inline]
fn str_push(out: &mut String, ch: char) -> R<()> {
    reserve(out, ch.len_utf8())?;
    out.push(ch);
    Ok(())
}

fn str_push_str(out: &mut String, s: &str) -> R<()> {
    reserve(out, s.len())?;
    out.push_str(s);
    Ok(())
}

struct FmtOut<'a>(&'a mut Vec<u8>);

impl std::fmt::Write for FmtOut<'_> {
    fn write_str(&mut self, s: &str) -> std::fmt::Result {
        if reserve(self.0, s.len()).is_err() {
            return Err(std::fmt::Error);
        }
        self.0.extend_from_slice(s.as_bytes());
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

fn push_str_node(codec: &mut Codec, s: &str) -> R<()> {
    let bytes = s.as_bytes();
    if bytes.len() > MAX_PAYLOAD * 4 {
        return Err(E_TAPE);
    }
    let units = utf16_units(bytes);
    if units > MAX_PAYLOAD {
        return Err(E_TAPE);
    }
    ensure_vec(&mut codec.s, bytes.len())?;
    codec.s.extend_from_slice(bytes);
    push_w(codec, word(STR, units))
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

fn bigint_tape(codec: &mut Codec, canon: Vec<u8>) -> R<()> {
    if canon.len() > MAX_PAYLOAD {
        return Err(E_TAPE);
    }
    let len = canon.len();
    ensure_vec(&mut codec.b, len)?;
    codec.b.extend_from_slice(&canon);
    push_w(codec, word(BIGINT, len))
}

struct Parser<'a, 'b> {
    b: &'a [u8],
    p: usize,
    codec: &'b mut Codec,
}

impl<'a, 'b> Parser<'a, 'b> {
    fn ws(&mut self) {
        while let Some(&c) = self.b.get(self.p) {
            if c == b' ' || c == b'\t' || c == b'\n' || c == b'\r' {
                self.p += 1;
            } else {
                break;
            }
        }
    }

    fn hex4(&mut self) -> R<u16> {
        let mut v: u16 = 0;
        for _ in 0..4 {
            let c = *self.b.get(self.p).ok_or(E_JSON)?;
            self.p += 1;
            let d = match c {
                b'0'..=b'9' => (c - b'0') as u16,
                b'a'..=b'f' => (c - b'a' + 10) as u16,
                b'A'..=b'F' => (c - b'A' + 10) as u16,
                _ => return Err(E_JSON),
            };
            v = (v << 4) | d;
        }
        Ok(v)
    }

    /// Parse a JSON string starting at the opening quote into `out`.
    fn parse_string_into(&mut self, out: &mut String) -> R<()> {
        if self.b.get(self.p) != Some(&b'"') {
            return Err(E_JSON);
        }
        self.p += 1;
        loop {
            let c = *self.b.get(self.p).ok_or(E_JSON)?;
            match c {
                b'"' => {
                    self.p += 1;
                    return Ok(());
                }
                b'\\' => {
                    self.p += 1;
                    let e = *self.b.get(self.p).ok_or(E_JSON)?;
                    self.p += 1;
                    match e {
                        b'"' => str_push(out, '"')?,
                        b'\\' => str_push(out, '\\')?,
                        b'/' => str_push(out, '/')?,
                        b'b' => str_push(out, '\u{08}')?,
                        b'f' => str_push(out, '\u{0c}')?,
                        b'n' => str_push(out, '\n')?,
                        b'r' => str_push(out, '\r')?,
                        b't' => str_push(out, '\t')?,
                        b'u' => {
                            let u = self.hex4()?;
                            if (0xd800..=0xdbff).contains(&u) {
                                let save = self.p;
                                if self.b.get(self.p) == Some(&b'\\')
                                    && self.b.get(self.p + 1) == Some(&b'u')
                                {
                                    self.p += 2;
                                    let low = self.hex4()?;
                                    if (0xdc00..=0xdfff).contains(&low) {
                                        let cp = 0x10000
                                            + (((u as u32 - 0xd800) << 10) | (low as u32 - 0xdc00));
                                        str_push(out, char::from_u32(cp).unwrap_or('\u{FFFD}'))?;
                                    } else {
                                        self.p = save;
                                        str_push(out, '\u{FFFD}')?;
                                    }
                                } else {
                                    str_push(out, '\u{FFFD}')?;
                                }
                            } else if (0xdc00..=0xdfff).contains(&u) {
                                str_push(out, '\u{FFFD}')?;
                            } else {
                                str_push(out, char::from_u32(u as u32).unwrap_or('\u{FFFD}'))?;
                            }
                        }
                        _ => return Err(E_JSON),
                    }
                }
                0..=0x1f => return Err(E_JSON),
                0x20..=0x7f => {
                    str_push(out, c as char)?;
                    self.p += 1;
                }
                _ => {
                    let len = match c {
                        0xc2..=0xdf => 2,
                        0xe0..=0xef => 3,
                        0xf0..=0xf4 => 4,
                        _ => return Err(E_JSON),
                    };
                    let end = self.p + len;
                    let bytes = self.b.get(self.p..end).ok_or(E_JSON)?;
                    let s = std::str::from_utf8(bytes).map_err(|_| E_JSON)?;
                    str_push_str(out, s)?;
                    self.p = end;
                }
            }
        }
    }

    fn parse_string(&mut self) -> R<String> {
        let mut out = String::new();
        self.parse_string_into(&mut out)?;
        Ok(out)
    }

    fn parse_number(&mut self) -> R<()> {
        let start = self.p;
        if self.b.get(self.p) == Some(&b'-') {
            self.p += 1;
        }
        match self.b.get(self.p) {
            Some(b'0') => self.p += 1,
            Some(b'1'..=b'9') => {
                self.p += 1;
                while matches!(self.b.get(self.p), Some(b'0'..=b'9')) {
                    self.p += 1;
                }
            }
            _ => return Err(E_JSON),
        }
        let mut is_float = false;
        if self.b.get(self.p) == Some(&b'.') {
            is_float = true;
            self.p += 1;
            if !matches!(self.b.get(self.p), Some(b'0'..=b'9')) {
                return Err(E_JSON);
            }
            while matches!(self.b.get(self.p), Some(b'0'..=b'9')) {
                self.p += 1;
            }
        }
        if matches!(self.b.get(self.p), Some(b'e') | Some(b'E')) {
            is_float = true;
            self.p += 1;
            if matches!(self.b.get(self.p), Some(b'+') | Some(b'-')) {
                self.p += 1;
            }
            if !matches!(self.b.get(self.p), Some(b'0'..=b'9')) {
                return Err(E_JSON);
            }
            while matches!(self.b.get(self.p), Some(b'0'..=b'9')) {
                self.p += 1;
            }
        }
        let text = std::str::from_utf8(&self.b[start..self.p]).map_err(|_| E_JSON)?;
        if is_float {
            let v: f64 = text.parse().map_err(|_| E_JSON)?;
            num_tape(self.codec, v)
        } else {
            let canon = match bigint::from_decimal_checked(text)? {
                Some(canon) => canon,
                None => return Err(E_JSON),
            };
            if let Some(v) = bigint::to_i64(&canon) {
                if (-SAFE_INT..=SAFE_INT).contains(&v) {
                    return num_tape(self.codec, v as f64);
                }
            } else if let Some(v) = bigint::to_u64(&canon) {
                if v <= SAFE_INT as u64 {
                    return num_tape(self.codec, v as f64);
                }
            }
            bigint_tape(self.codec, canon)
        }
    }

    fn parse_value(&mut self, depth: u32) -> R<()> {
        if depth > MAX_DEPTH {
            return Err(E_JSON);
        }
        self.ws();
        let c = *self.b.get(self.p).ok_or(E_JSON)?;
        match c {
            b'n' => {
                if self.b.get(self.p..self.p + 4) != Some(b"null") {
                    return Err(E_JSON);
                }
                self.p += 4;
                push_w(self.codec, NULL)
            }
            b't' => {
                if self.b.get(self.p..self.p + 4) != Some(b"true") {
                    return Err(E_JSON);
                }
                self.p += 4;
                push_w(self.codec, TRUE)
            }
            b'f' => {
                if self.b.get(self.p..self.p + 5) != Some(b"false") {
                    return Err(E_JSON);
                }
                self.p += 5;
                push_w(self.codec, FALSE)
            }
            b'"' => {
                let s = self.parse_string()?;
                push_str_node(self.codec, &s)
            }
            b'[' => {
                self.p += 1;
                let at = self.codec.w.len();
                push_w(self.codec, 0)?;
                self.ws();
                let mut count = 0usize;
                if self.b.get(self.p) == Some(&b']') {
                    self.p += 1;
                } else {
                    loop {
                        self.parse_value(depth + 1)?;
                        count += 1;
                        if count > MAX_PAYLOAD {
                            return Err(E_TAPE);
                        }
                        self.ws();
                        match self.b.get(self.p) {
                            Some(b',') => {
                                self.p += 1;
                            }
                            Some(b']') => {
                                self.p += 1;
                                break;
                            }
                            _ => return Err(E_JSON),
                        }
                    }
                }
                self.codec.w[at] = word(ARR, count);
                Ok(())
            }
            b'{' => {
                self.p += 1;
                let at = self.codec.w.len();
                push_w(self.codec, 0)?;
                let mut keys: Vec<String> = Vec::new();
                self.ws();
                if self.b.get(self.p) == Some(&b'}') {
                    self.p += 1;
                } else {
                    loop {
                        self.ws();
                        let key = self.parse_string()?;
                        if keys.len() >= MAX_PAYLOAD {
                            return Err(E_TAPE);
                        }
                        ensure_vec(&mut keys, 1)?;
                        keys.push(key);
                        self.ws();
                        if self.b.get(self.p) != Some(&b':') {
                            return Err(E_JSON);
                        }
                        self.p += 1;
                        self.parse_value(depth + 1)?;
                        self.ws();
                        match self.b.get(self.p) {
                            Some(b',') => {
                                self.p += 1;
                            }
                            Some(b'}') => {
                                self.p += 1;
                                break;
                            }
                            _ => return Err(E_JSON),
                        }
                    }
                }
                let id = self.codec.shapes.intern_keys(keys)?;
                if id as usize > MAX_PAYLOAD {
                    return Err(E_TAPE);
                }
                self.codec.w[at] = word(OBJ, id as usize);
                Ok(())
            }
            b'-' | b'0'..=b'9' => self.parse_number(),
            _ => Err(E_JSON),
        }
    }
}

/// Parse UTF-8 JSON into the codec tape lanes (clears them first).
pub fn json_in(codec: &mut Codec, json: &[u8]) -> R<()> {
    codec.clear_tape();
    let mut parser = Parser {
        b: json,
        p: 0,
        codec,
    };
    parser.parse_value(0)?;
    parser.ws();
    if parser.p != parser.b.len() {
        return Err(E_JSON);
    }
    parser.codec.ascii = parser.codec.s.is_ascii();
    Ok(())
}

// ─── tape -> JSON text (iterative) ───────────────────────────────────────────

/// True when `b` contains a byte that JSON strings must escape.
#[inline]
fn needs_escape(b: &[u8]) -> bool {
    b.iter().any(|&c| c < 0x20 || c == b'"' || c == b'\\')
}

fn json_escaped_len(s: &str) -> usize {
    let b = s.as_bytes();
    if !needs_escape(b) {
        return b.len();
    }
    let mut len = 0usize;
    for &c in b {
        len = len.saturating_add(match c {
            b'"' | b'\\' | 0x08 | 0x0c | b'\n' | b'\r' | b'\t' => 2,
            0..=0x1f => 6,
            _ => 1,
        });
    }
    len
}

pub fn push_json_string(out: &mut Vec<u8>, s: &str) -> R<()> {
    let body = json_escaped_len(s);
    let total = match body.checked_add(2) {
        Some(v) => v,
        None => return Err(E_ALLOC),
    };
    reserve(out, total)?;
    out.push(b'"');
    if body == s.len() {
        out.extend_from_slice(s.as_bytes());
        out.push(b'"');
        return Ok(());
    }
    for ch in s.chars() {
        match ch {
            '"' => out.extend_from_slice(b"\\\""),
            '\\' => out.extend_from_slice(b"\\\\"),
            '\u{08}' => out.extend_from_slice(b"\\b"),
            '\u{0c}' => out.extend_from_slice(b"\\f"),
            '\n' => out.extend_from_slice(b"\\n"),
            '\r' => out.extend_from_slice(b"\\r"),
            '\t' => out.extend_from_slice(b"\\t"),
            c if (c as u32) < 0x20 => {
                const HEX: &[u8; 16] = b"0123456789abcdef";
                let v = c as u32;
                out.extend_from_slice(&[
                    b'\\',
                    b'u',
                    b'0',
                    b'0',
                    HEX[((v >> 4) & 15) as usize],
                    HEX[(v & 15) as usize],
                ]);
            }
            c => {
                let mut buf = [0u8; 4];
                out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
            }
        }
    }
    out.push(b'"');
    Ok(())
}

pub fn json_key_array_len(keys: &[String]) -> usize {
    let mut len = 2usize;
    for (i, s) in keys.iter().enumerate() {
        if i > 0 {
            len = len.saturating_add(1);
        }
        len = len.saturating_add(2);
        len = len.saturating_add(json_escaped_len(s));
    }
    len
}

fn push_json_number(out: &mut Vec<u8>, v: f64) -> R<()> {
    if !v.is_finite() {
        return out_extend(out, b"null");
    }
    if v == 0.0 {
        return out_push(out, b'0');
    }
    if v.fract() == 0.0 && v >= i64::MIN as f64 && v <= i64::MAX as f64 {
        std::fmt::write(&mut FmtOut(out), format_args!("{}", v as i64)).map_err(|_| E_ALLOC)
    } else {
        std::fmt::write(&mut FmtOut(out), format_args!("{}", v)).map_err(|_| E_ALLOC)
    }
}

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
    fn write_bytes_string(&mut self, bytes: &[u8]) -> R<()> {
        let s = std::str::from_utf8(bytes).map_err(|_| E_UTF8)?;
        push_json_string(&mut self.out, s)
    }

    fn write_value(&mut self, stack: &mut Vec<JFrame>) -> R<()> {
        let wd = *self.w.get(self.wi).ok_or(E_TAPE)?;
        self.wi += 1;
        let n = payload(wd);
        match wd & T_MASK {
            NULL => out_extend(&mut self.out, b"null")?,
            FALSE => out_extend(&mut self.out, b"false")?,
            TRUE => out_extend(&mut self.out, b"true")?,
            UNDEF => out_extend(&mut self.out, b"null")?,
            INT => {
                std::fmt::write(
                    &mut FmtOut(&mut self.out),
                    format_args!("{}", int_payload(wd) as i64),
                )
                .map_err(|_| E_ALLOC)?;
            }
            F64 => {
                let v = *self.f.get(self.fi).ok_or(E_TAPE)?;
                self.fi += 1;
                push_json_number(&mut self.out, v)?;
            }
            STR => {
                let end = str_end(self.s, self.si, n).ok_or(E_TAPE)?;
                let bytes = self.s.get(self.si..end).ok_or(E_TAPE)?;
                self.si = end;
                self.write_bytes_string(bytes)?;
            }
            ARR | SET => {
                if n > MAX_PAYLOAD {
                    return Err(E_TAPE);
                }
                reserve(&mut *stack, 1)?;
                out_push(&mut self.out, b'[')?;
                stack.push(JFrame::Arr {
                    left: n as u64,
                    first: true,
                });
            }
            OBJ => {
                if self.shapes.shapes.get(n).is_none() {
                    return Err(E_TAPE);
                }
                reserve(&mut *stack, 1)?;
                out_push(&mut self.out, b'{')?;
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
                out_push(&mut self.out, b'"')?;
                base64_encode_into(bytes, &mut self.out)?;
                out_push(&mut self.out, b'"')?;
            }
            DATE => {
                let ms = *self.f.get(self.fi).ok_or(E_TAPE)?;
                self.fi += 1;
                match date::iso_string(ms)? {
                    Some(s) => push_json_string(&mut self.out, &s)?,
                    None => out_extend(&mut self.out, b"null")?,
                }
            }
            BIGINT => {
                let end = self.bi.checked_add(n).ok_or(E_TAPE)?;
                let bytes = self.b.get(self.bi..end).ok_or(E_TAPE)?;
                self.bi = end;
                let dec = bigint::to_decimal_checked(bytes)?;
                out_extend(&mut self.out, dec.as_bytes())?;
            }
            TYPED => {
                let len = *self.w.get(self.wi).ok_or(E_TAPE)? as usize;
                self.wi += 1;
                let end = self.bi.checked_add(len).ok_or(E_TAPE)?;
                let bytes = self.b.get(self.bi..end).ok_or(E_TAPE)?;
                self.bi = end;
                if n == 1 {
                    out_push(&mut self.out, b'"')?;
                    base64_encode_into(bytes, &mut self.out)?;
                    out_push(&mut self.out, b'"')?;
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
                        out_push(&mut self.out, b']')?;
                        stack.pop();
                        if stack.is_empty() {
                            break;
                        }
                    } else {
                        if !*first {
                            out_push(&mut self.out, b',')?;
                        }
                        *first = false;
                        *left -= 1;
                        if self.w.get(self.wi).map(|&x| x & T_MASK) == Some(UNDEF) {
                            self.wi += 1;
                            out_extend(&mut self.out, b"null")?;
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
                        out_push(&mut self.out, b'}')?;
                        stack.pop();
                        if stack.is_empty() {
                            break;
                        }
                        continue;
                    }
                    if self.w.get(self.wi).map(|&x| x & T_MASK) == Some(UNDEF) {
                        self.wi += 1;
                        *idx += 1;
                        continue;
                    }
                    if !*first {
                        out_push(&mut self.out, b',')?;
                    }
                    *first = false;
                    let sh = self.shapes.shapes.get(*shape as usize).ok_or(E_TAPE)?;
                    let key = sh.keys.get(*idx).ok_or(E_TAPE)?;
                    *idx += 1;
                    push_json_string(&mut self.out, key)?;
                    out_push(&mut self.out, b':')?;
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
    match result {
        Ok(()) if !consumed => {
            codec.json = writer.out;
            Err(E_TAPE)
        }
        Ok(()) => {
            codec.json = writer.out;
            Ok(())
        }
        Err(e) => {
            codec.subtype = subtype;
            codec.json = Vec::new();
            Err(e)
        }
    }
}

/// Write a JSON array of key strings (used by `js_shape_keys`).
pub fn encode_json_key_array(keys: &[String], out: &mut Vec<u8>) -> R<()> {
    out.clear();
    out_push(out, b'[')?;
    for (i, k) in keys.iter().enumerate() {
        if i > 0 {
            out_push(out, b',')?;
        }
        push_json_string(out, k)?;
    }
    out_push(out, b']')
}

/// Parse a JSON array of key strings (used by `js_shape`). Lone surrogates
/// become U+FFFD; malformed JSON returns Ok(None).
pub fn parse_json_key_array(json: &[u8]) -> R<Option<Vec<String>>> {
    fn ws(b: &[u8], p: &mut usize) {
        while let Some(&c) = b.get(*p) {
            if c == b' ' || c == b'\t' || c == b'\n' || c == b'\r' {
                *p += 1;
            } else {
                break;
            }
        }
    }
    fn parse_str(b: &[u8], p: &mut usize, out: &mut String) -> R<()> {
        if b.get(*p) != Some(&b'"') {
            return Err(E_JSON);
        }
        *p += 1;
        out.clear();
        loop {
            let c = match b.get(*p) {
                Some(&c) => c,
                None => return Err(E_JSON),
            };
            match c {
                b'"' => {
                    *p += 1;
                    return Ok(());
                }
                b'\\' => {
                    *p += 1;
                    let e = match b.get(*p) {
                        Some(&e) => e,
                        None => return Err(E_JSON),
                    };
                    *p += 1;
                    match e {
                        b'"' => str_push(out, '"')?,
                        b'\\' => str_push(out, '\\')?,
                        b'/' => str_push(out, '/')?,
                        b'b' => str_push(out, '\u{08}')?,
                        b'f' => str_push(out, '\u{0c}')?,
                        b'n' => str_push(out, '\n')?,
                        b'r' => str_push(out, '\r')?,
                        b't' => str_push(out, '\t')?,
                        b'u' => {
                            let hex4 = |b: &[u8], p: &mut usize| -> Option<u16> {
                                let mut v: u16 = 0;
                                for _ in 0..4 {
                                    let c = *b.get(*p)?;
                                    *p += 1;
                                    let d = match c {
                                        b'0'..=b'9' => (c - b'0') as u16,
                                        b'a'..=b'f' => (c - b'a' + 10) as u16,
                                        b'A'..=b'F' => (c - b'A' + 10) as u16,
                                        _ => return None,
                                    };
                                    v = (v << 4) | d;
                                }
                                Some(v)
                            };
                            let u = match hex4(b, p) {
                                Some(v) => v,
                                None => return Err(E_JSON),
                            };
                            if (0xd800..=0xdbff).contains(&u) {
                                let save = *p;
                                if b.get(*p) == Some(&b'\\') && b.get(*p + 1) == Some(&b'u') {
                                    *p += 2;
                                    let low = match hex4(b, p) {
                                        Some(v) => v,
                                        None => return Err(E_JSON),
                                    };
                                    if (0xdc00..=0xdfff).contains(&low) {
                                        let cp = 0x10000
                                            + (((u as u32 - 0xd800) << 10) | (low as u32 - 0xdc00));
                                        str_push(out, char::from_u32(cp).unwrap_or('\u{FFFD}'))?;
                                    } else {
                                        *p = save;
                                        str_push(out, '\u{FFFD}')?;
                                    }
                                } else {
                                    str_push(out, '\u{FFFD}')?;
                                }
                            } else if (0xdc00..=0xdfff).contains(&u) {
                                str_push(out, '\u{FFFD}')?;
                            } else {
                                str_push(out, char::from_u32(u as u32).unwrap_or('\u{FFFD}'))?;
                            }
                        }
                        _ => return Err(E_JSON),
                    }
                }
                0..=0x1f => return Err(E_JSON),
                0x20..=0x7f => {
                    str_push(out, c as char)?;
                    *p += 1;
                }
                _ => {
                    let len = match c {
                        0xc2..=0xdf => 2,
                        0xe0..=0xef => 3,
                        0xf0..=0xf4 => 4,
                        _ => return Err(E_JSON),
                    };
                    let end = *p + len;
                    let bytes = match b.get(*p..end) {
                        Some(bytes) => bytes,
                        None => return Err(E_JSON),
                    };
                    let s = match std::str::from_utf8(bytes) {
                        Ok(s) => s,
                        Err(_) => return Err(E_JSON),
                    };
                    str_push_str(out, s)?;
                    *p = end;
                }
            }
        }
    }
    let mut p = 0usize;
    let mut scratch = String::new();
    let mut keys: Vec<String> = Vec::new();
    ws(json, &mut p);
    if json.get(p) != Some(&b'[') {
        return Ok(None);
    }
    p += 1;
    ws(json, &mut p);
    if json.get(p) == Some(&b']') {
        p += 1;
    } else {
        loop {
            ws(json, &mut p);
            match parse_str(json, &mut p, &mut scratch) {
                Ok(()) => {}
                Err(E_ALLOC) => return Err(E_ALLOC),
                Err(_) => return Ok(None),
            }
            reserve(&mut keys, 1)?;
            keys.push(crate::util::copy(scratch.as_str())?);
            ws(json, &mut p);
            match json.get(p) {
                Some(b',') => p += 1,
                Some(b']') => {
                    p += 1;
                    break;
                }
                _ => return Ok(None),
            }
        }
    }
    ws(json, &mut p);
    if p != json.len() {
        return Ok(None);
    }
    Ok(Some(keys))
}
