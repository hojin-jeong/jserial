//! Fast msgpack -> tape decode loop for the common value stream.
//!
//! The loop writes straight into pre-reserved tape lanes. Bounds:
//! * every consumed value emits at most one word per input byte (`BIN_REF`
//!   and `SCALAR_REC` emit three words for at least three or sixteen input
//!   bytes), so `w` reserves `end + 1` words;
//! * an `F64` lane entry requires a token of at least five input bytes
//!   (`0xca`, `0xcb`, `0xce`, or `0xd2` outside the 28-bit range), so `f`
//!   reserves `end / 5 + 2` entries;
//! * valid UTF-8 string payload bytes are never longer than their input, and
//!   the wasm SIMD short-string copy may store up to 32 bytes at the current
//!   write offset, so `s` reserves `end + 33` bytes.
//!
//! Built-in extension types (undefined, Date, BigInt, Set, typed arrays,
//! RegExp/Error), number arrays, maps and records decode here in normal mode.
//! Bundles, custom extensions, invalid UTF-8, unusual record key encodings and
//! allocation failures fall back to the general decoder from the current token
//! with the pending value count carried over, so no state has to be
//! reconstructed outside the lanes.
//!
//! `WIDE_MAP` emits two words for a header of at least three bytes, and the
//! keys and values still emit at most one word per input byte. A `WIDE_REC`
//! emits `n + 2` words before its `n` values for at least `n + 4` input bytes
//! (the 3-byte token, the key array header and `n` key headers), so the same
//! bound holds for both. A `BIN_ARR` with at least one payload byte emits no
//! more words than the input bytes it consumes, a `BIG_ARR` emits three words
//! for at least ten input bytes, and a `LONG_STR` emits three words for at
//! least 256 input bytes. A `FLOAT_ARR` emits three words for a run of at
//! least 16 f64 tokens (144 input bytes), after the array's leading integer
//! element words, which stay within one word per input byte.

use crate::bigint;
use crate::date;
use crate::decode::{resolve_slot, DecodeMode};
use crate::error::*;
use crate::shape::{ShapeCache, MAX_KEY_BYTES};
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

    /// Slots for the general decoder, which needs a cached shape for each.
    /// Only normal-mode record references use these slots; sequential and
    /// dictionary decoders resolve their own structures, so wide ids can be
    /// passed through for them.
    fn to_options(
        &self,
        mp: &[u8],
        wide_defs: &[usize],
        shapes: &mut ShapeCache,
        mode: DecodeMode,
    ) -> R<[Option<u32>; 64]> {
        let mut slots = [None; 64];
        let mut mask = self.mask;
        while mask != 0 {
            let k = mask.trailing_zeros() as usize;
            let mut id = unsafe { self.shape[k].assume_init() };
            if id >= WIDE_SHAPE && mode == DecodeMode::Normal {
                let q = *wide_defs.get((id - WIDE_SHAPE) as usize).ok_or(E_REC)?;
                let (n, _, keys, _) = scan_keys(mp, mp.len(), q).ok_or(E_REC)?;
                let keys = parse_key_strings(mp, keys, n)?.ok_or(E_REC)?;
                id = shapes.intern_keys(keys)?;
            }
            slots[k] = Some(id);
            mask &= mask - 1;
        }
        Ok(slots)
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
        /// Keys go to the tape instead of `keybuf`; there is no shape.
        wide: bool,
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

fn map_key_done(frames: &mut [FastFrame]) -> R<()> {
    match frames.last_mut() {
        Some(FastFrame::Map {
            remaining,
            expecting_key,
            ..
        }) => {
            *remaining -= 1;
            *expecting_key = false;
            Ok(())
        }
        _ => Err(E_REC),
    }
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
    let need_w = end + 1;
    let need_f = end / 5 + 2;
    let need_s = end + 33;
    // Worst-case lanes for a large frame can take most of the address space, so
    // its binary data must have room too before the fast path may start.
    let large = end > MAX_PAYLOAD;
    if reserve(w, need_w).is_err()
        || reserve(f, need_f).is_err()
        || reserve(s, need_s).is_err()
        || (large && reserve(b, end).is_err())
    {
        // Lower-memory path for large frames: the general decoder grows the
        // lanes incrementally. No lane was modified yet, but the ones reserved
        // above must not keep the space it needs.
        if w.is_empty() && f.is_empty() && s.is_empty() && b.is_empty() {
            *w = Vec::new();
            *f = Vec::new();
            *s = Vec::new();
            *b = Vec::new();
        }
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
        fast_loop::<false>(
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
            0,
            0,
            0,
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

// Cap the fast block pass reservations; blocks whose tape would exceed one of
// these bounds fall back to the general decoder instead of growing all lanes
// to the worst-case input-sized reservation on every fresh stream.
const BLOCK_W_CAP: usize = 800_000;
const BLOCK_F_CAP: usize = 220_000;
const BLOCK_S_CAP: usize = 1_572_864;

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
    let w_cap = (remaining + 1).min(BLOCK_W_CAP);
    let f_cap = (remaining / 5 + 2).min(BLOCK_F_CAP);
    let s_cap = remaining.min(BLOCK_S_CAP);
    if reserve(w, w_cap + 1).is_err()
        || reserve(f, f_cap).is_err()
        || reserve(s, s_cap + 33).is_err()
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
        fast_loop::<true>(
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
            w_cap,
            f_cap,
            s_cap,
        )
    };
    match res {
        Ok(FastOutcome::Done(p)) if p == end && counters.roots > 0 => {
            if counters.roots > 0x3fff_ffff {
                seq_dec.rollback_undo();
                seq_dec.clear_block_undo();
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
            seq_dec.clear_block_undo();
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
pub(crate) fn scan_keys(
    b: &[u8],
    end: usize,
    mut q: usize,
) -> Option<(usize, usize, usize, usize)> {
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

/// Read the header of a key accepted by `scan_keys`; `p` moves to its bytes.
/// Safety: the caller only passes positions accepted by `scan_keys`, so the
/// header and its payload fit before `end`.
#[inline]
unsafe fn key_len(src: *const u8, p: &mut usize) -> usize {
    let t = *src.add(*p);
    *p += 1;
    match t {
        0xd9 => {
            let v = *src.add(*p) as usize;
            *p += 1;
            v
        }
        0xda => {
            let v = be16(src, *p) as usize;
            *p += 2;
            v
        }
        0xdb => {
            let v = be32(src, *p) as usize;
            *p += 4;
            v
        }
        _ => (t & 31) as usize,
    }
}

/// Parse the key strings already validated by `scan_keys`; None means an
/// invalid UTF-8 key that the general decoder must sanitize.
pub(crate) fn parse_key_strings(b: &[u8], mut q: usize, n: usize) -> R<Option<Vec<String>>> {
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

/// Marker for a wide shape that has not been offered to the shape cache yet.
const WIDE_UNTRIED: u32 = u32::MAX;
/// Marker for a wide shape that stays wide (cache budget or invalid keys).
const WIDE_PROMOTE_OFF: u32 = u32::MAX - 1;

/// Promote a frame-local wide record to a cached shape on a later reference.
/// The cache bounds keep a long-lived stream of new key sets from growing it.
fn promote_wide(
    shapes: &mut ShapeCache,
    mp: &[u8],
    wide_defs: &[usize],
    wide_shapes: &mut [u32],
    ord: usize,
) -> R<Option<u32>> {
    let Some(&q) = wide_defs.get(ord) else {
        return Ok(None);
    };
    let state = wide_shapes[ord];
    if state != WIDE_UNTRIED {
        return Ok((state < WIDE_SHAPE).then_some(state));
    }
    let Some((n, header_start, keys_start, q_end)) = scan_keys(mp, mp.len(), q) else {
        wide_shapes[ord] = WIDE_PROMOTE_OFF;
        return Ok(None);
    };
    let raw = &mp[header_start..q_end];
    if let Some(id) = shapes.lookup(raw) {
        wide_shapes[ord] = id;
        return Ok(Some(id));
    }
    if !shapes.has_room(raw.len()) {
        wide_shapes[ord] = WIDE_PROMOTE_OFF;
        return Ok(None);
    }
    let Some(keys) = parse_key_strings(mp, keys_start, n)? else {
        wide_shapes[ord] = WIDE_PROMOTE_OFF;
        return Ok(None);
    };
    let id = shapes.intern_keys(keys)?;
    wide_shapes[ord] = id;
    Ok(Some(id))
}

/// Promote a sequential wide slot to a cached shape on a later reference.
fn promote_seq_slot(shapes: &mut ShapeCache, slot: &mut SlotKeys) -> R<Option<u32>> {
    if let Some(id) = shapes.lookup(&slot.enc) {
        slot.cached = Some(id);
        return Ok(Some(id));
    }
    if !shapes.has_room(slot.enc.len()) {
        return Ok(None);
    }
    crate::decode::slot_materialize(slot)?;
    let id = shapes.intern_keys_cloned(&slot.keys)?;
    slot.cached = Some(id);
    Ok(Some(id))
}

/// Turn the fast-loop record definitions into dictionary frame state so the
/// general decoder can resolve references after a fallback.
fn apply_dict_slots(
    dict_dec: &mut DictDecFrame,
    slots: &SlotTable,
    mp: &[u8],
    wide_defs: &[usize],
    shapes: &mut ShapeCache,
) -> R<()> {
    let mut mask = slots.mask;
    while mask != 0 {
        let idx = mask.trailing_zeros() as usize;
        mask &= mask - 1;
        let id = unsafe { slots.shape[idx].assume_init() };
        if id >= WIDE_SHAPE && (id & WIDE_SLOT) != 0 {
            continue;
        }
        let shape_id = if id >= WIDE_SHAPE {
            let q = *wide_defs.get((id - WIDE_SHAPE) as usize).ok_or(E_REC)?;
            let (n, _, keys_start, _) = scan_keys(mp, mp.len(), q).ok_or(E_REC)?;
            let keys = parse_key_strings(mp, keys_start, n)?.ok_or(E_REC)?;
            shapes.intern_keys(keys)?
        } else {
            id
        };
        if idx < 32 {
            dict_dec.set_shared_override(idx, shape_id)?;
        } else {
            dict_dec.own[idx - 32] = Some(shape_id);
            dict_dec.own_mask |= 1u32 << (idx - 32);
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn define_record_fast(
    b: &[u8],
    keys: (usize, usize, usize, usize),
    id_byte: u8,
    mode: DecodeMode,
    shapes: &mut ShapeCache,
    seq_dec: &mut SeqDec,
    dict_dec: &mut DictDecFrame,
    slots: &mut SlotTable,
) -> R<Option<(u32, usize)>> {
    let (n, header_start, keys_start, q_end) = keys;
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
                dict_dec.own_mask |= 1u32 << (idx - 32);
            }
        }
    }
    slots.set(idx, shape_id, count as u32);
    Ok(Some((shape_id, count)))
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
    bin_refs: bool,
) -> R<Option<(u32, u32)>> {
    let idx = (token & 0x3f) as usize;
    if let Some((shape_id, count)) = slots.get(idx) {
        return Ok(Some((shape_id, count)));
    }
    let (shape_id, count) = match mode {
        DecodeMode::Normal => return Ok(None),
        DecodeMode::Sequential => {
            let slot = match seq_dec.slots[idx].as_mut() {
                Some(slot) => slot,
                None => return Ok(None),
            };
            let count = crate::decode::slot_count(slot);
            if count > MAX_PAYLOAD {
                return Err(E_TAPE);
            }
            if let Some(id) = slot.cached {
                if id >= WIDE_SHAPE {
                    if let Some(shape_id) = promote_seq_slot(shapes, slot)? {
                        slots.set(idx, shape_id, count as u32);
                        return Ok(Some((shape_id, count as u32)));
                    }
                    slots.set(idx, id, count as u32);
                    return Ok(Some((id, count as u32)));
                }
                if (id as usize) < shapes.shapes.len() {
                    slots.set(idx, id, count as u32);
                    return Ok(Some((id, count as u32)));
                }
            }
            (resolve_slot(shapes, slot)?, count)
        }
        DecodeMode::Dict => {
            // On a reloaded retry the shared table is overlaid with the old
            // keys for known ids and restored afterwards. Intern the keys into
            // the shape cache instead of handing out a slot cache reference:
            // shape keys survive restore with the old-key mapping, and the JS
            // slot cache is never poisoned with overlay keys.
            let wide_ok = bin_refs && !dict.reloaded;
            if idx < 32 {
                if !dict_dec.shared_override.is_empty() {
                    if let Some(&id) = dict_dec.shared_override.get(&idx) {
                        (id, 0)
                    } else if let Some(slot) = dict.shared.get_mut(idx) {
                        resolve_dict_record(shapes, slot, idx, wide_ok)?
                    } else if dict.reloaded {
                        return Ok(None);
                    } else {
                        return Err(E_NEED_SHARED);
                    }
                } else if let Some(slot) = dict.shared.get_mut(idx) {
                    resolve_dict_record(shapes, slot, idx, wide_ok)?
                } else if dict.reloaded {
                    return Ok(None);
                } else {
                    return Err(E_NEED_SHARED);
                }
            } else {
                match dict_dec.own[idx - 32] {
                    Some(id) => (id, 0),
                    None => return Ok(None),
                }
            }
        }
    };
    let count = if shape_id >= WIDE_SHAPE {
        count
    } else if count != 0 {
        count
    } else {
        shapes
            .shapes
            .get(shape_id as usize)
            .ok_or(E_REC)?
            .keys
            .len()
    };
    if shape_id as usize > MAX_PAYLOAD || count > MAX_PAYLOAD {
        return Err(E_TAPE);
    }
    slots.set(idx, shape_id, count as u32);
    Ok(Some((shape_id, count as u32)))
}

#[inline]
fn resolve_dict_record(
    shapes: &mut ShapeCache,
    slot: &mut SlotKeys,
    idx: usize,
    wide_ok: bool,
) -> R<(u32, usize)> {
    let count = crate::decode::slot_count(slot);
    if count > MAX_PAYLOAD {
        return Err(E_TAPE);
    }
    if wide_ok && slot.enc.len() > MAX_KEY_BYTES {
        return Ok((wide_slot_id(false, idx, 0), count));
    }
    if let Some(id) = slot.cached {
        if (id as usize) < shapes.shapes.len() && id < WIDE_SHAPE {
            return Ok((id, count));
        }
    }
    Ok((resolve_slot(shapes, slot)?, count))
}

/// Check whether the next `count` msgpack values are all scalar integers
/// represented by fixint, `0xcc`, `0xcd` or `0xce`. Returns the byte after the
/// last value, or `None` to let the ordinary fast path decode this record.
///
/// Safety: `src` must be valid for reads through `end`.
unsafe fn scan_scalar_record(
    src: *const u8,
    p: usize,
    end: usize,
    count: usize,
) -> R<Option<usize>> {
    let mut q = p;
    let mut n = count;
    while n > 0 {
        if q >= end {
            return Err(E_EOF);
        }
        let s = *src.add(q);
        match s {
            0x00..=0x3f | 0xe0..=0xff => q += 1,
            0xcc => {
                if end - q < 2 {
                    return Err(E_EOF);
                }
                q += 2;
            }
            0xcd => {
                if end - q < 3 {
                    return Err(E_EOF);
                }
                q += 3;
            }
            0xce => {
                if end - q < 5 {
                    return Err(E_EOF);
                }
                q += 5;
            }
            _ => return Ok(None),
        }
        n -= 1;
    }
    Ok(Some(q))
}

/// Safety: lane pointers are writable for the reservations made in
/// `decode_root`; every `from_raw_parts` slice below is bounded by `end`
/// (`need!` checks the length before taking it), and `mp` does not overlap
/// `b`, so appending to `b` never invalidates `src`.
#[allow(clippy::too_many_arguments)]
unsafe fn fast_loop<const LIMITED: bool>(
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
    w_cap: usize,
    f_cap: usize,
    s_cap: usize,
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
    // Start of the key array of every `WIDE_REC`, by ordinal, and its
    // promoted shape (or a marker that it stays wide).
    let mut wide_defs: Vec<usize> = Vec::new();
    let mut wide_shapes: Vec<u32> = Vec::new();

    macro_rules! emit {
        ($x:expr) => {{
            // Safety: callers reserve one word per input byte plus one in
            // `decode_root`, or up to the capped block reservation while this
            // `LIMITED` loop checks every write against it.
            if LIMITED && wi >= w_cap {
                return Err(E_ALLOC);
            }
            *w0.add(wi) = $x;
            wi += 1;
        }};
    }
    macro_rules! push_f {
        ($x:expr) => {{
            if LIMITED && fi >= f_cap {
                return Err(E_ALLOC);
            }
            *f0.add(fi) = $x;
            fi += 1;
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
                push_f!(v);
            }
        }};
    }
    // Read scalar tokens in the main dispatch after the token byte is consumed.
    macro_rules! scalar {
        ($s:expr) => {{
            let s: u8 = $s;
            match s {
                0xe0..=0xff => {
                    emit!(((s as i8 as i32 as u32) << 4) | INT);
                    true
                }
                0xcc => {
                    need!(1);
                    let v = *src.add(p) as u32;
                    emit!((v << 4) | INT);
                    p += 1;
                    true
                }
                0xcd => {
                    need!(2);
                    let v = be16(src, p) as u32;
                    emit!((v << 4) | INT);
                    p += 2;
                    true
                }
                0xce => {
                    need!(4);
                    let v = be32(src, p);
                    if v < (1 << 27) {
                        emit!((v << 4) | INT);
                    } else {
                        emit!(F64);
                        push_f!(v as f64);
                    }
                    p += 4;
                    true
                }
                0xc0 => {
                    emit!(NULL);
                    true
                }
                0xc2 => {
                    emit!(FALSE);
                    true
                }
                0xc3 => {
                    emit!(TRUE);
                    true
                }
                0xca => {
                    need!(4);
                    num!(f32::from_bits(be32(src, p)) as f64);
                    p += 4;
                    true
                }
                0xcb => {
                    need!(8);
                    num!(f64::from_bits(be64(src, p)));
                    p += 8;
                    true
                }
                _ => false,
            }
        }};
    }
    macro_rules! try_bin_array {
        ($n:expr) => {{
            let n: usize = $n;
            let mut ok = bin_refs && n > 0 && p < end && matches!(*src.add(p), 0xc4 | 0xc5 | 0xc6);
            if ok {
                let w_start = wi;
                emit!(word(TYPED, BIN_ARR));
                emit!(n as u32);
                let mut q = p;
                let mut total = 0usize;
                for _ in 0..n {
                    if q >= end {
                        ok = false;
                        break;
                    }
                    let t = *src.add(q);
                    q += 1;
                    let len = match t {
                        0xc4 => {
                            if end - q < 1 {
                                ok = false;
                                break;
                            }
                            let v = *src.add(q) as usize;
                            q += 1;
                            v
                        }
                        0xc5 => {
                            if end - q < 2 {
                                ok = false;
                                break;
                            }
                            let v = be16(src, q) as usize;
                            q += 2;
                            v
                        }
                        0xc6 => {
                            if end - q < 4 {
                                ok = false;
                                break;
                            }
                            let v = be32(src, q) as usize;
                            q += 4;
                            v
                        }
                        _ => {
                            ok = false;
                            break;
                        }
                    };
                    if len > MAX_PAYLOAD || len > end - q {
                        ok = false;
                        break;
                    }
                    total = match total.checked_add(len) {
                        Some(v) => v,
                        None => {
                            ok = false;
                            break;
                        }
                    };
                    emit!(len as u32);
                    // Safety: wasm32 offset of the payload inside `mp`,
                    // which outlives the tape for the JS reader.
                    emit!(src.add(q) as usize as u32);
                    q += len;
                }
                if ok && total == 0 {
                    ok = false;
                }
                if ok {
                    p = q;
                } else {
                    wi = w_start;
                }
            }
            ok
        }};
    }
    macro_rules! try_big_array {
        ($n:expr) => {{
            let n: usize = $n;
            let mut ok = false;
            if bin_refs && n > 0 && p < end {
                let first = *src.add(p);
                if first == 0xd3 {
                    let mut q = p;
                    let mut scan_ok = true;
                    for _ in 0..n {
                        if q >= end || *src.add(q) != 0xd3 || end - q < 9 {
                            scan_ok = false;
                            break;
                        }
                        q += 9;
                    }
                    if scan_ok {
                        emit!(word(TYPED, BIG_ARR));
                        emit!(n as u32);
                        // Safety: wasm32 offset of the first payload inside `mp`,
                        // which outlives the tape for the JS reader.
                        emit!(src.add(p + 1) as usize as u32);
                        p = q;
                        ok = true;
                    }
                } else if first == 0xcb || first < 0x80 || first >= 0xe0 || matches!(first, 0xcc..=0xce | 0xd0..=0xd2) {
                    // Leading non-64-bit integers, then a run of f64 tokens to
                    // the end of the array. The 64-bit integer tags stay on
                    // the general path so their exact values are preserved.
                    let mut q = p;
                    let mut ints = 0usize;
                    let mut scan_ok = true;
                    while ints < n {
                        if q >= end {
                            scan_ok = false;
                            break;
                        }
                        let t = *src.add(q);
                        let sz = match t {
                            0x00..=0x7f | 0xe0..=0xff => 1,
                            0xcc | 0xd0 => 2,
                            0xcd | 0xd1 => 3,
                            0xce => 5,
                            0xd2 => {
                                if end - q < 5 {
                                    scan_ok = false;
                                    break;
                                }
                                let v = be32(src, q + 1) as i32;
                                if v < -(1 << 27) || v >= (1 << 27) {
                                    scan_ok = false;
                                    break;
                                }
                                5
                            }
                            _ => break,
                        };
                        if end - q < sz {
                            scan_ok = false;
                            break;
                        }
                        q += sz;
                        ints += 1;
                    }
                    if scan_ok && n - ints >= 16 {
                        let mut r = q;
                        let mut floats_ok = true;
                        for _ in ints..n {
                            if end - r < 9 || *src.add(r) != 0xcb {
                                floats_ok = false;
                                break;
                            }
                            r += 9;
                        }
                        if floats_ok {
                            emit!(word(ARR, n));
                            let mut s2 = p;
                            for _ in 0..ints {
                                let t = *src.add(s2);
                                s2 += 1;
                                match t {
                                    0x00..=0x7f => emit!(((t as u32) << 4) | INT),
                                    0xe0..=0xff => {
                                        emit!((((t as i8 as i32) as u32) << 4) | INT)
                                    }
                                    0xcc => {
                                        emit!(((*src.add(s2) as u32) << 4) | INT);
                                        s2 += 1;
                                    }
                                    0xcd => {
                                        emit!(((be16(src, s2) as u32) << 4) | INT);
                                        s2 += 2;
                                    }
                                    0xce => {
                                        let v = be32(src, s2);
                                        if v < (1 << 27) {
                                            emit!((v << 4) | INT);
                                        } else {
                                            emit!(F64);
                                            push_f!(v as f64);
                                        }
                                        s2 += 4;
                                    }
                                    0xd0 => {
                                        emit!(((((*src.add(s2)) as i8 as i32) as u32) << 4) | INT);
                                        s2 += 1;
                                    }
                                    0xd1 => {
                                        emit!(((((be16(src, s2)) as i16 as i32) as u32) << 4) | INT);
                                        s2 += 2;
                                    }
                                    _ => {
                                        emit!(((be32(src, s2)) << 4) | INT);
                                        s2 += 4;
                                    }
                                }
                            }
                            let f_start = fi;
                            let mut s3 = q;
                            for _ in ints..n {
                                push_f!(f64::from_bits(be64(src, s3 + 1)));
                                s3 += 9;
                            }
                            emit!(word(TYPED, FLOAT_ARR));
                            emit!((n - ints) as u32);
                            emit!(f_start as u32);
                            p = r;
                            ok = true;
                        }
                    }
                }
            }
            ok
        }};
    }
    macro_rules! array_items {
        ($n:expr) => {{
            let mut rest: usize = $n;
            if bin_refs && rest >= 16 {
                let mut q = p;
                let mut run = 0usize;
                while run < rest && end - q >= 9 && *src.add(q) == 0xcb {
                    q += 9;
                    run += 1;
                }
                if run >= 16 {
                    let f_start = fi;
                    let mut s3 = p;
                    for _ in 0..run {
                        push_f!(f64::from_bits(be64(src, s3 + 1)));
                        s3 += 9;
                    }
                    emit!(word(TYPED, FLOAT_ARR));
                    emit!(run as u32);
                    emit!(f_start as u32);
                    p = q;
                    rest -= run;
                }
            }
            while rest > 0 && end - p >= 9 && *src.add(p) == 0xcb {
                num!(f64::from_bits(be64(src, p + 1)));
                p += 9;
                rest -= 1;
            }
            rest as u64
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
                if mode == DecodeMode::Dict {
                    apply_dict_slots(dict_dec, &slots, mp, &wide_defs, shapes)?;
                }
                return Ok(FastOutcome::Fallback {
                    p: snap.token_start,
                    left: snap.left,
                    slots: slots.to_options(mp, &wide_defs, shapes, mode)?,
                });
            }
            c.wi = wi;
            c.fi = fi;
            c.si = si;
            if mode == DecodeMode::Dict {
                apply_dict_slots(dict_dec, &slots, mp, &wide_defs, shapes)?;
            }
            return Ok(FastOutcome::Fallback {
                p: $token_start,
                left,
                slots: slots.to_options(mp, &wide_defs, shapes, mode)?,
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
    macro_rules! long_string_token {
        ($token_start:expr, $len:expr) => {{
            let l: usize = $len;
            if bin_refs && l >= 256 {
                need!(l);
                emit!(word(TYPED, LONG_STR));
                emit!(l as u32);
                // Safety: wasm32 offset of the UTF-8 bytes in the unpacked
                // msgpack buffer.
                emit!(src.add(p) as usize as u32);
                p += l;
            } else {
                string_token!($token_start, l);
            }
        }};
    }
    macro_rules! string_token {
        ($token_start:expr, $len:expr) => {
            string_token!($token_start, $len, {})
        };
        ($token_start:expr, $len:expr, $undo:block) => {{
            let l = $len;
            need!(l);
            if LIMITED && l > s_cap - si {
                return Err(E_ALLOC);
            }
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
                $undo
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
                if let Some(&FastFrame::Map {
                    expecting_key: true,
                    wide,
                    ..
                }) = frames.last()
                {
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
                        if wide {
                            num!(v as f64);
                            map_key_done(&mut frames)?;
                            left -= 1;
                            continue;
                        }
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
                        map_key_done(&mut frames)?;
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
                    if wide {
                        string_token!(token_start, len);
                        map_key_done(&mut frames)?;
                        left -= 1;
                        continue;
                    }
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
                    map_key_done(&mut frames)?;
                    continue;
                }
            }

            let mut add: u64 = 0;
            let mut new_map: Option<(usize, usize, usize, bool)> = None;

            if t & 0xe0 == 0xa0 {
                let l = (t & 31) as usize;
                string_token!(token_start, l);
            } else if t < 0x40 {
                emit!(((t as u32) << 4) | INT);
            } else if t < 0x80 {
                let found = match slots.get((t & 0x3f) as usize) {
                    Some(pair) => Some(pair),
                    None => resolve_record_fast(
                        t, mode, shapes, seq_dec, dict, dict_dec, &mut slots, bin_refs,
                    )?,
                };
                if let Some((mut shape_id, count)) = found {
                    if shape_id >= WIDE_SHAPE
                        && (shape_id & WIDE_SLOT) == 0
                        && matches!(mode, DecodeMode::Normal | DecodeMode::Dict)
                    {
                        let ord = (shape_id - WIDE_SHAPE) as usize;
                        if let Some(id) =
                            promote_wide(shapes, mp, &wide_defs, &mut wide_shapes, ord)?
                        {
                            shape_id = id;
                            slots.set((t & 0x3f) as usize, id, count);
                        }
                    }
                    let mut raw = false;
                    if bin_refs && shape_id < WIDE_SHAPE && count >= 16 {
                        if let Some(q) = scan_scalar_record(src, p, end, count as usize)? {
                            emit!(word(TYPED, SCALAR_REC));
                            emit!(shape_id);
                            // Safety: wasm32 offset of the record's scalar bytes
                            // in the unpacked msgpack buffer.
                            emit!(src.add(p) as usize as u32);
                            p = q;
                            raw = true;
                        }
                    }
                    if !raw {
                        emit!(word(OBJ, shape_id as usize));
                        add = count as u64;
                        if !map_active {
                            let mut rem = count as usize;
                            while rem > 0 {
                                if p >= end {
                                    return Err(E_EOF);
                                }
                                let s = *src.add(p);
                                p += 1;
                                if scalar!(s) {
                                    add -= 1;
                                    rem -= 1;
                                } else {
                                    p -= 1;
                                    break;
                                }
                            }
                        }
                    }
                } else {
                    emit!(((t as u32) << 4) | INT);
                }
            } else if scalar!(t) {
            } else {
                match t {
                    0x90..=0x9f => {
                        let n = (t & 15) as usize;
                        if n > MAX_PAYLOAD || n > end - p {
                            return Err(E_EOF);
                        }
                        if !try_bin_array!(n) && !try_big_array!(n) {
                            emit!(word(ARR, n));
                            add = array_items!(n);
                        }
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
                            DecodeMode::Normal | DecodeMode::Dict => {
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
                                let wide = bin_refs
                                    && n >= WIDE_INT_MIN
                                    && (n >= WIDE_TEXT_MIN
                                        || !matches!(*src.add(p), 0xa0..=0xbf | 0xd9..=0xdb));
                                if wide {
                                    emit!(word(TYPED, WIDE_MAP));
                                    emit!(n as u32);
                                    add = n as u64 * 2;
                                } else {
                                    emit!(0);
                                    add = n as u64;
                                }
                                new_map = Some((obj_pos, n, keybuf.len(), wide));
                            }
                        }
                    }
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
                        need!(len);
                        if len >= BIN_REF_MIN && bin_refs {
                            emit!(word(TYPED, BIN_REF));
                            emit!(len as u32);
                            // Safety: wasm32 offset of the payload inside `mp`,
                            // which outlives the tape for the JS reader.
                            emit!(src.add(p) as usize as u32);
                            p += len;
                        } else {
                            if len > MAX_PAYLOAD {
                                return Err(E_TAPE);
                            }
                            // Safety: `need!` above guarantees `p + len <= end`.
                            let data = std::slice::from_raw_parts(src.add(p), len);
                            append_b!(data, token_start);
                            p += len;
                            emit!(word(BIN, len));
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
                            push_f!(v as f64);
                        }
                    }
                    0xd9 => {
                        need!(1);
                        let l = *src.add(p) as usize;
                        p += 1;
                        long_string_token!(token_start, l);
                    }
                    0xda => {
                        need!(2);
                        let l = be16(src, p) as usize;
                        p += 2;
                        long_string_token!(token_start, l);
                    }
                    0xdb => {
                        need!(4);
                        let l = be32(src, p) as usize;
                        p += 4;
                        long_string_token!(token_start, l);
                    }
                    0xdc => {
                        need!(2);
                        let n = be16(src, p) as usize;
                        p += 2;
                        if n > MAX_PAYLOAD || n > end - p {
                            return Err(E_EOF);
                        }
                        if !try_bin_array!(n) && !try_big_array!(n) {
                            emit!(word(ARR, n));
                            add = array_items!(n);
                        }
                    }
                    0xdd => {
                        need!(4);
                        let n = be32(src, p) as usize;
                        p += 4;
                        if n > MAX_PAYLOAD || n > end - p {
                            return Err(E_EOF);
                        }
                        if !try_bin_array!(n) && !try_big_array!(n) {
                            emit!(word(ARR, n));
                            add = array_items!(n);
                        }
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
                        let keys = match scan_keys(mp, end, q) {
                            Some(keys) => keys,
                            None => fallback!(token_start),
                        };
                        let (n, header_start, keys_start, q_end) = keys;
                        let raw = &mp[header_start..q_end];
                        let known = shapes.lookup(raw).is_some();
                        let promote = !known
                            && bin_refs
                            && matches!(mode, DecodeMode::Normal | DecodeMode::Dict)
                            && shapes.has_room(raw.len())
                            && shapes.seen_wide_record(raw);
                        let mut handled = false;
                        if known || promote {
                            match define_record_fast(
                                mp, keys, id_byte, mode, shapes, seq_dec, dict_dec, &mut slots,
                            )? {
                                Some((shape_id, count)) => {
                                    p = q_end;
                                    emit!(word(OBJ, shape_id as usize));
                                    add = count as u64;
                                    handled = true;
                                }
                                None if known => fallback!(token_start),
                                None => {}
                            }
                        }
                        if !handled && bin_refs && mode == DecodeMode::Sequential {
                            let idx = (id_byte & 0x3f) as usize;
                            let (w_def, s_def) = (wi, si);
                            let enc = copy(&mp[header_start..q_end])?;
                            let enc_hash = crate::encode::enc_hash(&enc);
                            let gen = seq_dec.set_slot(
                                idx,
                                SlotKeys {
                                    keys: Vec::new(),
                                    enc,
                                    cached: None,
                                    enc_hash,
                                },
                            )?;
                            let wide_id = wide_slot_id(true, idx, gen);
                            if let Some(slot) = seq_dec.slots[idx].as_mut() {
                                slot.cached = Some(wide_id);
                            }
                            emit!(word(TYPED, WIDE_REC_SLOT));
                            emit!(n as u32);
                            emit!(wide_slot_word(idx, gen));
                            let mut kp = keys_start;
                            for _ in 0..n {
                                let l = key_len(src, &mut kp);
                                p = kp;
                                string_token!(token_start, l, {
                                    wi = w_def;
                                    si = s_def;
                                });
                                kp = p;
                            }
                            slots.set(idx, wide_id, n as u32);
                            p = q_end;
                            add = n as u64;
                        } else if !handled
                            && bin_refs
                            && matches!(mode, DecodeMode::Normal | DecodeMode::Dict)
                        {
                            let idx = (id_byte & 0x3f) as usize;
                            let (w_def, s_def) = (wi, si);
                            emit!(word(TYPED, WIDE_REC));
                            emit!(n as u32);
                            p = keys_start;
                            for _ in 0..n {
                                let l = key_len(src, &mut p);
                                string_token!(token_start, l, {
                                    wi = w_def;
                                    si = s_def;
                                });
                            }
                            reserve(&mut wide_defs, 1)?;
                            reserve(&mut wide_shapes, 1)?;
                            let id = WIDE_SHAPE | wide_defs.len() as u32;
                            wide_defs.push(q);
                            wide_shapes.push(WIDE_UNTRIED);
                            slots.set(idx, id, n as u32);
                            add = n as u64;
                        } else if !handled {
                            match define_record_fast(
                                mp, keys, id_byte, mode, shapes, seq_dec, dict_dec, &mut slots,
                            )? {
                                Some((shape_id, count)) => {
                                    p = q_end;
                                    emit!(word(OBJ, shape_id as usize));
                                    add = count as u64;
                                }
                                None => fallback!(token_start),
                            }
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
                        if !matches!(ty, 0x00 | 0x42 | 0x65 | 0x73 | 0x74 | 0x78)
                            && !(ty == 0xff && matches!(len, 4 | 8 | 12))
                        {
                            fallback!(token_start);
                        }
                        need!(len);
                        // Safety: `need!` above guarantees `p + len <= end`.
                        let data = std::slice::from_raw_parts(src.add(p), len);
                        p += len;
                        match ty {
                            0x00 => emit!(UNDEF),
                            0xff => {
                                // At least six input bytes, see the `f` bound above.
                                emit!(word(DATE, 0));
                                push_f!(date::decode_date(data));
                            }
                            0x42 => {
                                if len == 0 {
                                    return Err(E_EXT);
                                }
                                let canon = bigint::canonical(data);
                                if canon.len() > MAX_PAYLOAD {
                                    return Err(E_TAPE);
                                }
                                append_b!(canon, token_start);
                                emit!(word(BIGINT, canon.len()));
                            }
                            0x74 => {
                                if len == 0 {
                                    return Err(E_EXT);
                                }
                                append_b!(&data[1..], token_start);
                                emit!(word(TYPED, data[0] as usize));
                                emit!((len - 1) as u32);
                            }
                            0x73 => {
                                // Set: the following value must be an array.
                                need!(1);
                                let t = *src.add(p);
                                p += 1;
                                let n = match t {
                                    0x90..=0x9f => (t & 15) as usize,
                                    0xdc => {
                                        need!(2);
                                        p += 2;
                                        be16(src, p - 2) as usize
                                    }
                                    0xdd => {
                                        need!(4);
                                        p += 4;
                                        be32(src, p - 4) as usize
                                    }
                                    _ => return Err(E_EXT),
                                };
                                if n > MAX_PAYLOAD || n > end - p {
                                    return Err(E_EOF);
                                }
                                emit!(word(SET, n));
                                add = n as u64;
                            }
                            _ => {
                                emit!(word(EXT, ty as usize));
                                add = 1;
                            }
                        }
                    }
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
                if let Some((obj_pos, pairs, keys_start, wide)) = new_map {
                    reserve(&mut frames, 1)?;
                    frames.push(FastFrame::Map {
                        remaining: (pairs as u64) * 2,
                        expecting_key: true,
                        wide,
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
                        FastFrame::Values { .. } | FastFrame::Map { wide: true, .. } => {}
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
        if multi {
            seq_dec.note_root(c.roots)?;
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
