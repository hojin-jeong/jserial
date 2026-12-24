//! msgpack -> tape decoding. Iterative (explicit stack), fallible allocations,
//! supports normal records, sequential slots, dictionary shared structures and
//! bundled strings (msgpackr `bundleStrings`, written by 0.1.x).

use crate::bigint;
use crate::date;
use crate::error::{
    E_ALLOC, E_EOF, E_EXT, E_KEY, E_NEED_SHARED, E_REC, E_TAPE, E_TRAILING, E_UNSUPPORTED, R,
};
use crate::shape::ShapeCache;
use crate::tape::*;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum DecodeMode {
    Normal,
    Sequential,
    Dict,
}

struct Bundle {
    nl_start: usize,
    nl_end: usize,
    nl_pos: usize,
    lat_start: usize,
    lat_end: usize,
    lat_pos: usize,
    end: usize,
}

enum Frame {
    Values(u64),
    Map {
        at: usize,
        pairs_left: u64,
        keys: Vec<String>,
        expecting_key: bool,
    },
}

enum Action {
    Pop,
    Value,
    Key,
    FinishMap(usize, Vec<String>),
}

pub(crate) fn resolve_slot(shapes: &mut ShapeCache, slot: &mut SlotKeys) -> R<u32> {
    if let Some(id) = slot.cached {
        if (id as usize) < shapes.shapes.len() {
            return Ok(id);
        }
        slot.cached = None;
    }
    let id = if let Some(&id) = shapes.by_enc.get(slot.enc.as_slice()) {
        id
    } else {
        shapes.intern_keys(&slot.keys)?
    };
    slot.cached = Some(id);
    Ok(id)
}

struct Decoder<'a> {
    b: &'a [u8],
    p: usize,
    w: &'a mut Vec<u32>,
    f: &'a mut Vec<f64>,
    s: &'a mut Vec<u8>,
    bl: &'a mut Vec<u8>,
    shapes: &'a mut ShapeCache,
    seq_dec: &'a mut SeqDec,
    dict: &'a mut DictState,
    dict_dec: &'a mut DictDecFrame,
    ext_kinds: &'a [u8; 256],
    subtype: &'a mut u32,
    bin_refs: bool,
    mode: DecodeMode,
    slots: [Option<u32>; 64],
    bundle: Option<Bundle>,
}

impl<'a> Decoder<'a> {
    #[inline]
    fn u8(&mut self) -> R<u8> {
        let v = *self.b.get(self.p).ok_or(E_EOF)?;
        self.p += 1;
        Ok(v)
    }

    fn be(&mut self, n: usize) -> R<u64> {
        if self.p + n > self.b.len() {
            return Err(E_EOF);
        }
        let mut v = 0u64;
        for i in 0..n {
            v = (v << 8) | self.b[self.p + i] as u64;
        }
        self.p += n;
        Ok(v)
    }

    fn take(&mut self, n: usize) -> R<&'a [u8]> {
        let end = self.p.checked_add(n).ok_or(E_EOF)?;
        let s = self.b.get(self.p..end).ok_or(E_EOF)?;
        self.p = end;
        Ok(s)
    }

    fn push_word(&mut self, w: u32) -> R<()> {
        if self.w.try_reserve(1).is_err() {
            return Err(E_ALLOC);
        }
        self.w.push(w);
        Ok(())
    }

    fn push_f64(&mut self, v: f64) -> R<()> {
        if self.f.try_reserve(1).is_err() {
            return Err(E_ALLOC);
        }
        self.f.push(v);
        Ok(())
    }

    fn append_s(&mut self, bytes: &[u8]) -> R<()> {
        if self.s.try_reserve(bytes.len()).is_err() {
            return Err(E_ALLOC);
        }
        self.s.extend_from_slice(bytes);
        Ok(())
    }

    fn append_b(&mut self, bytes: &[u8]) -> R<()> {
        if self.bl.try_reserve(bytes.len()).is_err() {
            return Err(E_ALLOC);
        }
        self.bl.extend_from_slice(bytes);
        Ok(())
    }

    fn push_frame(&self, stack: &mut Vec<Frame>, f: Frame) -> R<()> {
        let _ = self;
        if stack.try_reserve(1).is_err() {
            return Err(E_ALLOC);
        }
        stack.push(f);
        Ok(())
    }

    fn num(&mut self, v: f64) -> R<()> {
        let i = v as i32;
        if i as f64 == v && (-(1 << 27)..1 << 27).contains(&i) {
            self.push_word(((i as u32) << 4) | INT)
        } else {
            self.push_word(F64)?;
            self.push_f64(v)
        }
    }

    fn string_len_by_token(&mut self, t: u8) -> R<Option<usize>> {
        Ok(match t {
            0xa0..=0xbf => Some((t & 0x1f) as usize),
            0xd9 => Some(self.u8()? as usize),
            0xda => Some(self.be(2)? as usize),
            0xdb => Some(self.be(4)? as usize),
            _ => None,
        })
    }

    /// Append one string value from raw UTF-8 bytes (sanitizing invalid UTF-8).
    fn push_string_bytes(&mut self, raw: &[u8]) -> R<()> {
        let (cow, units) = crate::util::sanitize_utf8(raw);
        if units > MAX_PAYLOAD {
            return Err(E_TAPE);
        }
        self.append_s(&cow)?;
        self.push_word(word(STR, units))
    }

    /// Read the string at `pos` without moving `self.p`.
    fn str_at(&self, pos: usize) -> R<(usize, usize)> {
        let b = self.b;
        let t = *b.get(pos).ok_or(E_EOF)?;
        let (len, p) = match t {
            0xa0..=0xbf => ((t & 0x1f) as usize, pos + 1),
            0xd9 => (*b.get(pos + 1).ok_or(E_EOF)? as usize, pos + 2),
            0xda => {
                let x = *b.get(pos + 1).ok_or(E_EOF)? as usize;
                let y = *b.get(pos + 2).ok_or(E_EOF)? as usize;
                ((x << 8) | y, pos + 3)
            }
            0xdb => {
                let mut v = 0usize;
                for i in 0..4 {
                    v = (v << 8) | *b.get(pos + 1 + i).ok_or(E_EOF)? as usize;
                }
                (v, pos + 5)
            }
            _ => return Err(E_EXT),
        };
        let end = p.checked_add(len).ok_or(E_EOF)?;
        if end > b.len() {
            return Err(E_EOF);
        }
        Ok((p, end))
    }

    fn read_u32_at(&self, pos: usize) -> R<u32> {
        if pos + 4 > self.b.len() {
            return Err(E_EOF);
        }
        Ok(u32::from_be_bytes([
            self.b[pos],
            self.b[pos + 1],
            self.b[pos + 2],
            self.b[pos + 3],
        ]))
    }

    /// Start a bundle from a `62` extension payload whose u32 offset field is at
    /// `u32_start`. The bundle strings live at `u32_start + offset`; the two
    /// strings are the non-Latin and Latin bundles, and references consume
    /// UTF-16 units from them. Like msgpackr, the active bundle stays in effect
    /// for the rest of the current root value; after the root completes the
    /// parser jumps to the end of the bundle strings.
    fn start_bundle(&mut self, u32_start: usize, data_len: usize) -> R<()> {
        let offset = self.read_u32_at(u32_start)? as usize;
        let bundle_start = u32_start.checked_add(offset).ok_or(E_EXT)?;
        let resume = u32_start.checked_add(data_len).ok_or(E_EOF)?;
        if bundle_start < resume || bundle_start > self.b.len() {
            return Err(E_EXT);
        }
        let (nl_start, nl_end) = self.str_at(bundle_start)?;
        let (lat_start, lat_end) = self.str_at(nl_end)?;
        self.p = u32_start.checked_add(data_len).ok_or(E_EOF)?;
        if self.p > self.b.len() {
            return Err(E_EOF);
        }
        self.bundle = Some(Bundle {
            nl_start,
            nl_end,
            nl_pos: nl_start,
            lat_start,
            lat_end,
            lat_pos: lat_start,
            end: lat_end,
        });
        Ok(())
    }

    /// Read the msgpack integer following a `c1` bundle reference.
    fn read_ref_count(&mut self) -> R<i64> {
        let t = self.u8()?;
        let v: i64 = match t {
            0..=0x3f => t as i64,
            0xe0..=0xff => t as i8 as i64,
            0xcc => self.u8()? as i64,
            0xcd => self.be(2)? as i64,
            0xce => self.be(4)? as i64,
            0xcf => self.be(8)? as i64,
            0xd0 => self.u8()? as i8 as i64,
            0xd1 => self.be(2)? as i16 as i64,
            0xd2 => self.be(4)? as i32 as i64,
            0xd3 => self.be(8)? as i64,
            _ => return Err(E_EXT),
        };
        Ok(v)
    }

    /// Resolve a `c1` reference to a byte range in the input.
    fn read_bundle_ref(&mut self) -> R<(usize, usize, usize)> {
        let n = self.read_ref_count()?;
        let raw_units = n.unsigned_abs();
        if raw_units > MAX_PAYLOAD as u64 {
            return Err(E_TAPE);
        }
        let units = usize::try_from(raw_units).map_err(|_| E_TAPE)?;
        let bundle = self.bundle.as_mut().ok_or(E_EXT)?;
        if n == 0 {
            return Ok((bundle.nl_start, bundle.nl_start, 0));
        }
        let (start, end, pos) = if n > 0 {
            (bundle.lat_start, bundle.lat_end, bundle.lat_pos)
        } else {
            (bundle.nl_start, bundle.nl_end, bundle.nl_pos)
        };
        if pos < start || pos > end || end > self.b.len() {
            return Err(E_EXT);
        }
        let rel = crate::util::str_end(&self.b[start..end], pos - start, units).ok_or(E_EXT)?;
        let e = start + rel;
        if crate::util::sanitize_utf8(&self.b[pos..e]).1 != units {
            return Err(E_EXT);
        }
        if n > 0 {
            bundle.lat_pos = e;
        } else {
            bundle.nl_pos = e;
        }
        Ok((pos, e, units))
    }

    fn read_string_value(&mut self, t: u8) -> R<()> {
        if t == 0xc1 {
            let (s, e, units) = self.read_bundle_ref()?;
            let raw = self.b.get(s..e).ok_or(E_EXT)?.to_vec();
            let (cow, _) = crate::util::sanitize_utf8(&raw);
            self.append_s(&cow)?;
            return self.push_word(word(STR, units));
        }
        let len = self.string_len_by_token(t)?.ok_or(E_EXT)?;
        let raw = self.take(len)?;
        let (cow, units) = crate::util::sanitize_utf8(raw);
        if units > MAX_PAYLOAD {
            return Err(E_TAPE);
        }
        self.append_s(&cow)?;
        self.push_word(word(STR, units))
    }

    /// Parse a key (string or primitive) and convert it like msgpackr's asSafeString.
    fn parse_key_token(&mut self) -> R<String> {
        let mut t = self.u8()?;
        loop {
            match t {
                0xd6 => {
                    let ty = self.u8()?;
                    let start = self.p;
                    if ty == 0x62 {
                        let _ = self.take(4)?;
                        self.start_bundle(start, 4)?;
                        t = self.u8()?;
                        continue;
                    }
                    let data = self.take(4)?;
                    return self.ext_key(ty, data);
                }
                0xc7 | 0xc8 | 0xc9 => {
                    let len = match t {
                        0xc7 => self.u8()? as usize,
                        0xc8 => self.be(2)? as usize,
                        _ => self.be(4)? as usize,
                    };
                    let ty = self.u8()?;
                    let start = self.p;
                    if ty == 0x62 {
                        let _ = self.take(len)?;
                        self.start_bundle(start, len)?;
                        t = self.u8()?;
                        continue;
                    }
                    let data = self.take(len)?;
                    return self.ext_key(ty, data);
                }
                _ => break,
            }
        }
        if t == 0xc1 {
            let (s, e, _) = self.read_bundle_ref()?;
            let raw = &self.b[s..e];
            let (cow, _) = crate::util::sanitize_utf8(raw);
            return Ok(String::from_utf8_lossy(&cow).into_owned());
        }
        if let Some(len) = self.string_len_by_token(t)? {
            let raw = self.take(len)?;
            let (cow, _) = crate::util::sanitize_utf8(raw);
            return Ok(String::from_utf8_lossy(&cow).into_owned());
        }
        match t {
            0..=0x3f => Ok((t as i64).to_string()),
            0x40..=0x7f => {
                let idx = (t & 0x3f) as usize;
                let undefined = match self.mode {
                    DecodeMode::Normal => self.slots.get(idx).and_then(|s| *s).is_none(),
                    DecodeMode::Sequential => idx >= 32 || self.seq_dec.slots[idx].is_none(),
                    DecodeMode::Dict => {
                        if idx < 32 {
                            if self.dict_dec.shared_override.contains_key(&idx)
                                || self.dict.shared.get(idx).is_some()
                            {
                                false
                            } else if self.dict.loaded {
                                true
                            } else {
                                return Err(E_NEED_SHARED);
                            }
                        } else {
                            self.dict_dec.own[idx - 32].is_none()
                        }
                    }
                };
                if undefined {
                    Ok((t as i64).to_string())
                } else {
                    Err(E_KEY)
                }
            }
            0xe0..=0xff => Ok((t as i8 as i64).to_string()),
            0xc0 => Ok("null".to_string()),
            0xc2 => Ok("false".to_string()),
            0xc3 => Ok("true".to_string()),
            0xcc => Ok((self.u8()? as i64).to_string()),
            0xcd => Ok((self.be(2)? as i64).to_string()),
            0xce => Ok((self.be(4)? as i64).to_string()),
            0xd0 => Ok((self.u8()? as i8 as i64).to_string()),
            0xd1 => Ok((self.be(2)? as i16 as i64).to_string()),
            0xd2 => Ok((self.be(4)? as i32 as i64).to_string()),
            0xca => Ok(js_number_string(f32::from_bits(self.be(4)? as u32) as f64)),
            0xcb => Ok(js_number_string(f64::from_bits(self.be(8)?))),
            0xcf => {
                let v = self.be(8)?;
                Ok(bigint::to_decimal(&bigint::from_u64(v)))
            }
            0xd3 => {
                let v = self.be(8)? as i64;
                Ok(bigint::to_decimal(&bigint::from_i64(v)))
            }
            0xd4 => {
                let ty = self.u8()?;
                let data = self.take(1)?;
                self.ext_key(ty, data)
            }
            0xd5 => {
                let ty = self.u8()?;
                let data = self.take(2)?;
                self.ext_key(ty, data)
            }
            0xd6 => {
                let ty = self.u8()?;
                let data = self.take(4)?;
                self.ext_key(ty, data)
            }
            0xd7 => {
                let ty = self.u8()?;
                let data = self.take(8)?;
                self.ext_key(ty, data)
            }
            0xd8 => {
                let ty = self.u8()?;
                let data = self.take(16)?;
                self.ext_key(ty, data)
            }
            0xc7 | 0xc8 | 0xc9 => {
                let len = match t {
                    0xc7 => self.u8()? as usize,
                    0xc8 => self.be(2)? as usize,
                    _ => self.be(4)? as usize,
                };
                let ty = self.u8()?;
                let data = self.take(len)?;
                self.ext_key(ty, data)
            }
            _ => Err(E_KEY),
        }
    }

    fn ext_key(&self, ty: u8, data: &[u8]) -> R<String> {
        match ty {
            0x00 => Ok("undefined".to_string()),
            0x42 => Ok(bigint::to_decimal(bigint::canonical(data))),
            _ => Err(E_KEY),
        }
    }

    fn parse_keys_array(&mut self) -> R<Vec<String>> {
        let mut t = self.u8()?;
        loop {
            match t {
                0xd6 => {
                    let ty = self.u8()?;
                    if ty != 0x62 {
                        return Err(E_REC);
                    }
                    let start = self.p;
                    let _ = self.take(4)?;
                    self.start_bundle(start, 4)?;
                    t = self.u8()?;
                }
                0xc7 | 0xc8 | 0xc9 => {
                    let len = match t {
                        0xc7 => self.u8()? as usize,
                        0xc8 => self.be(2)? as usize,
                        _ => self.be(4)? as usize,
                    };
                    let ty = self.u8()?;
                    if ty != 0x62 {
                        return Err(E_REC);
                    }
                    let start = self.p;
                    let _ = self.take(len)?;
                    self.start_bundle(start, len)?;
                    t = self.u8()?;
                }
                _ => break,
            }
        }
        let n = match t {
            0x90..=0x9f => (t & 15) as usize,
            0xdc => self.be(2)? as usize,
            0xdd => self.be(4)? as usize,
            _ => return Err(E_REC),
        };
        if n > self.b.len().saturating_sub(self.p) {
            return Err(E_EOF);
        }
        let mut keys = Vec::new();
        if keys.try_reserve(n).is_err() {
            return Err(E_ALLOC);
        }
        for _ in 0..n {
            keys.push(self.parse_key_token()?);
        }
        Ok(keys)
    }

    fn emit_obj(&mut self, shape_id: u32, key_count: usize, stack: &mut Vec<Frame>) -> R<()> {
        if shape_id as usize > MAX_PAYLOAD || key_count > MAX_PAYLOAD {
            return Err(E_TAPE);
        }
        self.push_word(word(OBJ, shape_id as usize))?;
        self.push_frame(stack, Frame::Values(key_count as u64))
    }

    fn define_record(&mut self, id_byte: u8, stack: &mut Vec<Frame>) -> R<()> {
        let keys = self.parse_keys_array()?;
        let key_count = keys.len();
        let shape_id = self.shapes.intern_keys(&keys)?;
        match self.mode {
            DecodeMode::Normal => {
                let idx = (id_byte & 0x3f) as usize;
                self.slots[idx] = Some(shape_id);
            }
            DecodeMode::Sequential => {
                let idx = (id_byte & 0x3f) as usize;
                if idx >= 32 {
                    return Err(E_REC);
                }
                let enc = self.shapes.shapes[shape_id as usize].enc.clone();
                self.seq_dec.set_slot(
                    idx,
                    SlotKeys {
                        keys,
                        enc,
                        cached: Some(shape_id),
                    },
                );
            }
            DecodeMode::Dict => {
                let idx = (id_byte & 0x3f) as usize;
                if idx < 32 {
                    self.dict_dec.shared_override.insert(idx, shape_id);
                } else {
                    self.dict_dec.own[idx - 32] = Some(shape_id);
                }
            }
        }
        self.emit_obj(shape_id, key_count, stack)
    }

    fn reference_record(&mut self, token: u8, stack: &mut Vec<Frame>) -> R<()> {
        let idx = (token & 0x3f) as usize;
        let shape_id = match self.mode {
            DecodeMode::Normal => match self.slots.get(idx).and_then(|s| *s) {
                Some(id) => id,
                None => return self.push_word(word(INT, token as usize)),
            },
            DecodeMode::Sequential => {
                if idx >= 32 {
                    return self.push_word(word(INT, token as usize));
                }
                let slot = match self.seq_dec.slots[idx].as_mut() {
                    Some(slot) => slot,
                    None => return self.push_word(word(INT, token as usize)),
                };
                resolve_slot(self.shapes, slot)?
            }
            DecodeMode::Dict => {
                if idx < 32 {
                    if let Some(&id) = self.dict_dec.shared_override.get(&idx) {
                        id
                    } else if let Some(slot) = self.dict.shared.get_mut(idx) {
                        resolve_slot(self.shapes, slot)?
                    } else if self.dict.loaded {
                        return self.push_word(word(INT, token as usize));
                    } else {
                        return Err(E_NEED_SHARED);
                    }
                } else {
                    match self.dict_dec.own[idx - 32] {
                        Some(id) => id,
                        None => return self.push_word(word(INT, token as usize)),
                    }
                }
            }
        };
        let key_count = self
            .shapes
            .shapes
            .get(shape_id as usize)
            .ok_or(E_REC)?
            .keys
            .len();
        self.emit_obj(shape_id, key_count, stack)
    }

    fn ext_value(&mut self, ty: u8, stack: &mut Vec<Frame>) -> R<()> {
        self.push_word(word(EXT, ty as usize))?;
        self.push_frame(stack, Frame::Values(1))
    }

    fn handle_ext(
        &mut self,
        ty: u8,
        data: &'a [u8],
        fixext1: bool,
        stack: &mut Vec<Frame>,
    ) -> R<()> {
        match ty {
            0x00 => self.push_word(UNDEF),
            0x42 => {
                if data.is_empty() {
                    return Err(E_EXT);
                }
                let canon = bigint::canonical(data);
                if canon.len() > MAX_PAYLOAD {
                    return Err(E_TAPE);
                }
                self.append_b(canon)?;
                self.push_word(word(BIGINT, canon.len()))
            }
            0xff => {
                let ms = date::decode_date(data);
                self.push_word(word(DATE, 0))?;
                self.push_f64(ms)
            }
            0x74 => {
                if data.is_empty() {
                    return Err(E_EXT);
                }
                let code = data[0] as usize;
                let bytes = &data[1..];
                if bytes.len() > u32::MAX as usize {
                    return Err(E_TAPE);
                }
                self.append_b(bytes)?;
                self.push_word(word(TYPED, code))?;
                self.push_word(bytes.len() as u32)?;
                Ok(())
            }
            0x73 => {
                // Set: the following value must be an array.
                let t = self.u8()?;
                let n = match t {
                    0x90..=0x9f => (t & 15) as usize,
                    0xdc => self.be(2)? as usize,
                    0xdd => self.be(4)? as usize,
                    _ => return Err(E_EXT),
                };
                if n > MAX_PAYLOAD || n > self.b.len().saturating_sub(self.p) {
                    return Err(E_EOF);
                }
                self.push_word(word(SET, n))?;
                self.push_frame(stack, Frame::Values(n as u64))
            }
            0x65 | 0x78 => self.ext_value(ty, stack),
            _ => {
                // write/read extensions are a fixext1 marker followed by the
                // packed value; pack/unpack extensions carry raw bytes. Hosts
                // without callbacks set kind 3 to reject custom types by name.
                let kind = self.ext_kinds[ty as usize];
                if kind == 3 {
                    *self.subtype = 0x100 | ty as u32;
                    return Err(E_UNSUPPORTED);
                }
                if fixext1 && kind == 1 {
                    self.ext_value(ty, stack)
                } else {
                    if data.len() > u32::MAX as usize {
                        return Err(E_TAPE);
                    }
                    self.append_b(data)?;
                    self.push_word(word(TYPED, 0x100 | ty as usize))?;
                    self.push_word(data.len() as u32)
                }
            }
        }
    }

    fn parse_value(&mut self, stack: &mut Vec<Frame>) -> R<()> {
        loop {
            let t = self.u8()?;
            if let Some(len) = self.string_len_by_token(t)? {
                let raw = self.take(len)?;
                return self.push_string_bytes(raw);
            }
            match t {
                0xc1 => return self.read_string_value(t),
                0..=0x3f => return self.push_word(word(INT, t as usize)),
                0xe0..=0xff => return self.push_word(((t as i8 as i32 as u32) << 4) | INT),
                0x40..=0x7f => return self.reference_record(t, stack),
                0xc0 => return self.push_word(NULL),
                0xc2 => return self.push_word(FALSE),
                0xc3 => return self.push_word(TRUE),
                0x90..=0x9f | 0xdc | 0xdd => {
                    let n = match t {
                        0xdc => self.be(2)? as usize,
                        0xdd => self.be(4)? as usize,
                        _ => (t & 15) as usize,
                    };
                    if n > MAX_PAYLOAD || n > self.b.len().saturating_sub(self.p) {
                        return Err(E_EOF);
                    }
                    self.push_word(word(ARR, n))?;
                    return self.push_frame(stack, Frame::Values(n as u64));
                }
                0x80..=0x8f | 0xde | 0xdf => {
                    let n = match t {
                        0xde => self.be(2)? as usize,
                        0xdf => self.be(4)? as usize,
                        _ => (t & 15) as usize,
                    };
                    if n > self.b.len().saturating_sub(self.p) / 2 {
                        return Err(E_EOF);
                    }
                    if self.mode == DecodeMode::Sequential {
                        // Sequential msgpackr unpackers leave mapsAsObjects
                        // unset, so maps decode to Map with arbitrary keys.
                        if n > MAX_PAYLOAD {
                            return Err(E_TAPE);
                        }
                        self.push_word(word(MAP, n))?;
                        return self.push_frame(stack, Frame::Values(n as u64 * 2));
                    }
                    let at = self.w.len();
                    self.push_word(0)?;
                    return self.push_frame(
                        stack,
                        Frame::Map {
                            at,
                            pairs_left: n as u64,
                            keys: Vec::new(),
                            expecting_key: true,
                        },
                    );
                }
                0xc4 | 0xc5 | 0xc6 => {
                    let len = match t {
                        0xc4 => self.u8()? as usize,
                        0xc5 => self.be(2)? as usize,
                        _ => self.be(4)? as usize,
                    };
                    if len > MAX_PAYLOAD {
                        return Err(E_TAPE);
                    }
                    let raw = self.take(len)?;
                    if len >= BIN_REF_MIN && self.bin_refs {
                        self.push_word(word(TYPED, BIN_REF))?;
                        self.push_word(len as u32)?;
                        return self.push_word(raw.as_ptr() as usize as u32);
                    }
                    self.append_b(raw)?;
                    return self.push_word(word(BIN, len));
                }
                0xc7 | 0xc8 | 0xc9 => {
                    let len = match t {
                        0xc7 => self.u8()? as usize,
                        0xc8 => self.be(2)? as usize,
                        _ => self.be(4)? as usize,
                    };
                    let ty = self.u8()?;
                    let start = self.p;
                    if ty == 0x62 {
                        let _ = self.take(len)?;
                        self.start_bundle(start, len)?;
                        continue;
                    }
                    let data = self.take(len)?;
                    if ty == 0x72 {
                        return Err(E_EXT);
                    }
                    return self.handle_ext(ty, data, false, stack);
                }
                0xd4..=0xd8 => {
                    let len = match t {
                        0xd4 => 1,
                        0xd5 => 2,
                        0xd6 => 4,
                        0xd7 => 8,
                        _ => 16,
                    };
                    let ty = self.u8()?;
                    if t == 0xd4 && ty == 0x72 {
                        let id = self.u8()?;
                        return self.define_record(id, stack);
                    }
                    let start = self.p;
                    if t == 0xd6 && ty == 0x62 {
                        let _ = self.take(4)?;
                        self.start_bundle(start, 4)?;
                        continue;
                    }
                    let data = self.take(len)?;
                    return self.handle_ext(ty, data, t == 0xd4, stack);
                }
                0xca => {
                    let v = f32::from_bits(self.be(4)? as u32) as f64;
                    return self.num(v);
                }
                0xcb => {
                    let v = f64::from_bits(self.be(8)?);
                    return self.num(v);
                }
                0xcc => {
                    let v = self.u8()? as f64;
                    return self.num(v);
                }
                0xcd => {
                    let v = self.be(2)? as f64;
                    return self.num(v);
                }
                0xce => {
                    let v = self.be(4)? as f64;
                    return self.num(v);
                }
                0xcf => {
                    let v = self.be(8)?;
                    let be = v.to_be_bytes();
                    if be[0] & 0x80 != 0 {
                        let mut tmp = [0u8; 9];
                        tmp[1..].copy_from_slice(&be);
                        self.append_b(&tmp)?;
                        return self.push_word(word(BIGINT, 9));
                    }
                    self.append_b(&be)?;
                    return self.push_word(word(BIGINT, 8));
                }
                0xd0 => {
                    let v = self.u8()? as i8 as f64;
                    return self.num(v);
                }
                0xd1 => {
                    let v = self.be(2)? as i16 as f64;
                    return self.num(v);
                }
                0xd2 => {
                    let v = self.be(4)? as i32 as f64;
                    return self.num(v);
                }
                0xd3 => {
                    let v = self.be(8)?;
                    self.append_b(&v.to_be_bytes())?;
                    return self.push_word(word(BIGINT, 8));
                }
                0xd9..=0xdb => unreachable!(),
                _ => return Err(E_EXT),
            }
        }
    }
}

/// JS Number.prototype.toString for map keys: shortest round-trip decimal
/// digits (via serde_json/ryu) formatted with ECMAScript's fixed/exponent cutoffs.
fn js_number_string(v: f64) -> String {
    if v.is_nan() {
        return "NaN".to_string();
    }
    if v == f64::INFINITY {
        return "Infinity".to_string();
    }
    if v == f64::NEG_INFINITY {
        return "-Infinity".to_string();
    }
    if v == 0.0 {
        return "0".to_string();
    }
    let s = serde_json::to_string(&v).unwrap_or_else(|_| v.to_string());
    let (neg, body) = match s.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, s.as_str()),
    };
    let (mant, exp10) = match body.find(['e', 'E']) {
        Some(ep) => {
            let e = body[ep + 1..].parse::<i32>().unwrap_or(0);
            (&body[..ep], e)
        }
        None => (body, 0i32),
    };
    let point = mant.find('.').unwrap_or(mant.len()) as i32;
    let mut digits: String = mant.chars().filter(|c| *c != '.').collect();
    let lead = digits.bytes().take_while(|b| *b == b'0').count();
    if lead == digits.len() {
        return "0".to_string();
    }
    digits.drain(..lead);
    while digits.ends_with('0') {
        digits.pop();
    }
    let k = digits.len() as i32;
    let n = point - lead as i32 + exp10;
    let sign = if neg { "-" } else { "" };
    if n >= k && n <= 21 {
        let mut out = String::with_capacity(sign.len() + n as usize);
        out.push_str(sign);
        out.push_str(&digits);
        for _ in 0..(n - k) {
            out.push('0');
        }
        out
    } else if n > 0 && n <= 21 {
        let cut = n as usize;
        format!("{}{}.{}", sign, &digits[..cut], &digits[cut..])
    } else if n > -6 && n <= 0 {
        let mut out = String::with_capacity(sign.len() + 2 + (-n) as usize + digits.len());
        out.push_str(sign);
        out.push_str("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        out.push_str(&digits);
        out
    } else {
        let exp = n - 1;
        let mant = if k == 1 {
            digits
        } else {
            format!("{}.{}", &digits[..1], &digits[1..])
        };
        if exp >= 0 {
            format!("{}{}e+{}", sign, mant, exp)
        } else {
            format!("{}{}e{}", sign, mant, exp)
        }
    }
}

/// Decode one root value from `start` with the general stack decoder,
/// expecting `left` pending value nodes from the enclosing preorder stream.
/// Returns the byte position after the value (and its bundled strings).
fn decode_root_slow(
    codec: &mut Codec,
    mp: &[u8],
    start: usize,
    left: u64,
    mode: DecodeMode,
    slots: [Option<u32>; 64],
) -> R<usize> {
    let Codec {
        w,
        f,
        s,
        b,
        shapes,
        seq_dec,
        dict,
        dict_dec,
        ext_kinds,
        subtype,
        bin_refs,
        ..
    } = codec;
    let mut dec = Decoder {
        b: mp,
        p: start,
        w,
        f,
        s,
        bl: b,
        shapes,
        seq_dec,
        dict,
        dict_dec,
        ext_kinds,
        subtype,
        bin_refs: *bin_refs,
        mode,
        slots,
        bundle: None,
    };
    let mut stack: Vec<Frame> = Vec::new();
    if stack.try_reserve(16).is_err() {
        return Err(E_ALLOC);
    }
    stack.push(Frame::Values(left));
    loop {
        let action = {
            let top = match stack.last_mut() {
                Some(f) => f,
                None => break,
            };
            match top {
                Frame::Values(v) => {
                    if *v == 0 {
                        Action::Pop
                    } else {
                        *v -= 1;
                        Action::Value
                    }
                }
                Frame::Map {
                    at,
                    pairs_left,
                    keys,
                    expecting_key,
                } => {
                    if *pairs_left == 0 && *expecting_key {
                        Action::FinishMap(*at, std::mem::take(keys))
                    } else if *expecting_key {
                        Action::Key
                    } else {
                        *expecting_key = true;
                        *pairs_left -= 1;
                        Action::Value
                    }
                }
            }
        };
        match action {
            Action::Pop => {
                stack.pop();
            }
            Action::Value => dec.parse_value(&mut stack)?,
            Action::Key => {
                let key = dec.parse_key_token()?;
                match stack.last_mut() {
                    Some(Frame::Map {
                        keys,
                        expecting_key,
                        ..
                    }) => {
                        if keys.try_reserve(1).is_err() {
                            return Err(E_ALLOC);
                        }
                        keys.push(key);
                        *expecting_key = false;
                    }
                    _ => return Err(E_REC),
                }
            }
            Action::FinishMap(at, keys) => {
                stack.pop();
                let shape_id = dec.shapes.intern_keys(&keys)?;
                if shape_id as usize > MAX_PAYLOAD {
                    return Err(E_TAPE);
                }
                let wv = word(OBJ, shape_id as usize);
                match dec.w.get_mut(at) {
                    Some(slot) => *slot = wv,
                    None => return Err(E_TAPE),
                }
            }
        }
    }
    if let Some(bundle) = dec.bundle.take() {
        if dec.p > bundle.end {
            return Err(E_EXT);
        }
        dec.p = bundle.end;
    }
    Ok(dec.p)
}

fn decode_root(codec: &mut Codec, mp: &[u8], start: usize, mode: DecodeMode) -> R<usize> {
    match crate::fast::decode_root(codec, mp, start, mode)? {
        crate::fast::FastOutcome::Done(p) => Ok(p),
        crate::fast::FastOutcome::Fallback { p, left, slots } => {
            decode_root_slow(codec, mp, p, left, mode, slots)
        }
    }
}

/// Decode one or more msgpack values from `mp` into codec tape lanes.
/// `multi == false` requires the input to be fully consumed by one root value.
pub fn decode_mp_into_tape(codec: &mut Codec, mp: &[u8], mode: DecodeMode, multi: bool) -> R<u32> {
    let mut p = 0usize;
    let mut count = 0u32;
    loop {
        if p == mp.len() && count > 0 {
            break;
        }
        if p == mp.len() && !multi {
            break;
        }
        if p >= mp.len() && multi {
            break;
        }
        let start_p = p;
        p = decode_root(codec, mp, p, mode)?;
        count += 1;
        if !multi {
            if p != mp.len() {
                return Err(E_TRAILING);
            }
            break;
        }
        if p == start_p {
            return Err(E_EXT);
        }
    }
    Ok(count)
}

pub fn decode_frame_to_tape(codec: &mut Codec, frame: &[u8], mode: DecodeMode) -> R<()> {
    let mut mp = std::mem::take(&mut codec.mp);
    let result = decode_frame_inner(codec, frame, mode, &mut mp);
    codec.mp = mp;
    result
}

/// Decode exactly one msgpack value starting at `start` into cleared tape lanes.
/// Returns the byte position after the value (and its bundled strings).
/// Sequential slots are restored if decoding fails mid-value.
pub fn decode_one_from_mp(
    codec: &mut Codec,
    mp: &[u8],
    start: usize,
    mode: DecodeMode,
) -> R<usize> {
    codec.clear_tape();
    let result = (|| -> R<usize> {
        let p = decode_root(codec, mp, start, mode)?;
        if p <= start {
            return Err(E_EXT);
        }
        Ok(p)
    })();
    if result.is_err() {
        if mode == DecodeMode::Sequential {
            codec.seq_dec.rollback_undo();
        }
    } else if mode == DecodeMode::Sequential {
        codec.seq_dec.commit_undo();
    }
    result
}

/// Decode every remaining sequential value in a decompressed block into a
/// single tape wrapped in a top-level ARR. Stops at a corrupt tail while
/// keeping earlier complete values; truncates the failed value and restores
/// sequential slots. Returns `(end_pos, value_count, tail_error)` with a
/// non-zero tail error only when at least one value was decoded.
pub fn decode_block_values(codec: &mut Codec, mp: &[u8], start: usize) -> R<(usize, u32, u32)> {
    codec.clear_tape();
    if codec.shapes.over {
        codec.clear_shapes();
    }
    codec.seq_dec.commit_undo();
    if let Some((p, count)) = crate::fast::decode_block_fast(codec, mp, start)? {
        return Ok((p, count, 0));
    }
    codec.clear_tape();
    let mut p = start;
    let mut count = 0u32;
    let mut tail_error = 0u32;
    while p < mp.len() {
        let wlen = codec.w.len();
        let flen = codec.f.len();
        let slen = codec.s.len();
        let blen = codec.b.len();
        let value_start = p;
        match decode_root(codec, mp, p, DecodeMode::Sequential) {
            Ok(np) => {
                if np <= value_start {
                    codec.seq_dec.rollback_undo();
                    codec.w.truncate(wlen);
                    codec.f.truncate(flen);
                    codec.s.truncate(slen);
                    codec.b.truncate(blen);
                    tail_error = E_EXT;
                    break;
                }
                codec.seq_dec.commit_undo();
                p = np;
                count += 1;
                if count > 0x3fff_ffff {
                    codec.seq_dec.rollback_undo();
                    codec.w.truncate(wlen);
                    codec.f.truncate(flen);
                    codec.s.truncate(slen);
                    codec.b.truncate(blen);
                    return Err(E_TAPE);
                }
            }
            Err(e) => {
                codec.seq_dec.rollback_undo();
                codec.w.truncate(wlen);
                codec.f.truncate(flen);
                codec.s.truncate(slen);
                codec.b.truncate(blen);
                tail_error = e;
                break;
            }
        }
    }
    if count == 0 {
        codec.clear_tape();
        return Err(if tail_error != 0 { tail_error } else { E_EXT });
    }
    if codec.w.try_reserve(1).is_err() {
        codec.clear_tape();
        return Err(E_ALLOC);
    }
    codec.w.insert(0, word(ARR, count as usize));
    Ok((p, count, tail_error))
}

fn decode_frame_inner(
    codec: &mut Codec,
    frame: &[u8],
    mode: DecodeMode,
    mp: &mut Vec<u8>,
) -> R<()> {
    codec.clear_tape();
    if codec.shapes.over {
        codec.clear_shapes();
    }
    if mode == DecodeMode::Dict {
        for slot in codec.dict_dec.own.iter_mut() {
            *slot = None;
        }
        codec.dict_dec.shared_override.clear();
    }
    let (header_size, s0, s1) = crate::lz4::parse_frame_header(frame).map_err(|e| {
        if e == crate::error::E_HEADER {
            crate::error::E_HEADER
        } else {
            crate::error::E_LZ4
        }
    })?;
    // Keep the initialized high-water length: LZ4 overwrites every byte of
    // `mp[..s0]`, so only bytes beyond the previous length need zeroing.
    if mp.len() < s0 {
        if mp.try_reserve(s0 - mp.len()).is_err() {
            return Err(E_ALLOC);
        }
        mp.resize(s0, 0);
    }
    let compressed = &frame[header_size..header_size + s1];
    let written = crate::lz4::decompress_into_checked(compressed, &mut mp[..s0])?;
    if written != s0 {
        return Err(crate::error::E_LZ4);
    }
    let n = decode_mp_into_tape(codec, &mp[..s0], mode, false)?;
    debug_assert_eq!(n, 1);
    Ok(())
}
