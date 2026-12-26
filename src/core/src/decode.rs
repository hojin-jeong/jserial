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
use crate::util::{copy, copy_strings, reserve};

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

#[inline]
/// Decode-side sequential slots created from inline definitions keep only the
/// encoded key array until something needs the key strings. Empty-key shapes
/// have an empty key vector and an encoded empty array, so the header count
/// distinguishes a lazy slot from an empty one.
pub(crate) fn slot_count(slot: &SlotKeys) -> usize {
    if !slot.keys.is_empty() {
        return slot.keys.len();
    }
    match slot.enc.first() {
        Some(&t) if (0x90..=0x9f).contains(&t) => (t & 15) as usize,
        Some(&0xdc) if slot.enc.len() >= 3 => {
            u16::from_be_bytes([slot.enc[1], slot.enc[2]]) as usize
        }
        Some(&0xdd) if slot.enc.len() >= 5 => {
            u32::from_be_bytes([slot.enc[1], slot.enc[2], slot.enc[3], slot.enc[4]]) as usize
        }
        _ => 0,
    }
}

pub(crate) fn slot_materialize(slot: &mut SlotKeys) -> R<()> {
    if !slot.keys.is_empty() {
        return Ok(());
    }
    let n = slot_count(slot);
    if n == 0 {
        return Ok(());
    }
    let (sn, _, keys_start, _) =
        crate::fast::scan_keys(&slot.enc, slot.enc.len(), 0).ok_or(E_REC)?;
    if sn != n {
        return Err(E_REC);
    }
    let keys = crate::fast::parse_key_strings(&slot.enc, keys_start, sn)?.ok_or(E_REC)?;
    slot.keys = keys;
    Ok(())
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
        slot_materialize(slot)?;
        shapes.intern_keys_cloned(&slot.keys)?
    };
    slot.cached = Some(id);
    Ok(id)
}

/// Define a sequential record slot only when its shape changes. Repeated
/// definitions of the same shape reuse the existing slot and undo entry.
pub(crate) fn define_seq_slot(
    shapes: &ShapeCache,
    seq_dec: &mut SeqDec,
    idx: usize,
    shape_id: u32,
) -> R<()> {
    if idx >= 64 {
        return Err(E_REC);
    }
    let sh = shapes.shapes.get(shape_id as usize).ok_or(E_REC)?;
    if let Some(slot) = seq_dec.slots.get(idx).and_then(|s| s.as_ref()) {
        if slot.cached == Some(shape_id) || slot.enc == sh.enc {
            if let Some(slot) = seq_dec.slots[idx].as_mut() {
                slot.cached = Some(shape_id);
            }
            return Ok(());
        }
    }
    let keys = copy_strings(&sh.keys)?;
    let enc = copy(sh.enc.as_slice())?;
    let enc_hash = crate::encode::enc_hash(&enc);
    seq_dec.set_slot(
        idx,
        SlotKeys {
            keys,
            enc,
            cached: Some(shape_id),
            enc_hash,
        },
    )?;
    Ok(())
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

/// Longest string V8 accepts (2^29 - 24 units).
const MAX_HOST_STRING: usize = 0x1fff_ffe8;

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
        reserve(&mut self.w, 1)?;
        self.w.push(w);
        Ok(())
    }

    fn push_f64(&mut self, v: f64) -> R<()> {
        reserve(&mut self.f, 1)?;
        self.f.push(v);
        Ok(())
    }

    fn append_s(&mut self, bytes: &[u8]) -> R<()> {
        reserve(&mut self.s, bytes.len())?;
        self.s.extend_from_slice(bytes);
        Ok(())
    }

    fn append_b(&mut self, bytes: &[u8]) -> R<()> {
        reserve(&mut self.bl, bytes.len())?;
        self.bl.extend_from_slice(bytes);
        Ok(())
    }

    fn push_frame(&self, stack: &mut Vec<Frame>, f: Frame) -> R<()> {
        let _ = self;
        reserve(stack, 1)?;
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
        // The host joins the short strings into one, which must stay below its
        // length limit; a frame that could exceed it refers to every string.
        let min = if self.b.len() > MAX_HOST_STRING {
            1
        } else {
            256
        };
        if raw.len() >= min && self.bin_refs {
            self.push_word(word(TYPED, LONG_STR))?;
            self.push_word(raw.len() as u32)?;
            return self.push_word(raw.as_ptr() as usize as u32);
        }
        let (cow, units) = crate::util::sanitize_utf8(raw)?;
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
        let (_, body_units) = crate::util::sanitize_utf8(&self.b[pos..e])?;
        if body_units != units {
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
            let raw = self.b.get(s..e).ok_or(E_EXT)?;
            let (cow, _) = crate::util::sanitize_utf8(raw)?;
            reserve(&mut self.s, cow.len())?;
            self.s.extend_from_slice(&cow);
            return self.push_word(word(STR, units));
        }
        let len = self.string_len_by_token(t)?.ok_or(E_EXT)?;
        let raw = self.take(len)?;
        let (cow, units) = crate::util::sanitize_utf8(raw)?;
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
            let (cow, _) = crate::util::sanitize_utf8(raw)?;
            return crate::util::cow_to_string(cow);
        }
        if let Some(len) = self.string_len_by_token(t)? {
            let raw = self.take(len)?;
            let (cow, _) = crate::util::sanitize_utf8(raw)?;
            return crate::util::cow_to_string(cow);
        }
        match t {
            0..=0x3f => i64_key(t as i64),
            0x40..=0x7f => {
                let idx = (t & 0x3f) as usize;
                let undefined = match self.mode {
                    DecodeMode::Normal => self.slots.get(idx).and_then(|s| *s).is_none(),
                    DecodeMode::Sequential => idx >= 64 || self.seq_dec.slots[idx].is_none(),
                    DecodeMode::Dict => {
                        if idx < 32 {
                            if (!self.dict_dec.shared_override.is_empty()
                                && self.dict_dec.shared_override.contains_key(&idx))
                                || self.dict.shared.get(idx).is_some()
                            {
                                false
                            } else if self.dict.reloaded {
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
                    i64_key(t as i64)
                } else {
                    Err(E_KEY)
                }
            }
            0xe0..=0xff => i64_key(t as i8 as i64),
            0xc0 => crate::util::copy("null"),
            0xc2 => crate::util::copy("false"),
            0xc3 => crate::util::copy("true"),
            0xcc => i64_key(self.u8()? as i64),
            0xcd => i64_key(self.be(2)? as i64),
            0xce => i64_key(self.be(4)? as i64),
            0xd0 => i64_key(self.u8()? as i8 as i64),
            0xd1 => i64_key(self.be(2)? as i16 as i64),
            0xd2 => i64_key(self.be(4)? as i32 as i64),
            0xca => js_number_string(f32::from_bits(self.be(4)? as u32) as f64),
            0xcb => js_number_string(f64::from_bits(self.be(8)?)),
            0xcf => {
                let v = self.be(8)?;
                bigint::u64_to_decimal_checked(v)
            }
            0xd3 => {
                let v = self.be(8)? as i64;
                bigint::i64_to_decimal_checked(v)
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
            0x00 => crate::util::copy("undefined"),
            0x42 => bigint::to_decimal_checked(bigint::canonical(data)),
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
        reserve(&mut keys, n)?;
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

    /// Emit a sequential wide record definition for keys already held by a
    /// record slot. Used when the general decoder continues after a fast
    /// decode fallback and encounters a reference to that slot.
    fn emit_wide_slot(
        &mut self,
        slot: usize,
        gen: u32,
        keys: &[String],
        stack: &mut Vec<Frame>,
    ) -> R<()> {
        let n = keys.len();
        if n > MAX_PAYLOAD {
            return Err(E_TAPE);
        }
        self.push_word(word(TYPED, WIDE_REC_SLOT))?;
        self.push_word(n as u32)?;
        self.push_word(wide_slot_word(slot, gen))?;
        for key in keys {
            let bytes = key.as_bytes();
            let units = if key.is_ascii() {
                bytes.len()
            } else {
                crate::util::utf16_units(bytes)
            };
            if units > MAX_PAYLOAD {
                return Err(E_TAPE);
            }
            self.append_s(bytes)?;
            self.push_word(word(STR, units))?;
        }
        self.push_frame(stack, Frame::Values(n as u64))
    }

    fn define_record(&mut self, id_byte: u8, stack: &mut Vec<Frame>) -> R<()> {
        let keys = self.parse_keys_array()?;
        let key_count = keys.len();
        let shape_id = self.shapes.intern_keys(keys)?;
        match self.mode {
            DecodeMode::Normal => {
                let idx = (id_byte & 0x3f) as usize;
                self.slots[idx] = Some(shape_id);
            }
            DecodeMode::Sequential => {
                let idx = (id_byte & 0x3f) as usize;
                define_seq_slot(self.shapes, self.seq_dec, idx, shape_id)?;
            }
            DecodeMode::Dict => {
                let idx = (id_byte & 0x3f) as usize;
                if idx < 32 {
                    self.dict_dec.set_shared_override(idx, shape_id)?;
                } else {
                    self.dict_dec.own[idx - 32] = Some(shape_id);
                    self.dict_dec.own_mask |= 1u32 << (idx - 32);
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
                if idx >= 64 {
                    return self.push_word(word(INT, token as usize));
                }
                let gen = self.seq_dec.gens[idx];
                let wide_keys = {
                    let slot = match self.seq_dec.slots[idx].as_mut() {
                        Some(slot) => slot,
                        None => return self.push_word(word(INT, token as usize)),
                    };
                    if slot.cached.map_or(false, |id| id >= WIDE_SHAPE) {
                        slot_materialize(slot)?;
                        Some(copy_strings(&slot.keys)?)
                    } else {
                        None
                    }
                };
                if let Some(keys) = wide_keys {
                    return self.emit_wide_slot(idx, gen, &keys, stack);
                }
                let slot = self.seq_dec.slots[idx].as_mut().unwrap();
                resolve_slot(self.shapes, slot)?
            }
            DecodeMode::Dict => {
                if idx < 32 {
                    if let Some(id) = if self.dict_dec.shared_override.is_empty() {
                        None
                    } else {
                        self.dict_dec.shared_override.get(&idx).copied()
                    } {
                        id
                    } else if let Some(slot) = self.dict.shared.get_mut(idx) {
                        resolve_slot(self.shapes, slot)?
                    } else if self.dict.reloaded {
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
                    let raw = self.take(len)?;
                    if len >= BIN_REF_MIN && self.bin_refs {
                        self.push_word(word(TYPED, BIN_REF))?;
                        self.push_word(len as u32)?;
                        return self.push_word(raw.as_ptr() as usize as u32);
                    }
                    if len > MAX_PAYLOAD {
                        return Err(E_TAPE);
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

fn i64_key(v: i64) -> R<String> {
    use std::fmt::Write as _;
    let mut out = String::new();
    crate::util::reserve(&mut out, 20)?;
    write!(out, "{}", v).map_err(|_| E_ALLOC)?;
    Ok(out)
}

/// JS Number.prototype.toString for map keys: shortest round-trip decimal
/// digits (via serde_json/ryu) formatted with ECMAScript's fixed/exponent cutoffs.
fn js_number_string(v: f64) -> R<String> {
    if v.is_nan() {
        return crate::util::copy("NaN");
    }
    if v == f64::INFINITY {
        return crate::util::copy("Infinity");
    }
    if v == f64::NEG_INFINITY {
        return crate::util::copy("-Infinity");
    }
    if v == 0.0 {
        return crate::util::copy("0");
    }
    let mut tmp = [0u8; 32];
    let left = {
        let mut cur = &mut tmp[..];
        serde_json::to_writer(&mut cur, &v).map_err(|_| E_ALLOC)?;
        cur.len()
    };
    let raw = &tmp[..32 - left];
    let neg = raw.first() == Some(&b'-');
    let body = if neg { &raw[1..] } else { &raw[..] };
    let (mant, exp10) = match body.iter().position(|&c| c == b'e' || c == b'E') {
        Some(ep) => {
            let e_text = std::str::from_utf8(&body[ep + 1..]).map_err(|_| E_ALLOC)?;
            let e = e_text.parse::<i32>().map_err(|_| E_ALLOC)?;
            (&body[..ep], e)
        }
        None => (body, 0i32),
    };
    let point = mant.iter().position(|&c| c == b'.').unwrap_or(mant.len()) as i32;
    let mut digits: Vec<u8> = Vec::new();
    reserve(&mut digits, mant.len())?;
    for &c in mant {
        if c != b'.' {
            digits.push(c);
        }
    }
    let lead = digits.iter().take_while(|&&c| c == b'0').count();
    if lead == digits.len() {
        return crate::util::copy("0");
    }
    if lead > 0 {
        let len = digits.len() - lead;
        digits.copy_within(lead.., 0);
        digits.truncate(len);
    }
    while digits.last() == Some(&b'0') {
        digits.pop();
    }
    let k = digits.len() as i32;
    let n = point - lead as i32 + exp10;
    let sign = if neg { "-" } else { "" };
    let dstr = std::str::from_utf8(&digits).map_err(|_| E_ALLOC)?;
    if n >= k && n <= 21 {
        let cap = match (sign.len()).checked_add(n as usize) {
            Some(v) => v,
            None => return Err(E_ALLOC),
        };
        let mut out = String::new();
        reserve(&mut out, cap)?;
        out.push_str(sign);
        out.push_str(dstr);
        for _ in 0..(n - k) {
            out.push('0');
        }
        Ok(out)
    } else if n > 0 && n <= 21 {
        let cut = n as usize;
        let cap = match sign.len().checked_add(k as usize + 1) {
            Some(v) => v,
            None => return Err(E_ALLOC),
        };
        let mut out = String::new();
        reserve(&mut out, cap)?;
        out.push_str(sign);
        out.push_str(&dstr[..cut]);
        out.push('.');
        out.push_str(&dstr[cut..]);
        Ok(out)
    } else if n > -6 && n <= 0 {
        let zeros = (-n) as usize;
        let cap = match sign
            .len()
            .checked_add(2)
            .and_then(|v| v.checked_add(zeros))
            .and_then(|v| v.checked_add(k as usize))
        {
            Some(v) => v,
            None => return Err(E_ALLOC),
        };
        let mut out = String::new();
        reserve(&mut out, cap)?;
        out.push_str(sign);
        out.push_str("0.");
        for _ in 0..zeros {
            out.push('0');
        }
        out.push_str(dstr);
        Ok(out)
    } else {
        let exp = n - 1;
        let exp_str = i64_key(exp as i64)?;
        let exp_sign = if exp >= 0 { 1usize } else { 0 };
        let mant_extra = if k == 1 { 0usize } else { 1usize };
        let cap = match sign
            .len()
            .checked_add(k as usize)
            .and_then(|v| v.checked_add(mant_extra))
            .and_then(|v| v.checked_add(1))
            .and_then(|v| v.checked_add(exp_sign))
            .and_then(|v| v.checked_add(exp_str.len()))
        {
            Some(v) => v,
            None => return Err(E_ALLOC),
        };
        let mut out = String::new();
        reserve(&mut out, cap)?;
        out.push_str(sign);
        if k == 1 {
            out.push_str(dstr);
        } else {
            out.push_str(&dstr[..1]);
            out.push('.');
            out.push_str(&dstr[1..]);
        }
        out.push('e');
        if exp >= 0 {
            out.push('+');
        }
        out.push_str(&exp_str);
        Ok(out)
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
    reserve(&mut stack, 16)?;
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
                        reserve(keys, 1)?;
                        keys.push(key);
                        *expecting_key = false;
                    }
                    _ => return Err(E_REC),
                }
            }
            Action::FinishMap(at, keys) => {
                stack.pop();
                let shape_id = dec.shapes.intern_keys(keys)?;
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
    if result.is_err() && codec.shapes.is_over() {
        codec.clear_shapes();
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
    codec.seq_dec.clear_block_undo();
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
        let undo_mark = codec.seq_dec.undo_len();
        match decode_root(codec, mp, p, DecodeMode::Sequential) {
            Ok(np) => {
                if np <= value_start {
                    codec.seq_dec.rollback_undo_to(undo_mark);
                    codec.w.truncate(wlen);
                    codec.f.truncate(flen);
                    codec.s.truncate(slen);
                    codec.b.truncate(blen);
                    tail_error = E_EXT;
                    break;
                }
                if let Err(e) = codec.seq_dec.note_root(count) {
                    codec.seq_dec.rollback_undo();
                    codec.seq_dec.clear_block_undo();
                    codec.clear_tape();
                    return Err(e);
                }
                p = np;
                count += 1;
                if count > 0x3fff_ffff {
                    codec.seq_dec.rollback_undo();
                    codec.seq_dec.clear_block_undo();
                    codec.clear_tape();
                    return Err(E_TAPE);
                }
            }
            Err(e) => {
                codec.seq_dec.rollback_undo_to(undo_mark);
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
        codec.seq_dec.rollback_undo();
        codec.seq_dec.clear_block_undo();
        codec.clear_tape();
        return Err(if tail_error != 0 { tail_error } else { E_EXT });
    }
    if reserve(&mut codec.w, 1).is_err() {
        codec.seq_dec.rollback_undo();
        codec.seq_dec.clear_block_undo();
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
    if codec.shapes.over || codec.shapes.is_over() {
        codec.clear_shapes();
    }
    if mode == DecodeMode::Dict {
        let mut mask = codec.dict_dec.own_mask;
        while mask != 0 {
            let idx = mask.trailing_zeros() as usize;
            codec.dict_dec.own[idx] = None;
            mask &= mask - 1;
        }
        codec.dict_dec.own_mask = 0;
        if !codec.dict_dec.shared_override.is_empty() {
            codec.dict_dec.shared_override.clear();
        }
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
        if s0 > mp.capacity() {
            mp.clear();
        }
        reserve(mp, s0 - mp.len())?;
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
