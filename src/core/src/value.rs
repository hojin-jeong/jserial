//! Public native Rust API: values, arbitrary-size BigInt, codec and errors.
//!
//! Values are converted to and from the core's tape and then encoded or
//! decoded by the same msgpack/LZ4 code used by the WASM hosts, so there is no
//! second codec implementation.

use crate::decode::DecodeMode;
use crate::encode::EncodeMode;
use crate::error::{self, R};
use crate::tape::{self, Codec as InnerCodec};
use crate::util;
use serde::de::DeserializeOwned;
use serde::Serialize;
use std::collections::HashSet;
use std::fmt;

/// Maximum container nesting accepted by the Rust value API. Both encoding and
/// decoding reject deeper values with `Error::NestedTooDeep`, so derived
/// recursive operations (drop, clone, compare, debug) stay within a default
/// 2 MiB thread stack even in unoptimized builds. 4,096 overflowed that stack
/// in a debug build, so the limit is 1,024.
const MAX_NESTING: usize = 1024;

/// Largest magnitude of an ECMAScript Date in milliseconds (±8.64e15).
const MAX_DATE_MS: f64 = 8_640_000_000_000_000.0;

/// An arbitrary-precision integer stored as minimal big-endian two's
/// complement bytes. No external bigint dependency is needed.
#[derive(Clone, PartialEq, Eq)]
pub struct BigInt {
    bytes: Vec<u8>,
}

impl BigInt {
    /// Canonicalize big-endian two's-complement bytes.
    pub fn from_bytes_be_signed(bytes: &[u8]) -> Self {
        BigInt {
            bytes: crate::bigint::canonicalize(bytes),
        }
    }

    /// Parse a decimal integer with an optional leading sign.
    pub fn from_decimal(text: &str) -> Option<Self> {
        let negative = text.starts_with('-');
        let bytes = crate::bigint::from_decimal(text)?;
        // The core helper returns unsigned magnitude bytes for positive input;
        // prepend 0x00 when the top bit would otherwise mean a negative value.
        if !negative && bytes.first().is_some_and(|b| b & 0x80 != 0) {
            let mut out = Vec::with_capacity(bytes.len() + 1);
            out.push(0);
            out.extend_from_slice(&bytes);
            Some(BigInt { bytes: out })
        } else {
            Some(BigInt {
                bytes: crate::bigint::canonicalize(&bytes),
            })
        }
    }

    /// Decimal text of the value.
    pub fn to_decimal(&self) -> String {
        crate::bigint::to_decimal(&self.bytes)
    }

    /// Convert from a signed 64-bit integer.
    pub fn from_i64(v: i64) -> Self {
        BigInt {
            bytes: crate::bigint::from_i64(v),
        }
    }

    /// Convert from an unsigned 64-bit integer.
    pub fn from_u64(v: u64) -> Self {
        BigInt {
            bytes: crate::bigint::from_u64(v),
        }
    }

    /// Convert from a signed 128-bit integer.
    pub fn from_i128(v: i128) -> Self {
        BigInt {
            bytes: crate::bigint::canonicalize(&v.to_be_bytes()),
        }
    }

    /// Convert from an unsigned 128-bit integer.
    pub fn from_u128(v: u128) -> Self {
        let bytes = v.to_be_bytes();
        if bytes[0] & 0x80 != 0 {
            let mut full = Vec::with_capacity(17);
            full.push(0);
            full.extend_from_slice(&bytes);
            BigInt {
                bytes: crate::bigint::canonicalize(&full),
            }
        } else {
            BigInt {
                bytes: crate::bigint::canonicalize(&bytes),
            }
        }
    }

    /// Convert to a signed 64-bit integer when the value fits.
    pub fn to_i64(&self) -> Option<i64> {
        crate::bigint::to_i64(&self.bytes)
    }

    /// Convert to an unsigned 64-bit integer when the value fits.
    pub fn to_u64(&self) -> Option<u64> {
        crate::bigint::to_u64(&self.bytes)
    }

    /// Convert to a signed 128-bit integer when the value fits.
    pub fn to_i128(&self) -> Option<i128> {
        if self.bytes.len() > 16 {
            return None;
        }
        let fill = if crate::bigint::is_negative(&self.bytes) {
            0xff
        } else {
            0x00
        };
        let mut buf = [fill; 16];
        let start = 16 - self.bytes.len();
        buf[start..].copy_from_slice(&self.bytes);
        Some(i128::from_be_bytes(buf))
    }

    /// Convert to an unsigned 128-bit integer when the value fits.
    pub fn to_u128(&self) -> Option<u128> {
        if crate::bigint::is_negative(&self.bytes) {
            return None;
        }
        match self.bytes.len() {
            0..=16 => {
                let mut buf = [0u8; 16];
                let start = 16 - self.bytes.len();
                buf[start..].copy_from_slice(&self.bytes);
                Some(u128::from_be_bytes(buf))
            }
            17 if self.bytes[0] == 0 => {
                let mut buf = [0u8; 16];
                buf.copy_from_slice(&self.bytes[1..]);
                Some(u128::from_be_bytes(buf))
            }
            _ => None,
        }
    }

    fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }
}

impl fmt::Debug for BigInt {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "BigInt({})", self.to_decimal())
    }
}

impl fmt::Display for BigInt {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_decimal())
    }
}

impl From<i64> for BigInt {
    fn from(v: i64) -> Self {
        BigInt::from_i64(v)
    }
}

impl From<u64> for BigInt {
    fn from(v: u64) -> Self {
        BigInt::from_u64(v)
    }
}

impl From<i128> for BigInt {
    fn from(v: i128) -> Self {
        BigInt::from_i128(v)
    }
}

impl From<u128> for BigInt {
    fn from(v: u128) -> Self {
        BigInt::from_u128(v)
    }
}

/// A jserial value understood by every runtime.
#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Undefined,
    Bool(bool),
    /// IEEE-754 double. Integers outside +-2^53 are not converted implicitly;
    /// use `BigInt` for arbitrary-precision integers.
    Number(f64),
    BigInt(BigInt),
    String(String),
    Bytes(Vec<u8>),
    /// Milliseconds since the Unix epoch; NaN represents an invalid Date.
    /// Encoding requires integral milliseconds within the JS Date range ±8.64e15
    /// or NaN.
    Date(f64),
    Array(Vec<Value>),
    Set(Vec<Value>),
    /// Keys and values in insertion order. Duplicate keys are rejected when
    /// encoding. Rust writes a `__proto__` key as-is; 0.2.8 JS readers transform
    /// it to `__proto_`.
    Object(Vec<(String, Value)>),
}

/// Readable errors returned by [`Codec`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// JSON conversion or serde failed.
    Json(String),
    /// The compressed frame header is invalid.
    Header,
    /// LZ4 compression or decompression failed.
    Lz4,
    /// The compressed payload ended before the value was complete.
    UnexpectedEof,
    /// A msgpack extension is malformed or unsupported.
    Extension,
    /// A record structure id is missing or undefined.
    Record,
    /// A map key has an unsupported type.
    Key,
    /// Extra bytes follow the encoded value.
    TrailingData,
    /// Text was not valid UTF-8.
    Utf8,
    /// The internal value tape is malformed or exceeds its limits.
    Tape,
    /// Shared dictionary structures must be loaded before decoding.
    NeedSharedStructures,
    /// Dictionary data or state is invalid.
    Dictionary,
    /// A JavaScript-only type has no native representation.
    UnsupportedJsType(String),
    /// Containers are nested deeper than the Rust value API allows.
    NestedTooDeep,
    /// An object contains the same key more than once.
    DuplicateKey(String),
    /// A Date is not an integral millisecond value in the JS Date range or NaN.
    InvalidDate,
    /// Allocation failed.
    OutOfMemory,
}

impl Error {
    fn from_code(code: u32) -> Self {
        match code {
            error::E_JSON => Error::Json("JSON conversion failed".to_string()),
            error::E_EOF => Error::UnexpectedEof,
            error::E_EXT => Error::Extension,
            error::E_REC => Error::Record,
            error::E_UTF8 => Error::Utf8,
            error::E_LZ4 => Error::Lz4,
            error::E_HEADER => Error::Header,
            error::E_TAPE => Error::Tape,
            error::E_KEY => Error::Key,
            error::E_NEED_SHARED => Error::NeedSharedStructures,
            error::E_UNSUPPORTED => Error::UnsupportedJsType("unsupported JS type".to_string()),
            error::E_ALLOC => Error::OutOfMemory,
            error::E_DICT => Error::Dictionary,
            error::E_TRAILING => Error::TrailingData,
            _ => Error::Tape,
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Json(msg) => write!(f, "JSON error: {msg}"),
            Error::Header => f.write_str("invalid frame header"),
            Error::Lz4 => f.write_str("LZ4 compression or decompression failed"),
            Error::UnexpectedEof => f.write_str("unexpected end of compressed data"),
            Error::Extension => f.write_str("invalid or unsupported msgpack extension"),
            Error::Record => f.write_str("unknown or undefined record structure"),
            Error::Key => f.write_str("invalid map key"),
            Error::TrailingData => f.write_str("trailing data after value"),
            Error::Utf8 => f.write_str("invalid UTF-8 string"),
            Error::Tape => f.write_str("malformed value tape"),
            Error::NeedSharedStructures => {
                f.write_str("shared dictionary structures are not loaded")
            }
            Error::Dictionary => f.write_str("invalid dictionary data"),
            Error::UnsupportedJsType(name) => write!(f, "unsupported JS type: {name}"),
            Error::NestedTooDeep => f.write_str("nested too deeply"),
            Error::DuplicateKey(key) => write!(f, "duplicate object key: {key}"),
            Error::InvalidDate => f.write_str("invalid date milliseconds"),
            Error::OutOfMemory => f.write_str("out of memory"),
        }
    }
}

impl std::error::Error for Error {}

/// Native codec using the shared Rust core.
pub struct Codec {
    inner: InnerCodec,
    /// Parallel to the shape cache: whether each shape's keys were checked.
    checked_shapes: Vec<bool>,
}

impl Default for Codec {
    fn default() -> Self {
        Self::new()
    }
}

impl Codec {
    pub fn new() -> Self {
        let mut inner = InnerCodec::default();
        // The native Rust API has no extension callbacks: reject custom
        // extension types by name as soon as they are decoded.
        inner.ext_kinds = [3; 256];
        Codec {
            inner,
            checked_shapes: Vec::new(),
        }
    }

    /// Encode a value into a jserial frame.
    pub fn encode(&mut self, value: &Value) -> Result<Vec<u8>, Error> {
        let res = value_to_tape(&mut self.inner, &mut self.checked_shapes, value)
            .and_then(|()| map_status(self.inner.encode_frame(EncodeMode::Normal)));
        if matches!(&res, Err(Error::DuplicateKey(_))) {
            self.inner.clear_shapes();
            self.checked_shapes.clear();
        }
        self.finish_shapes();
        res?;
        copy_out(&self.inner)
    }

    /// Decode a jserial frame into a value.
    pub fn decode(&mut self, frame: &[u8]) -> Result<Value, Error> {
        let res = self.inner.decode_frame(frame, DecodeMode::Normal);
        let res = res
            .map_err(|code| self.code_error(code))
            .and_then(|()| tape_to_value(&self.inner));
        if res.is_err() {
            // decode_frame_to_tape may drop an oversized shape cache on error.
            self.checked_shapes.clear();
        }
        self.finish_shapes();
        res
    }

    /// Encode a serde value through the JSON-text path.
    pub fn encode_from<T: Serialize>(&mut self, value: &T) -> Result<Vec<u8>, Error> {
        let json = serde_json::to_vec(value).map_err(|e| Error::Json(e.to_string()))?;
        let res = (|| {
            crate::json::json_in(&mut self.inner, &json).map_err(Error::from_code)?;
            self.validate_tape_shapes()?;
            map_status(self.inner.encode_frame(EncodeMode::Normal))?;
            copy_out(&self.inner)
        })();
        if res.is_err() {
            self.inner.out_len = 0;
        }
        self.inner.clear_shapes();
        self.checked_shapes.clear();
        res
    }

    /// Decode a frame and deserialize it into a serde type.
    pub fn decode_to<T: DeserializeOwned>(&mut self, frame: &[u8]) -> Result<T, Error> {
        let res = self.inner.decode_json_frame(frame);
        let res = res.map_err(|code| self.code_error(code));
        self.checked_shapes.clear();
        res?;
        serde_json::from_slice(&self.inner.json).map_err(|e| Error::Json(e.to_string()))
    }

    fn code_error(&self, code: u32) -> Error {
        if code == error::E_UNSUPPORTED {
            Error::UnsupportedJsType(js_subtype_name(self.inner.subtype))
        } else {
            Error::from_code(code)
        }
    }

    /// Check every shape referenced by the JSON tape once for duplicate keys.
    fn validate_tape_shapes(&mut self) -> Result<(), Error> {
        let shape_count = self.inner.shapes.shapes.len();
        if self.checked_shapes.len() < shape_count {
            self.checked_shapes.resize(shape_count, false);
        }
        for &wd in &self.inner.w {
            if wd & tape::T_MASK == tape::OBJ {
                let id = tape::payload(wd);
                let keys = &self.inner.shapes.shapes.get(id).ok_or(Error::Tape)?.keys;
                check_shape_once(&mut self.checked_shapes, shape_count, id, keys)?;
            }
        }
        Ok(())
    }

    fn finish_shapes(&mut self) {
        self.inner.shapes.mark_over();
        if self.inner.shapes.over {
            self.inner.clear_shapes();
            self.checked_shapes.clear();
        }
    }
}

fn map_status(res: R<bool>) -> Result<(), Error> {
    res.map(|_| ()).map_err(Error::from_code)
}

fn copy_out(codec: &InnerCodec) -> Result<Vec<u8>, Error> {
    let end = codec
        .out_start
        .checked_add(codec.out_len)
        .ok_or(Error::Tape)?;
    codec
        .out
        .get(codec.out_start..end)
        .map(|s| s.to_vec())
        .ok_or(Error::Tape)
}

fn tape_push_word(codec: &mut InnerCodec, w: u32) -> Result<(), Error> {
    tape::push_word(&mut codec.w, w).map_err(Error::from_code)
}

fn tape_push_f64(codec: &mut InnerCodec, v: f64) -> Result<(), Error> {
    tape::push_f64(&mut codec.f, v).map_err(Error::from_code)
}

fn tape_extend_s(codec: &mut InnerCodec, bytes: &[u8]) -> Result<(), Error> {
    tape::extend_bytes(&mut codec.s, bytes).map_err(Error::from_code)
}

fn tape_extend_b(codec: &mut InnerCodec, bytes: &[u8]) -> Result<(), Error> {
    tape::extend_bytes(&mut codec.b, bytes).map_err(Error::from_code)
}

fn value_to_tape(
    codec: &mut InnerCodec,
    checked_shapes: &mut Vec<bool>,
    value: &Value,
) -> Result<(), Error> {
    codec.clear_tape();
    let mut ascii = true;
    let mut stack: Vec<(&Value, usize)> = Vec::new();
    stack.try_reserve(1).map_err(|_| Error::OutOfMemory)?;
    stack.push((value, 1));
    while let Some((v, depth)) = stack.pop() {
        match v {
            Value::Null => tape_push_word(codec, tape::NULL)?,
            Value::Undefined => tape_push_word(codec, tape::UNDEF)?,
            Value::Bool(true) => tape_push_word(codec, tape::TRUE)?,
            Value::Bool(false) => tape_push_word(codec, tape::FALSE)?,
            Value::Number(n) => {
                let i = *n as i32;
                if i as f64 == *n && (-(1i32 << 27)..(1i32 << 27)).contains(&i) {
                    tape_push_word(codec, ((i as u32) << 4) | tape::INT)?;
                } else {
                    tape_push_word(codec, tape::F64)?;
                    tape_push_f64(codec, *n)?;
                }
            }
            Value::BigInt(bi) => {
                let bytes = bi.as_bytes();
                if bytes.is_empty() || bytes.len() > tape::MAX_PAYLOAD {
                    return Err(Error::Tape);
                }
                tape_extend_b(codec, bytes)?;
                tape_push_word(codec, tape::word(tape::BIGINT, bytes.len()))?;
            }
            Value::String(s) => {
                let bytes = s.as_bytes();
                let units = util::utf16_units(bytes);
                if units > tape::MAX_PAYLOAD || bytes.len() > tape::MAX_PAYLOAD * 4 {
                    return Err(Error::Tape);
                }
                if !bytes.is_ascii() {
                    ascii = false;
                }
                tape_extend_s(codec, bytes)?;
                tape_push_word(codec, tape::word(tape::STR, units))?;
            }
            Value::Bytes(bytes) => {
                if bytes.len() > tape::MAX_PAYLOAD {
                    return Err(Error::Tape);
                }
                tape_extend_b(codec, bytes)?;
                tape_push_word(codec, tape::word(tape::BIN, bytes.len()))?;
            }
            Value::Date(ms) => {
                if !ms.is_nan()
                    && (!ms.is_finite()
                        || ms.fract() != 0.0
                        || !(-MAX_DATE_MS..=MAX_DATE_MS).contains(ms))
                {
                    return Err(Error::InvalidDate);
                }
                tape_push_word(codec, tape::word(tape::DATE, 0))?;
                tape_push_f64(codec, *ms)?;
            }
            Value::Array(items) => {
                check_depth(depth)?;
                if items.len() > tape::MAX_PAYLOAD {
                    return Err(Error::Tape);
                }
                tape_push_word(codec, tape::word(tape::ARR, items.len()))?;
                push_children(&mut stack, items, depth)?;
            }
            Value::Set(items) => {
                check_depth(depth)?;
                if items.len() > tape::MAX_PAYLOAD {
                    return Err(Error::Tape);
                }
                tape_push_word(codec, tape::word(tape::SET, items.len()))?;
                push_children(&mut stack, items, depth)?;
            }
            Value::Object(entries) => {
                check_depth(depth)?;
                if entries.len() > tape::MAX_PAYLOAD {
                    return Err(Error::Tape);
                }
                let mut keys: Vec<String> = Vec::new();
                keys.try_reserve(entries.len())
                    .map_err(|_| Error::OutOfMemory)?;
                for (key, _) in entries {
                    let mut copy = String::new();
                    copy.try_reserve(key.len())
                        .map_err(|_| Error::OutOfMemory)?;
                    copy.push_str(key);
                    keys.push(copy);
                }
                let id = codec.intern_keys(keys).map_err(Error::from_code)?;
                if id as usize > tape::MAX_PAYLOAD {
                    return Err(Error::Tape);
                }
                let shape_count = codec.shapes.shapes.len();
                let shape_keys = codec
                    .shapes
                    .shapes
                    .get(id as usize)
                    .ok_or(Error::Tape)?
                    .keys
                    .as_slice();
                check_shape_once(checked_shapes, shape_count, id as usize, shape_keys)?;
                tape_push_word(codec, tape::word(tape::OBJ, id as usize))?;
                stack
                    .try_reserve(entries.len())
                    .map_err(|_| Error::OutOfMemory)?;
                let child_depth = depth.checked_add(1).ok_or(Error::NestedTooDeep)?;
                for (_, child) in entries.iter().rev() {
                    stack.push((child, child_depth));
                }
            }
        }
    }
    codec.ascii = ascii;
    Ok(())
}

fn check_shape_once(
    checked_shapes: &mut Vec<bool>,
    shape_count: usize,
    id: usize,
    keys: &[String],
) -> Result<(), Error> {
    if checked_shapes.len() < shape_count {
        checked_shapes.resize(shape_count, false);
    }
    if checked_shapes.get(id).copied().unwrap_or(false) {
        return Ok(());
    }
    let mut seen = HashSet::with_capacity(keys.len());
    for key in keys {
        if !seen.insert(key.as_str()) {
            return Err(Error::DuplicateKey(key.clone()));
        }
    }
    if checked_shapes.len() <= id {
        checked_shapes.resize(id + 1, false);
    }
    checked_shapes[id] = true;
    Ok(())
}

fn check_depth(depth: usize) -> Result<(), Error> {
    if depth > MAX_NESTING {
        Err(Error::NestedTooDeep)
    } else {
        Ok(())
    }
}

fn push_children<'a>(
    stack: &mut Vec<(&'a Value, usize)>,
    items: &'a [Value],
    depth: usize,
) -> Result<(), Error> {
    let child_depth = depth.checked_add(1).ok_or(Error::NestedTooDeep)?;
    stack
        .try_reserve(items.len())
        .map_err(|_| Error::OutOfMemory)?;
    for child in items.iter().rev() {
        stack.push((child, child_depth));
    }
    Ok(())
}

enum Frame {
    Array {
        remaining: usize,
        items: Vec<Value>,
    },
    Set {
        remaining: usize,
        items: Vec<Value>,
    },
    Object {
        shape: usize,
        remaining: usize,
        values: Vec<Value>,
    },
}

fn tape_to_value(codec: &InnerCodec) -> Result<Value, Error> {
    let w = &codec.w;
    let f = &codec.f;
    let s = &codec.s;
    let b = &codec.b;
    let shapes = &codec.shapes;
    let mut wi = 0usize;
    let mut fi = 0usize;
    let mut si = 0usize;
    let mut bi = 0usize;
    let mut stack: Vec<Frame> = Vec::new();
    let mut result: Option<Value> = None;

    loop {
        let wd = *w.get(wi).ok_or(Error::Tape)?;
        wi += 1;
        let n = tape::payload(wd);
        let tag = wd & tape::T_MASK;
        let mut current = match tag {
            tape::NULL => Value::Null,
            tape::FALSE => Value::Bool(false),
            tape::TRUE => Value::Bool(true),
            tape::UNDEF => Value::Undefined,
            tape::INT => Value::Number(tape::int_payload(wd) as f64),
            tape::F64 => {
                let v = *f.get(fi).ok_or(Error::Tape)?;
                fi += 1;
                Value::Number(v)
            }
            tape::STR => {
                let end = util::str_end(s, si, n).ok_or(Error::Tape)?;
                let bytes = s.get(si..end).ok_or(Error::Tape)?;
                si = end;
                let text = std::str::from_utf8(bytes).map_err(|_| Error::Utf8)?;
                Value::String(text.to_string())
            }
            tape::BIN => {
                let end = bi.checked_add(n).ok_or(Error::Tape)?;
                let bytes = b.get(bi..end).ok_or(Error::Tape)?;
                bi = end;
                Value::Bytes(bytes.to_vec())
            }
            tape::BIGINT => {
                if n == 0 {
                    return Err(Error::Tape);
                }
                let end = bi.checked_add(n).ok_or(Error::Tape)?;
                let bytes = b.get(bi..end).ok_or(Error::Tape)?;
                bi = end;
                Value::BigInt(BigInt::from_bytes_be_signed(bytes))
            }
            tape::DATE => {
                let ms = *f.get(fi).ok_or(Error::Tape)?;
                fi += 1;
                Value::Date(ms)
            }
            tape::TYPED => {
                let len = *w.get(wi).ok_or(Error::Tape)? as usize;
                wi += 1;
                let end = bi.checked_add(len).ok_or(Error::Tape)?;
                let bytes = b.get(bi..end).ok_or(Error::Tape)?;
                bi = end;
                if n == 1 {
                    Value::Bytes(bytes.to_vec())
                } else {
                    return Err(Error::UnsupportedJsType(typed_array_name(n)));
                }
            }
            tape::EXT => {
                return Err(Error::UnsupportedJsType(js_ext_name(n)));
            }
            tape::ARR => {
                if stack.len() >= MAX_NESTING {
                    return Err(Error::NestedTooDeep);
                }
                if n == 0 {
                    Value::Array(Vec::new())
                } else {
                    stack.push(Frame::Array {
                        remaining: n,
                        items: Vec::new(),
                    });
                    continue;
                }
            }
            tape::SET => {
                if stack.len() >= MAX_NESTING {
                    return Err(Error::NestedTooDeep);
                }
                if n == 0 {
                    Value::Set(Vec::new())
                } else {
                    stack.push(Frame::Set {
                        remaining: n,
                        items: Vec::new(),
                    });
                    continue;
                }
            }
            tape::OBJ => {
                if stack.len() >= MAX_NESTING {
                    return Err(Error::NestedTooDeep);
                }
                let shape = shapes.shapes.get(n).ok_or(Error::Tape)?;
                if shape.keys.is_empty() {
                    Value::Object(Vec::new())
                } else {
                    stack.push(Frame::Object {
                        shape: n,
                        remaining: shape.keys.len(),
                        values: Vec::new(),
                    });
                    continue;
                }
            }
            tape::MAP => return Err(Error::Tape),
            _ => return Err(Error::Tape),
        };

        loop {
            let complete = match stack.last_mut() {
                None => {
                    result = Some(current);
                    break;
                }
                Some(Frame::Array { remaining, items }) => {
                    items.try_reserve(1).map_err(|_| Error::OutOfMemory)?;
                    items.push(current);
                    *remaining -= 1;
                    *remaining == 0
                }
                Some(Frame::Set { remaining, items }) => {
                    items.try_reserve(1).map_err(|_| Error::OutOfMemory)?;
                    items.push(current);
                    *remaining -= 1;
                    *remaining == 0
                }
                Some(Frame::Object {
                    remaining, values, ..
                }) => {
                    values.try_reserve(1).map_err(|_| Error::OutOfMemory)?;
                    values.push(current);
                    *remaining -= 1;
                    *remaining == 0
                }
            };
            if !complete {
                break;
            }
            current = match stack.pop().ok_or(Error::Tape)? {
                Frame::Array { items, .. } => Value::Array(items),
                Frame::Set { items, .. } => Value::Set(items),
                Frame::Object { shape, values, .. } => {
                    let keys = &shapes.shapes.get(shape).ok_or(Error::Tape)?.keys;
                    let mut entries = Vec::new();
                    entries
                        .try_reserve(keys.len())
                        .map_err(|_| Error::OutOfMemory)?;
                    for (key, value) in keys.iter().zip(values) {
                        entries.push((key.clone(), value));
                    }
                    Value::Object(entries)
                }
            };
        }

        if result.is_some() {
            break;
        }
    }

    if wi != w.len() || fi != f.len() || si != s.len() || bi != b.len() {
        return Err(Error::Tape);
    }
    result.ok_or(Error::Tape)
}

fn typed_array_name(code: usize) -> String {
    let name = match code {
        0 => "Int8Array",
        1 => "Uint8Array",
        2 => "Uint8ClampedArray",
        3 => "Int16Array",
        4 => "Uint16Array",
        5 => "Int32Array",
        6 => "Uint32Array",
        7 => "Float32Array",
        8 => "Float64Array",
        9 => "BigInt64Array",
        10 => "BigUint64Array",
        16 => "ArrayBuffer",
        17 => "DataView",
        _ => return format!("typed array (code {code})"),
    };
    name.to_string()
}

fn js_ext_name(ty: usize) -> String {
    match ty {
        0x65 => "Error".to_string(),
        0x78 => "RegExp".to_string(),
        _ => format!("custom class (extension 0x{ty:02x})"),
    }
}

fn js_subtype_name(subtype: u32) -> String {
    if subtype & 0x100 != 0 {
        js_ext_name((subtype & 0xff) as usize)
    } else if subtype <= 0x17 {
        typed_array_name(subtype as usize)
    } else {
        format!("unsupported JS type (subtype 0x{subtype:x})")
    }
}
