//! Fast msgpack -> tape decode loop for the common value stream.
//!
//! The loop writes straight into pre-reserved tape lanes. Bounds:
//! * every consumed value takes at least one input byte and emits at most one
//!   word, so `w` reserves `end + 1` words;
//! * an `F64` lane entry requires a token of at least five input bytes
//!   (`0xca`, `0xcb`, `0xce`, or `0xd2` outside the 28-bit range), so `f`
//!   reserves `end / 5 + 2` entries;
//! * valid UTF-8 string payload bytes are never longer than their input, and
//!   the wasm SIMD short-string copy may store up to 32 bytes at the current
//!   write offset, so `s` reserves `end + 33` bytes.
//!
//! Maps, extensions, binaries, bundled strings, invalid UTF-8, unusual record
//! key encodings and allocation failures fall back to the general decoder
//! from the current token with the pending value count carried over, so no
//! state has to be reconstructed outside the lanes.

use crate::decode::{resolve_slot, DecodeMode};
use crate::error::*;
use crate::shape::ShapeCache;
use crate::tape::*;
use std::mem::MaybeUninit;

pub enum FastOutcome {
    Done(usize),
    Fallback {
        p: usize,
        left: u64,
        slots: [Option<u32>; 64],
    },
}

struct Counters {
    wi: usize,
    fi: usize,
    si: usize,
    roots: u32,
}

/// Per-call record slots, filled lazily so frames without record definitions
/// do not pay to initialize 64 entries.
struct SlotTable {
    shape: [MaybeUninit<u32>; 64],
    count: [MaybeUninit<u32>; 64],
    mask: u64,
}

impl SlotTable {
    #[inline]
    fn new() -> Self {
        Self {
            shape: [MaybeUninit::uninit(); 64],
            count: [MaybeUninit::uninit(); 64],
            mask: 0,
        }
    }

    #[inline]
    fn get(&self, idx: usize) -> Option<(u32, u32)> {
        if self.mask & (1u64 << idx) == 0 {
            return None;
        }
        unsafe {
            Some((
                self.shape[idx].assume_init(),
                self.count[idx].assume_init(),
            ))
        }
    }

    #[inline]
    fn set(&mut self, idx: usize, shape: u32, count: u32) {
        self.shape[idx].write(shape);
        self.count[idx].write(count);
        self.mask |= 1u64 << idx;
    }

    fn to_options(&self) -> [Option<u32>; 64] {
        let mut slots = [None; 64];
        let mut mask = self.mask;
        while mask != 0 {
            let k = mask.trailing_zeros() as usize;
            slots[k] = Some(unsafe { self.shape[k].assume_init() });
            mask &= mask - 1;
        }
        slots
    }
}

/// Decode one root value starting at `start`, appending to the tape lanes.
/// `mp` is the logical input; nothing outside `mp` is read.
pub fn decode_root(codec: &mut Codec, mp: &[u8], start: usize, mode: DecodeMode) -> R<FastOutcome> {
    let end = mp.len();
    if start >= end {
        return Err(E_EOF);
    }
    let Codec {
        w,
        f,
        s,
        shapes,
        seq_dec,
        dict,
        dict_dec,
        ..
    } = codec;
    if w.try_reserve(end + 1).is_err()
        || f.try_reserve(end / 5 + 2).is_err()
        || s.try_reserve(end + 33).is_err()
    {
        // Lower-memory path for large frames: the general decoder grows the
        // lanes incrementally. No lane was modified yet.
        return Ok(FastOutcome::Fallback {
            p: start,
            left: 1,
            slots: [None; 64],
        });
    }
    let w_base = w.len();
    let f_base = f.len();
    let s_base = s.len();
    let mut counters = Counters {
        wi: 0,
        fi: 0,
        si: 0,
        roots: 0,
    };
    let res = unsafe {
        fast_loop(
            w.as_mut_ptr().add(w_base),
            f.as_mut_ptr().add(f_base),
            s.as_mut_ptr().add(s_base),
            mp,
            start,
            mode,
            shapes,
            seq_dec,
            dict,
            dict_dec,
            &mut counters,
            false,
        )
    };
    unsafe {
        w.set_len(w_base + counters.wi);
        f.set_len(f_base + counters.fi);
        s.set_len(s_base + counters.si);
    }
    res
}

/// Decode every root value in `mp[start..]` with the fast loop in one pass.
/// Returns the wrapper+values already written to the lanes as a top-level ARR
/// (wrapper word at the current `w` base), or `None` after resetting lanes and
/// sequential slots when any token needs the general decoder or fails.
pub fn decode_block_fast(codec: &mut Codec, mp: &[u8], start: usize) -> R<Option<(usize, u32)>> {
    let end = mp.len();
    if start >= end {
        return Ok(None);
    }
    let remaining = end - start;
    let Codec {
        w,
        f,
        s,
        shapes,
        seq_dec,
        dict,
        dict_dec,
        ..
    } = codec;
    let w_base = w.len();
    let f_base = f.len();
    let s_base = s.len();
    if w.try_reserve(remaining + 2).is_err()
        || f.try_reserve(remaining / 5 + 2).is_err()
        || s.try_reserve(remaining + 33).is_err()
    {
        return Ok(None);
    }
    let mut counters = Counters {
        wi: 0,
        fi: 0,
        si: 0,
        roots: 0,
    };
    let res = unsafe {
        fast_loop(
            w.as_mut_ptr().add(w_base + 1),
            f.as_mut_ptr().add(f_base),
            s.as_mut_ptr().add(s_base),
            mp,
            start,
            DecodeMode::Sequential,
            shapes,
            seq_dec,
            dict,
            dict_dec,
            &mut counters,
            true,
        )
    };
    match res {
        Ok(FastOutcome::Done(p)) if p == end && counters.roots > 0 => {
            if counters.roots > 0x3fff_ffff {
                return Err(E_TAPE);
            }
            unsafe {
                *w.as_mut_ptr().add(w_base) = word(ARR, counters.roots as usize);
                w.set_len(w_base + 1 + counters.wi);
                f.set_len(f_base + counters.fi);
                s.set_len(s_base + counters.si);
            }
            Ok(Some((p, counters.roots)))
        }
        _ => {
            unsafe {
                w.set_len(w_base);
                f.set_len(f_base);
                s.set_len(s_base);
            }
            seq_dec.rollback_undo();
            Ok(None)
        }
    }
}

#[inline]
unsafe fn be16(src: *const u8, p: usize) -> u16 {
    u16::from_be_bytes([*src.add(p), *src.add(p + 1)])
}

#[inline]
unsafe fn be32(src: *const u8, p: usize) -> u32 {
    u32::from_be_bytes([
        *src.add(p),
        *src.add(p + 1),
        *src.add(p + 2),
        *src.add(p + 3),
    ])
}

#[inline]
unsafe fn be64(src: *const u8, p: usize) -> u64 {
    u64::from_be_bytes([
        *src.add(p),
        *src.add(p + 1),
        *src.add(p + 2),
        *src.add(p + 3),
        *src.add(p + 4),
        *src.add(p + 5),
        *src.add(p + 6),
        *src.add(p + 7),
    ])
}

/// Copy a short string payload and report whether every byte is ASCII.
/// `dst` may receive up to 32 bytes; the caller reserves that much slack.
/// Safety: `p + l <= end`, `l <= 31`, and `dst + 32` is writable.
#[inline]
unsafe fn copy_short_string(src: *const u8, end: usize, p: usize, l: usize, dst: *mut u8) -> bool {
    #[cfg(target_arch = "wasm32")]
    {
        use core::arch::wasm32::*;
        if l == 0 {
            return true;
        }
        let rem = end - p;
        if rem >= 16 {
            let a = v128_load(src.add(p) as *const v128);
            v128_store(dst as *mut v128, a);
            let mut mask = u8x16_bitmask(a) as u32;
            if l > 16 {
                if rem >= 32 {
                    let b = v128_load(src.add(p + 16) as *const v128);
                    v128_store(dst.add(16) as *mut v128, b);
                    mask |= (u8x16_bitmask(b) as u32) << 16;
                    return mask & ((1u32 << l) - 1) == 0;
                }
                std::ptr::copy_nonoverlapping(src.add(p + 16), dst.add(16), l - 16);
                if mask & 0xffff != 0 {
                    return false;
                }
                for i in 16..l {
                    if *src.add(p + i) >= 0x80 {
                        return false;
                    }
                }
                return true;
            }
            return mask & ((1u32 << l) - 1) == 0;
        }
    }
    std::ptr::copy_nonoverlapping(src.add(p), dst, l);
    for i in 0..l {
        if *src.add(p + i) >= 0x80 {
            return false;
        }
    }
    true
}

#[inline]
unsafe fn copy_long_string(src: *const u8, p: usize, l: usize, dst: *mut u8) -> Option<usize> {
    let raw = std::slice::from_raw_parts(src.add(p), l);
    if raw.is_ascii() {
        std::ptr::copy_nonoverlapping(src.add(p), dst, l);
        return Some(l);
    }
    std::str::from_utf8(raw).ok()?;
    let units = crate::util::utf16_units(raw);
    std::ptr::copy_nonoverlapping(src.add(p), dst, l);
    Some(units)
}

/// Scan a record key array of plain string keys. Returns
/// `(key_count, header_start, keys_start, keys_end)` or None to use the
/// general decoder.
fn scan_keys(b: &[u8], end: usize, mut q: usize) -> Option<(usize, usize, usize, usize)> {
    if q >= end {
        return None;
    }
    let header_start = q;
    let t = b[q];
    q += 1;
    let n = match t {
        0x90..=0x9f => (t & 15) as usize,
        0xdc => {
            if end - q < 2 {
                return None;
            }
            let v = u16::from_be_bytes([b[q], b[q + 1]]) as usize;
            q += 2;
            v
        }
        0xdd => {
            if end - q < 4 {
                return None;
            }
            let v = u32::from_be_bytes([b[q], b[q + 1], b[q + 2], b[q + 3]]) as usize;
            q += 4;
            v
        }
        _ => return None,
    };
    if n > MAX_PAYLOAD || n > end - q {
        return None;
    }
    let keys_start = q;
    for _ in 0..n {
        if q >= end {
            return None;
        }
        let t = b[q];
        q += 1;
        let len = match t {
            0xa0..=0xbf => (t & 31) as usize,
            0xd9 => {
                if q >= end {
                    return None;
                }
                let v = b[q] as usize;
                q += 1;
                v
            }
            0xda => {
                if end - q < 2 {
                    return None;
                }
                let v = u16::from_be_bytes([b[q], b[q + 1]]) as usize;
                q += 2;
                v
            }
            0xdb => {
                if end - q < 4 {
                    return None;
                }
                let v = u32::from_be_bytes([b[q], b[q + 1], b[q + 2], b[q + 3]]) as usize;
                q += 4;
                v
            }
            _ => return None,
        };
        if len > end - q {
            return None;
        }
        q += len;
    }
    Some((n, header_start, keys_start, q))
}

/// Parse the key strings already validated by `scan_keys`; None means an
/// invalid UTF-8 key that the general decoder must sanitize.
fn parse_key_strings(b: &[u8], mut q: usize, n: usize) -> Option<Vec<String>> {
    let mut keys = Vec::new();
    if keys.try_reserve(n).is_err() {
        return None;
    }
    for _ in 0..n {
        let t = b[q];
        q += 1;
        let len = match t {
            0xa0..=0xbf => (t & 31) as usize,
            0xd9 => {
                let v = b[q] as usize;
                q += 1;
                v
            }
            0xda => {
                let v = u16::from_be_bytes([b[q], b[q + 1]]) as usize;
                q += 2;
                v
            }
            0xdb => {
                let v = u32::from_be_bytes([b[q], b[q + 1], b[q + 2], b[q + 3]]) as usize;
                q += 4;
                v
            }
            _ => return None,
        };
        let raw = &b[q..q + len];
        q += len;
        keys.push(std::str::from_utf8(raw).ok()?.to_string());
    }
    Some(keys)
}

#[allow(clippy::too_many_arguments)]
fn define_record_fast(
    b: &[u8],
    end: usize,
    q: usize,
    id_byte: u8,
    mode: DecodeMode,
    shapes: &mut ShapeCache,
    seq_dec: &mut SeqDec,
    dict_dec: &mut DictDecFrame,
    slots: &mut SlotTable,
) -> R<Option<(usize, u32, usize)>> {
    let (n, header_start, keys_start, q_end) = match scan_keys(b, end, q) {
        Some(v) => v,
        None => return Ok(None),
    };
    let raw = &b[header_start..q_end];
    let idx = (id_byte & 0x3f) as usize;
    let (shape_id, parsed_keys) = match shapes.lookup(raw) {
        Some(id) => (id, None),
        None => {
            let keys = match parse_key_strings(b, keys_start, n) {
                Some(k) => k,
                None => return Ok(None),
            };
            let id = shapes.intern_keys(&keys)?;
            (id, Some(keys))
        }
    };
    let count = match shapes.shapes.get(shape_id as usize) {
        Some(sh) => sh.keys.len(),
        None => return Err(E_REC),
    };
    if shape_id as usize > MAX_PAYLOAD || count > MAX_PAYLOAD {
        return Err(E_TAPE);
    }
    match mode {
        DecodeMode::Normal => {}
        DecodeMode::Sequential => {
            if idx >= 32 {
                return Err(E_REC);
            }
            let sh = shapes.shapes.get(shape_id as usize).ok_or(E_REC)?;
            let keys = match parsed_keys {
                Some(keys) => keys,
                None => sh.keys.clone(),
            };
            let enc = sh.enc.clone();
            seq_dec.set_slot(idx, SlotKeys {
                keys,
                enc,
                cached: Some(shape_id),
            });
        }
        DecodeMode::Dict => {
            if idx < 32 {
                dict_dec.shared_override.insert(idx, shape_id);
            } else {
                dict_dec.own[idx - 32] = Some(shape_id);
            }
        }
    }
    slots.set(idx, shape_id, count as u32);
    Ok(Some((q_end, shape_id, count)))
}

#[allow(clippy::too_many_arguments)]
fn resolve_record_fast(
    token: u8,
    mode: DecodeMode,
    shapes: &mut ShapeCache,
    seq_dec: &mut SeqDec,
    dict: &mut DictState,
    dict_dec: &mut DictDecFrame,
    slots: &mut SlotTable,
) -> R<Option<(u32, u32)>> {
    let idx = (token & 0x3f) as usize;
    if let Some((shape_id, count)) = slots.get(idx) {
        return Ok(Some((shape_id, count)));
    }
    let shape_id = match mode {
        DecodeMode::Normal => return Ok(None),
        DecodeMode::Sequential => {
            if idx >= 32 {
                return Ok(None);
            }
            let slot = match seq_dec.slots[idx].as_mut() {
                Some(slot) => slot,
                None => return Ok(None),
            };
            resolve_slot(shapes, slot)?
        }
        DecodeMode::Dict => {
            if idx < 32 {
                if let Some(&id) = dict_dec.shared_override.get(&idx) {
                    id
                } else if let Some(slot) = dict.shared.get_mut(idx) {
                    resolve_slot(shapes, slot)?
                } else if dict.loaded {
                    return Ok(None);
                } else {
                    return Err(E_NEED_SHARED);
                }
            } else {
                match dict_dec.own[idx - 32] {
                    Some(id) => id,
                    None => return Ok(None),
                }
            }
        }
    };
    let count = shapes
        .shapes
        .get(shape_id as usize)
        .ok_or(E_REC)?
        .keys
        .len();
    if shape_id as usize > MAX_PAYLOAD || count > MAX_PAYLOAD {
        return Err(E_TAPE);
    }
    slots.set(idx, shape_id, count as u32);
    Ok(Some((shape_id, count as u32)))
}

/// Safety: lane pointers are writable for the reservations made in
/// `decode_root`; reads stay within `mp`.
#[allow(clippy::too_many_arguments)]
unsafe fn fast_loop(
    w0: *mut u32,
    f0: *mut f64,
    s0: *mut u8,
    mp: &[u8],
    start: usize,
    mode: DecodeMode,
    shapes: &mut ShapeCache,
    seq_dec: &mut SeqDec,
    dict: &mut DictState,
    dict_dec: &mut DictDecFrame,
    c: &mut Counters,
    multi: bool,
) -> R<FastOutcome> {
    let src = mp.as_ptr();
    let end = mp.len();
    let mut p = start;
    let mut left: u64;
    let mut slots = SlotTable::new();
    let (mut wi, mut fi, mut si) = (0usize, 0usize, 0usize);

    macro_rules! emit {
        ($x:expr) => {{
            *w0.add(wi) = $x;
            wi += 1;
        }};
    }
    macro_rules! need {
        ($k:expr) => {
            if end - p < $k {
                return Err(E_EOF);
            }
        };
    }
    macro_rules! num {
        ($v:expr) => {{
            let v: f64 = $v;
            let i = v as i32;
            if i as f64 == v && (-(1 << 27)..1 << 27).contains(&i) {
                emit!(((i as u32) << 4) | INT);
            } else {
                emit!(F64);
                *f0.add(fi) = v;
                fi += 1;
            }
        }};
    }
    macro_rules! fallback {
        ($token_start:expr) => {{
            c.wi = wi;
            c.fi = fi;
            c.si = si;
            return Ok(FastOutcome::Fallback {
                p: $token_start,
                left,
                slots: slots.to_options(),
            });
        }};
    }
    macro_rules! string_token {
        ($units:expr, $len:expr) => {{
            let l = $len;
            need!(l);
            let (units, ok) = if l <= 31 {
                let ascii = copy_short_string(src, end, p, l, s0.add(si));
                if ascii {
                    (l, true)
                } else {
                    let raw = std::slice::from_raw_parts(src.add(p), l);
                    match std::str::from_utf8(raw) {
                        Ok(_) => (crate::util::utf16_units(raw), true),
                        Err(_) => (0, false),
                    }
                }
            } else {
                match copy_long_string(src, p, l, s0.add(si)) {
                    Some(u) => (u, true),
                    None => (0, false),
                }
            };
            if !ok {
                fallback!($units);
            }
            if units > MAX_PAYLOAD {
                return Err(E_TAPE);
            }
            p += l;
            si += l;
            emit!(((units as u32) << 4) | STR);
            left -= 1;
        }};
    }

    loop {
        if p >= end {
            return Err(E_EOF);
        }
        left = 1;
        while left > 0 {
        if p >= end {
            return Err(E_EOF);
        }
        let token_start = p;
        let t = *src.add(p);
        p += 1;
        let mut add: u64 = 0;
        if t & 0xe0 == 0xa0 {
            let l = (t & 31) as usize;
            string_token!(token_start, l);
            continue;
        }
        if t < 0x40 {
            emit!(((t as u32) << 4) | INT);
            left -= 1;
            continue;
        }
        if t < 0x80 {
            let (shape_id, count) = match resolve_record_fast(
                t,
                mode,
                shapes,
                seq_dec,
                dict,
                dict_dec,
                &mut slots,
            )? {
                Some(v) => v,
                None => {
                    emit!(((t as u32) << 4) | INT);
                    left -= 1;
                    continue;
                }
            };
            emit!(word(OBJ, shape_id as usize));
            add = count as u64;
            left = match left.checked_sub(1).and_then(|v| v.checked_add(add)) {
                Some(v) => v,
                None => return Err(E_EOF),
            };
            continue;
        }
        match t {
            0x90..=0x9f => {
                let n = (t & 15) as usize;
                if n > MAX_PAYLOAD || n > end - p {
                    return Err(E_EOF);
                }
                emit!(word(ARR, n));
                add = n as u64;
            }
            0xc0 => emit!(NULL),
            0xc2 => emit!(FALSE),
            0xc3 => emit!(TRUE),
            0xcc => {
                need!(1);
                num!(*src.add(p) as f64);
                p += 1;
            }
            0xcd => {
                need!(2);
                num!(be16(src, p) as f64);
                p += 2;
            }
            0xce => {
                need!(4);
                num!(be32(src, p) as f64);
                p += 4;
            }
            0xcf | 0xd3 => {
                // BigInt forms and other rare values use the general decoder.
                fallback!(token_start);
            }
            0xca => {
                need!(4);
                num!(f32::from_bits(be32(src, p)) as f64);
                p += 4;
            }
            0xcb => {
                need!(8);
                num!(f64::from_bits(be64(src, p)));
                p += 8;
            }
            0xd0 => {
                need!(1);
                num!(*src.add(p) as i8 as f64);
                p += 1;
            }
            0xd1 => {
                need!(2);
                num!(be16(src, p) as i16 as f64);
                p += 2;
            }
            0xd2 => {
                need!(4);
                num!(be32(src, p) as i32 as f64);
                p += 4;
            }
            0xd9 => {
                need!(1);
                let l = *src.add(p) as usize;
                p += 1;
                string_token!(token_start, l);
                continue;
            }
            0xda => {
                need!(2);
                let l = be16(src, p) as usize;
                p += 2;
                string_token!(token_start, l);
                continue;
            }
            0xdb => {
                need!(4);
                let l = be32(src, p) as usize;
                p += 4;
                string_token!(token_start, l);
                continue;
            }
            0xdc => {
                need!(2);
                let n = be16(src, p) as usize;
                p += 2;
                if n > MAX_PAYLOAD || n > end - p {
                    return Err(E_EOF);
                }
                emit!(word(ARR, n));
                add = n as u64;
            }
            0xdd => {
                need!(4);
                let n = be32(src, p) as usize;
                p += 4;
                if n > MAX_PAYLOAD || n > end - p {
                    return Err(E_EOF);
                }
                emit!(word(ARR, n));
                add = n as u64;
            }
            0xd4 if p < end && *src.add(p) == 0x72 => {
                need!(2);
                let id_byte = *src.add(p + 1);
                let q = p + 2;
                match define_record_fast(
                    mp,
                    end,
                    q,
                    id_byte,
                    mode,
                    shapes,
                    seq_dec,
                    dict_dec,
                    &mut slots,
                )? {
                    Some((q_end, shape_id, count)) => {
                        p = q_end;
                        emit!(word(OBJ, shape_id as usize));
                        add = count as u64;
                    }
                    None => fallback!(token_start),
                }
            }
            0xe0..=0xff => emit!(((t as i8 as i32 as u32) << 4) | INT),
            _ => fallback!(token_start),
        }
        left = match left.checked_sub(1).and_then(|v| v.checked_add(add)) {
            Some(v) => v,
            None => return Err(E_EOF),
        };
        }
        c.roots = match c.roots.checked_add(1) {
            Some(v) => v,
            None => return Err(E_TAPE),
        };
        if !multi || p >= end {
            break;
        }
    }
    c.wi = wi;
    c.fi = fi;
    c.si = si;
    Ok(FastOutcome::Done(p))
}
