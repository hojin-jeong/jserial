//! Fast msgpack -> tape decode loop for the common value stream.
//!
//! The loop writes straight into pre-reserved tape lanes. Bounds:
//! * every consumed value emits at most one word per input byte (a `BIN_REF`
//!   emits three words for at least 258 input bytes), so `w` reserves
//!   `end + 1` words;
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

use crate::bigint;
use crate::decode::{resolve_slot, DecodeMode};
use crate::error::*;
use crate::shape::ShapeCache;
use crate::tape::*;
use crate::util::{copy, hdr, put_str, reserve};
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
#[derive(Clone, Copy)]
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
        unsafe { Some((self.shape[idx].assume_init(), self.count[idx].assume_init())) }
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

/// A pending container inside a fast-decoded normal-mode map value. Map
/// frames track the wire key/value pairs and where the placeholder object word
/// and its canonical key bytes start.
#[derive(Clone, Copy)]
enum FastFrame {
    Values {
        remaining: u64,
    },
    Map {
        remaining: u64,
        expecting_key: bool,
        obj_pos: usize,
        pairs: usize,
        keys_start: usize,
    },
}

/// State captured before entering the outermost fast-decoded map so any token
/// that needs the general decoder can rewind the whole map subtree.
#[derive(Clone, Copy)]
struct MapSnap {
    token_start: usize,
    wi: usize,
    fi: usize,
    si: usize,
    b_len: usize,
    left: u64,
    slots: Option<SlotTable>,
}

/// Build/lookup the shape for one completed map. `keybuf[keys_start..]` holds
/// the encoded map keys in wire order; it is truncated back to `keys_start`.
fn finish_map(
    enc: &mut Vec<u8>,
    keybuf: &mut Vec<u8>,
    keys_start: usize,
    pairs: usize,
    shapes: &mut ShapeCache,
) -> R<u32> {
    enc.clear();
    let klen = keybuf.len() - keys_start;
    let need = match klen.checked_add(5) {
        Some(v) => v,
        None => return Err(E_ALLOC),
    };
    reserve(enc, need)?;
    hdr(enc, pairs, 0x90, 16, 0, 0xdc);
    enc.extend_from_slice(&keybuf[keys_start..]);
    keybuf.truncate(keys_start);
    let shape_id = match shapes.lookup(enc) {
        Some(id) => id,
        None => {
            let hlen = match enc[0] {
                0xdc => 3,
                0xdd => 5,
                _ => 1,
            };
            let keys = match parse_key_strings(enc, hlen, pairs)? {
                Some(k) => k,
                None => return Err(E_ALLOC),
            };
            shapes.intern_keys(keys)?
        }
    };
    if shape_id as usize > MAX_PAYLOAD {
        return Err(E_TAPE);
    }
    Ok(shape_id)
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
        b,
        shapes,
        seq_dec,
        dict,
        dict_dec,
        bin_refs,
        ..
    } = codec;
    if reserve(w, end + 1).is_err()
        || reserve(f, end / 5 + 2).is_err()
        || reserve(s, end + 33).is_err()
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
    let b_base = b.len();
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
            b,
            mp,
            start,
            mode,
            shapes,
            seq_dec,
            dict,
            dict_dec,
            &mut counters,
            false,
            *bin_refs,
        )
    };
    unsafe {
        w.set_len(w_base + counters.wi);
        f.set_len(f_base + counters.fi);
        s.set_len(s_base + counters.si);
    }
    if res.is_err() {
        b.truncate(b_base);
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
        b,
        shapes,
        seq_dec,
        dict,
        dict_dec,
        bin_refs,
        ..
    } = codec;
    let w_base = w.len();
    let f_base = f.len();
    let s_base = s.len();
    let b_base = b.len();
    if reserve(w, remaining + 2).is_err()
        || reserve(f, remaining / 5 + 2).is_err()
        || reserve(s, remaining + 33).is_err()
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
            b,
            mp,
            start,
            DecodeMode::Sequential,
            shapes,
            seq_dec,
            dict,
            dict_dec,
            &mut counters,
            true,
            *bin_refs,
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
            b.truncate(b_base);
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
#[cfg_attr(not(target_arch = "wasm32"), allow(unused_variables))]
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
fn parse_key_strings(b: &[u8], mut q: usize, n: usize) -> R<Option<Vec<String>>> {
    let mut keys = Vec::new();
    reserve(&mut keys, n)?;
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
            _ => return Ok(None),
        };
        let raw = &b[q..q + len];
        q += len;
        let s = match std::str::from_utf8(raw) {
            Ok(s) => s,
            Err(_) => return Ok(None),
        };
        keys.push(copy(s)?);
    }
    Ok(Some(keys))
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
    let shape_id = match shapes.lookup(raw) {
        Some(id) => id,
        None => {
            let keys = match parse_key_strings(b, keys_start, n)? {
                Some(k) => k,
                None => return Ok(None),
            };
            shapes.intern_keys(keys)?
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
            crate::decode::define_seq_slot(shapes, seq_dec, idx, shape_id)?;
        }
        DecodeMode::Dict => {
            if idx < 32 {
                dict_dec.set_shared_override(idx, shape_id)?;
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
/// `decode_root`; every `from_raw_parts` slice below is bounded by `end`
/// (`need!` checks the length before taking it), and `mp` does not overlap
/// `b`, so appending to `b` never invalidates `src`.
#[allow(clippy::too_many_arguments)]
unsafe fn fast_loop(
    w0: *mut u32,
    f0: *mut f64,
    s0: *mut u8,
    b: &mut Vec<u8>,
    mp: &[u8],
    start: usize,
    mode: DecodeMode,
    shapes: &mut ShapeCache,
    seq_dec: &mut SeqDec,
    dict: &mut DictState,
    dict_dec: &mut DictDecFrame,
    c: &mut Counters,
    multi: bool,
    bin_refs: bool,
) -> R<FastOutcome> {
    let src = mp.as_ptr();
    let end = mp.len();
    let mut p = start;
    let mut left: u64;
    let mut slots = SlotTable::new();
    let (mut wi, mut fi, mut si) = (0usize, 0usize, 0usize);
    let mut map_active = false;
    let mut map_snap: Option<MapSnap> = None;
    let mut frames: Vec<FastFrame> = Vec::new();
    let mut keybuf: Vec<u8> = Vec::new();
    let mut enc: Vec<u8> = Vec::new();

    macro_rules! emit {
        ($x:expr) => {{
            // Safety: callers reserve one word per input byte plus one in
            // `decode_root` (or `remaining + 2` in `decode_block_fast`).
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
                // Safety: every F64 token consumes at least five input bytes,
                // and `decode_root` reserves `end / 5 + 2` f64 entries.
                *f0.add(fi) = v;
                fi += 1;
            }
        }};
    }
    macro_rules! fallback {
        ($token_start:expr) => {{
            if let Some(snap) = map_snap.take() {
                wi = snap.wi;
                fi = snap.fi;
                si = snap.si;
                b.truncate(snap.b_len);
                if let Some(s) = snap.slots {
                    slots = s;
                }
                c.wi = wi;
                c.fi = fi;
                c.si = si;
                return Ok(FastOutcome::Fallback {
                    p: snap.token_start,
                    left: snap.left,
                    slots: slots.to_options(),
                });
            }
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
    macro_rules! append_b {
        ($bytes:expr, $token_start:expr) => {{
            let bytes: &[u8] = $bytes;
            if reserve(b, bytes.len()).is_err() {
                fallback!($token_start);
            }
            let blen = b.len();
            if !bytes.is_empty() {
                // Safety: `bytes` is a slice of `mp` or a stack buffer, which
                // does not overlap `b`; the reservation above guarantees
                // `blen + bytes.len()` fits, and the copy initializes exactly
                // that range before `set_len`.
                unsafe {
                    std::ptr::copy_nonoverlapping(
                        bytes.as_ptr(),
                        b.as_mut_ptr().add(blen),
                        bytes.len(),
                    );
                }
                b.set_len(blen + bytes.len());
            }
        }};
    }
    macro_rules! string_token {
        ($token_start:expr, $len:expr) => {{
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
                fallback!($token_start);
            }
            if units > MAX_PAYLOAD {
                return Err(E_TAPE);
            }
            p += l;
            si += l;
            emit!(((units as u32) << 4) | STR);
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

            if map_active {
                let is_key = matches!(
                    frames.last(),
                    Some(FastFrame::Map {
                        expecting_key: true,
                        ..
                    })
                );
                if is_key {
                    let int_key: Option<i64> = match t {
                        0..=0x3f => Some(t as i64),
                        0xe0..=0xff => Some(t as i8 as i64),
                        0xcc => {
                            need!(1);
                            let v = *src.add(p) as i64;
                            p += 1;
                            Some(v)
                        }
                        0xcd => {
                            need!(2);
                            let v = be16(src, p) as i64;
                            p += 2;
                            Some(v)
                        }
                        0xce => {
                            need!(4);
                            let v = be32(src, p) as i64;
                            p += 4;
                            Some(v)
                        }
                        0xd0 => {
                            need!(1);
                            let v = *src.add(p) as i8 as i64;
                            p += 1;
                            Some(v)
                        }
                        0xd1 => {
                            need!(2);
                            let v = be16(src, p) as u16 as i16 as i64;
                            p += 2;
                            Some(v)
                        }
                        0xd2 => {
                            need!(4);
                            let v = be32(src, p) as u32 as i32 as i64;
                            p += 4;
                            Some(v)
                        }
                        _ => None,
                    };
                    if let Some(v) = int_key {
                        let mut tmp = [0u8; 20];
                        let mut at = 20usize;
                        let mut u = v.unsigned_abs() as u32;
                        loop {
                            at -= 1;
                            tmp[at] = b'0' + (u % 10) as u8;
                            u /= 10;
                            if u == 0 {
                                break;
                            }
                        }
                        if v < 0 {
                            at -= 1;
                            tmp[at] = b'-';
                        }
                        reserve(&mut keybuf, 25)?;
                        put_str(&mut keybuf, &tmp[at..]);
                        match frames.last_mut() {
                            Some(FastFrame::Map {
                                remaining,
                                expecting_key,
                                ..
                            }) => {
                                *remaining -= 1;
                                *expecting_key = false;
                            }
                            _ => return Err(E_REC),
                        }
                        continue;
                    }
                    let len = match t {
                        0xa0..=0xbf => (t & 31) as usize,
                        0xd9 => {
                            need!(1);
                            let v = *src.add(p) as usize;
                            p += 1;
                            v
                        }
                        0xda => {
                            need!(2);
                            let v = be16(src, p) as usize;
                            p += 2;
                            v
                        }
                        0xdb => {
                            need!(4);
                            let v = be32(src, p) as usize;
                            p += 4;
                            v
                        }
                        _ => fallback!(token_start),
                    };
                    need!(len);
                    // Safety: `need!` above guarantees `p + len <= end`.
                    let raw = std::slice::from_raw_parts(src.add(p), len);
                    if !(raw.is_ascii() || std::str::from_utf8(raw).is_ok()) {
                        fallback!(token_start);
                    }
                    let need = match len.checked_add(5) {
                        Some(v) => v,
                        None => return Err(E_ALLOC),
                    };
                    reserve(&mut keybuf, need)?;
                    put_str(&mut keybuf, raw);
                    p += len;
                    match frames.last_mut() {
                        Some(FastFrame::Map {
                            remaining,
                            expecting_key,
                            ..
                        }) => {
                            *remaining -= 1;
                            *expecting_key = false;
                        }
                        _ => return Err(E_REC),
                    }
                    continue;
                }
            }

            let mut add: u64 = 0;
            let mut new_map: Option<(usize, usize, usize)> = None;

            if t & 0xe0 == 0xa0 {
                let l = (t & 31) as usize;
                string_token!(token_start, l);
            } else if t < 0x40 {
                emit!(((t as u32) << 4) | INT);
            } else if t < 0x80 {
                let (shape_id, count) = match resolve_record_fast(
                    t, mode, shapes, seq_dec, dict, dict_dec, &mut slots,
                )? {
                    Some(v) => v,
                    None => {
                        emit!(((t as u32) << 4) | INT);
                        (u32::MAX, 0)
                    }
                };
                if shape_id != u32::MAX {
                    emit!(word(OBJ, shape_id as usize));
                    add = count as u64;
                }
            } else {
                match t {
                    0x90..=0x9f => {
                        let n = (t & 15) as usize;
                        if n > MAX_PAYLOAD || n > end - p {
                            return Err(E_EOF);
                        }
                        emit!(word(ARR, n));
                        add = n as u64;
                    }
                    0x80..=0x8f | 0xde | 0xdf => {
                        let n = match t {
                            0xde => {
                                need!(2);
                                let v = be16(src, p) as usize;
                                p += 2;
                                v
                            }
                            0xdf => {
                                need!(4);
                                let v = be32(src, p) as usize;
                                p += 4;
                                v
                            }
                            _ => (t & 15) as usize,
                        };
                        if n > (end - p) / 2 {
                            return Err(E_EOF);
                        }
                        match mode {
                            DecodeMode::Sequential => {
                                if n > MAX_PAYLOAD {
                                    return Err(E_TAPE);
                                }
                                emit!(word(MAP, n));
                                add = (n as u64) * 2;
                            }
                            DecodeMode::Normal => {
                                if n > MAX_PAYLOAD {
                                    return Err(E_TAPE);
                                }
                                if !map_active {
                                    map_snap = Some(MapSnap {
                                        token_start,
                                        wi,
                                        fi,
                                        si,
                                        b_len: b.len(),
                                        left,
                                        slots: None,
                                    });
                                    frames.clear();
                                    keybuf.clear();
                                    enc.clear();
                                    map_active = true;
                                }
                                let obj_pos = wi;
                                emit!(0);
                                add = n as u64;
                                new_map = Some((obj_pos, n, keybuf.len()));
                            }
                            DecodeMode::Dict => fallback!(token_start),
                        }
                    }
                    0xc0 => emit!(NULL),
                    0xc2 => emit!(FALSE),
                    0xc3 => emit!(TRUE),
                    0xc4 | 0xc5 | 0xc6 => {
                        let len = match t {
                            0xc4 => {
                                need!(1);
                                let v = *src.add(p) as usize;
                                p += 1;
                                v
                            }
                            0xc5 => {
                                need!(2);
                                let v = be16(src, p) as usize;
                                p += 2;
                                v
                            }
                            _ => {
                                need!(4);
                                let v = be32(src, p) as usize;
                                p += 4;
                                v
                            }
                        };
                        if len > MAX_PAYLOAD {
                            return Err(E_TAPE);
                        }
                        need!(len);
                        if len >= BIN_REF_MIN && bin_refs {
                            emit!(word(TYPED, BIN_REF));
                            emit!(len as u32);
                            // Safety: wasm32 offset of the payload inside `mp`,
                            // which outlives the tape for the JS reader.
                            emit!(src.add(p) as usize as u32);
                            p += len;
                        } else {
                            // Safety: `need!` above guarantees `p + len <= end`.
                            let data = std::slice::from_raw_parts(src.add(p), len);
                            append_b!(data, token_start);
                            p += len;
                            emit!(word(BIN, len));
                        }
                    }
                    0xcc => {
                        need!(1);
                        emit!((((*src.add(p) as u32) << 4) | INT) as u32);
                        p += 1;
                    }
                    0xcd => {
                        need!(2);
                        emit!(((be16(src, p) as u32) << 4) | INT);
                        p += 2;
                    }
                    0xce => {
                        need!(4);
                        let v = be32(src, p);
                        p += 4;
                        if v < (1 << 27) {
                            emit!((v << 4) | INT);
                        } else {
                            emit!(F64);
                            *f0.add(fi) = v as f64;
                            fi += 1;
                        }
                    }
                    0xcf => {
                        need!(8);
                        let bytes = &mp[p..p + 8];
                        if *src.add(p) & 0x80 != 0 {
                            let mut tmp = [0u8; 9];
                            tmp[1..].copy_from_slice(bytes);
                            append_b!(&tmp, token_start);
                            emit!(word(BIGINT, 9));
                        } else {
                            append_b!(bytes, token_start);
                            emit!(word(BIGINT, 8));
                        }
                        p += 8;
                    }
                    0xd3 => {
                        need!(8);
                        append_b!(&mp[p..p + 8], token_start);
                        p += 8;
                        emit!(word(BIGINT, 8));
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
                        let v = *src.add(p) as i8 as i32;
                        p += 1;
                        emit!(((v as u32) << 4) | INT);
                    }
                    0xd1 => {
                        need!(2);
                        let v = be16(src, p) as i16 as i32;
                        p += 2;
                        emit!(((v as u32) << 4) | INT);
                    }
                    0xd2 => {
                        need!(4);
                        let v = be32(src, p) as i32;
                        p += 4;
                        if v >= -(1 << 27) && v < (1 << 27) {
                            emit!(((v as u32) << 4) | INT);
                        } else {
                            emit!(F64);
                            *f0.add(fi) = v as f64;
                            fi += 1;
                        }
                    }
                    0xd9 => {
                        need!(1);
                        let l = *src.add(p) as usize;
                        p += 1;
                        string_token!(token_start, l);
                    }
                    0xda => {
                        need!(2);
                        let l = be16(src, p) as usize;
                        p += 2;
                        string_token!(token_start, l);
                    }
                    0xdb => {
                        need!(4);
                        let l = be32(src, p) as usize;
                        p += 4;
                        string_token!(token_start, l);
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
                        if map_active {
                            if let Some(s) = map_snap.as_mut() {
                                if s.slots.is_none() {
                                    s.slots = Some(slots);
                                }
                            }
                        }
                        match define_record_fast(
                            mp, end, q, id_byte, mode, shapes, seq_dec, dict_dec, &mut slots,
                        )? {
                            Some((q_end, shape_id, count)) => {
                                p = q_end;
                                emit!(word(OBJ, shape_id as usize));
                                add = count as u64;
                            }
                            None => fallback!(token_start),
                        }
                    }
                    0xd4..=0xd8 | 0xc7..=0xc9 => {
                        let len = match t {
                            0xc7 => {
                                need!(1);
                                let v = *src.add(p) as usize;
                                p += 1;
                                v
                            }
                            0xc8 => {
                                need!(2);
                                let v = be16(src, p) as usize;
                                p += 2;
                                v
                            }
                            0xc9 => {
                                need!(4);
                                let v = be32(src, p) as usize;
                                p += 4;
                                v
                            }
                            0xd4 => 1,
                            0xd5 => 2,
                            0xd6 => 4,
                            0xd7 => 8,
                            _ => 16,
                        };
                        need!(1);
                        let ty = *src.add(p);
                        p += 1;
                        if ty != 0x42 {
                            fallback!(token_start);
                        }
                        if len == 0 {
                            return Err(E_EXT);
                        }
                        need!(len);
                        // Safety: `need!` above guarantees `p + len <= end`.
                        let data = std::slice::from_raw_parts(src.add(p), len);
                        let canon = bigint::canonical(data);
                        if canon.len() > MAX_PAYLOAD {
                            return Err(E_TAPE);
                        }
                        append_b!(canon, token_start);
                        p += len;
                        emit!(word(BIGINT, canon.len()));
                    }
                    0xe0..=0xff => emit!(((t as i8 as i32 as u32) << 4) | INT),
                    _ => fallback!(token_start),
                }
            }

            if map_active {
                if let Some(top) = frames.last_mut() {
                    match top {
                        FastFrame::Values { remaining } => *remaining -= 1,
                        FastFrame::Map {
                            remaining,
                            expecting_key,
                            ..
                        } => {
                            *remaining -= 1;
                            *expecting_key = true;
                        }
                    }
                }
                if let Some((obj_pos, pairs, keys_start)) = new_map {
                    reserve(&mut frames, 1)?;
                    frames.push(FastFrame::Map {
                        remaining: (pairs as u64) * 2,
                        expecting_key: true,
                        obj_pos,
                        pairs,
                        keys_start,
                    });
                } else if add != 0 {
                    reserve(&mut frames, 1)?;
                    frames.push(FastFrame::Values { remaining: add });
                }
                loop {
                    let done = match frames.last() {
                        Some(FastFrame::Values { remaining }) => *remaining == 0,
                        Some(FastFrame::Map { remaining, .. }) => *remaining == 0,
                        None => break,
                    };
                    if !done {
                        break;
                    }
                    match frames.pop().unwrap() {
                        FastFrame::Values { .. } => {}
                        FastFrame::Map {
                            obj_pos,
                            pairs,
                            keys_start,
                            ..
                        } => {
                            let shape_id =
                                finish_map(&mut enc, &mut keybuf, keys_start, pairs, shapes)?;
                            // Safety: `obj_pos` is within the word reservation
                            // made by `decode_root`/`decode_block_fast` and was
                            // emitted as a placeholder earlier in this loop.
                            unsafe {
                                *w0.add(obj_pos) = word(OBJ, shape_id as usize);
                            }
                        }
                    }
                }
                if frames.is_empty() {
                    map_active = false;
                    map_snap = None;
                }
                left = match left.checked_sub(1).and_then(|v| v.checked_add(add)) {
                    Some(v) => v,
                    None => return Err(E_EOF),
                };
            } else {
                left -= 1;
                if add != 0 {
                    left = match left.checked_add(add) {
                        Some(v) => v,
                        None => return Err(E_EOF),
                    };
                }
            }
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
