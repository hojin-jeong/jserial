//! Value tape ABI constants and codec state.
//!
//! Tape ABI (see also `abi.rs`):
//! * lanes: `w: u32[]`, `f: f64[]`, `s: utf8 bytes`, `b: bytes`
//! * word = payload << 4 | tag (4-bit tag, 28-bit count/index payload)
//! * `INT` payload is a signed 28-bit integer (`(w as i32) >> 4`)
//! * preorder: containers are followed by their children; `MAP` is followed
//!   by `2 * payload` nodes (key, value); `EXT` by exactly one payload node.
//! * `TYPED` (payload = type code) is followed by one raw u32 byte-length word
//!   (not a tagged node), then the bytes from `b`. JS-host `BIN_REF` (code
//!   0x200) instead has two raw u32 words (byte length, address in the unpacked
//!   msgpack buffer) and consumes no bytes from `b`.

use crate::error::{E_ALLOC, E_REC};
use crate::shape::ShapeCache;
use crate::util::hdr;
use std::collections::HashMap;

pub const T_MASK: u32 = 15;
pub const NULL: u32 = 0;
pub const FALSE: u32 = 1;
pub const TRUE: u32 = 2;
pub const UNDEF: u32 = 3;
pub const INT: u32 = 4;
pub const F64: u32 = 5;
pub const STR: u32 = 6;
pub const ARR: u32 = 7;
pub const OBJ: u32 = 8;
pub const BIN: u32 = 9;
pub const DATE: u32 = 10;
pub const BIGINT: u32 = 11;
pub const SET: u32 = 12;
pub const TYPED: u32 = 13;
pub const MAP: u32 = 14;
pub const EXT: u32 = 15;

pub const MAX_PAYLOAD: usize = 0x0fff_ffff;

/// TYPED code for a binary left in the unpacked msgpack buffer (JS host only).
pub const BIN_REF: usize = 0x200;
/// Shortest binary emitted as `BIN_REF`.
pub const BIN_REF_MIN: usize = 256;

#[inline]
pub fn word(tag: u32, payload: usize) -> u32 {
    ((payload as u32) << 4) | tag
}

#[inline]
pub fn payload(w: u32) -> usize {
    (w >> 4) as usize
}

#[inline]
pub fn int_payload(w: u32) -> i32 {
    (w as i32) >> 4
}

pub fn push_word(words: &mut Vec<u32>, w: u32) -> crate::error::R<()> {
    if words.try_reserve(1).is_err() {
        return Err(crate::error::E_ALLOC);
    }
    words.push(w);
    Ok(())
}

pub fn push_f64(f: &mut Vec<f64>, v: f64) -> crate::error::R<()> {
    if f.try_reserve(1).is_err() {
        return Err(crate::error::E_ALLOC);
    }
    f.push(v);
    Ok(())
}

pub fn extend_bytes(dst: &mut Vec<u8>, src: &[u8]) -> crate::error::R<()> {
    if dst.try_reserve(src.len()).is_err() {
        return Err(crate::error::E_ALLOC);
    }
    dst.extend_from_slice(src);
    Ok(())
}

/// Slot keys used by sequential and dictionary structures. These keep their
/// own copy of keys and the encoded keys array, so clearing the bounded shape
/// cache never invalidates a live stream or dictionary.
#[derive(Clone, Default)]
pub struct SlotKeys {
    pub keys: Vec<String>,
    pub enc: Vec<u8>,
    pub cached: Option<u32>,
}

#[derive(Clone)]
pub struct SeqEnc {
    pub slots: Vec<Option<SlotKeys>>,
    pub by_enc: HashMap<Vec<u8>, usize>,
    pub next: usize,
}

impl Default for SeqEnc {
    fn default() -> Self {
        Self {
            slots: (0..32).map(|_| None).collect(),
            by_enc: HashMap::new(),
            next: 0,
        }
    }
}

pub struct SeqDec {
    pub slots: Vec<Option<SlotKeys>>,
    undo: Vec<(usize, Option<SlotKeys>)>,
    undo_mask: u32,
}

impl Default for SeqDec {
    fn default() -> Self {
        Self {
            slots: (0..32).map(|_| None).collect(),
            undo: Vec::new(),
            undo_mask: 0,
        }
    }
}

impl SeqDec {
    #[inline]
    pub fn set_slot(&mut self, idx: usize, value: SlotKeys) -> crate::error::R<()> {
        if idx >= 32 || idx >= self.slots.len() {
            return Err(E_REC);
        }
        let bit = 1u32 << idx;
        if self.undo_mask & bit == 0 {
            if self.undo.try_reserve(1).is_err() {
                return Err(E_ALLOC);
            }
            let old = self.slots[idx].take();
            self.undo.push((idx, old));
            self.undo_mask |= bit;
        }
        self.slots[idx] = Some(value);
        Ok(())
    }

    #[inline]
    pub fn commit_undo(&mut self) {
        self.undo.clear();
        self.undo_mask = 0;
    }

    pub fn rollback_undo(&mut self) {
        while let Some((idx, old)) = self.undo.pop() {
            self.slots[idx] = old;
        }
        self.undo_mask = 0;
    }
}

pub struct DictEncFrame {
    pub slots: Vec<Option<SlotKeys>>,
    pub by_enc: HashMap<Vec<u8>, usize>,
    pub next: usize,
}

impl Default for DictEncFrame {
    fn default() -> Self {
        Self {
            slots: (0..32).map(|_| None).collect(),
            by_enc: HashMap::new(),
            next: 0,
        }
    }
}

pub struct DictDecFrame {
    /// Own record definitions (ids 0x60..0x7f) for the current frame.
    pub own: Vec<Option<u32>>,
    /// Temporary overrides for shared slots (ids 0x40..0x5f) defined inline.
    pub shared_override: HashMap<usize, u32>,
}

impl DictDecFrame {
    pub fn set_shared_override(&mut self, idx: usize, shape_id: u32) -> crate::error::R<()> {
        if self.shared_override.try_reserve(1).is_err() {
            return Err(E_ALLOC);
        }
        self.shared_override.insert(idx, shape_id);
        Ok(())
    }
}

impl Default for DictDecFrame {
    fn default() -> Self {
        Self {
            own: (0..32).map(|_| None).collect(),
            shared_override: HashMap::new(),
        }
    }
}

/// Persistent dictionary shared structures (up to 32).
#[derive(Default)]
pub struct DictState {
    pub shared: Vec<SlotKeys>,
    pub by_enc: HashMap<Vec<u8>, usize>,
    pub loaded: bool,
}

pub struct Codec {
    // Tape lanes
    pub w: Vec<u32>,
    pub f: Vec<f64>,
    pub s: Vec<u8>,
    pub b: Vec<u8>,
    /// True when the host reports every string in `s` is ASCII.
    pub ascii: bool,
    /// True when the host can read binary bytes from the unpacked msgpack
    /// buffer (the JS host; set once by `js_sync_addr`).
    pub bin_refs: bool,

    // Shapes
    pub shapes: ShapeCache,

    // Scratch buffers
    pub mp: Vec<u8>,
    /// Binary result buffer (jserial frames, raw blocks, structures files).
    pub out: Vec<u8>,
    /// Frame result slice inside `out`.
    pub out_start: usize,
    pub out_len: usize,
    /// JSON-text output buffer.
    pub json: Vec<u8>,
    /// Shape key JSON scratch.
    pub aux: Vec<u8>,

    // Sequential / dictionary / block state
    pub seq_enc: SeqEnc,
    pub seq_dec: SeqDec,
    pub dict: DictState,
    pub dict_enc: DictEncFrame,
    pub dict_dec: DictDecFrame,
    pub dict_changed: bool,
    /// Pending sequential msgpack bytes for BlockFrameStream.
    pub block: Vec<u8>,
    /// Decompressed block buffer; `block_len` is the valid prefix.
    pub block_mp: Vec<u8>,
    pub block_len: usize,
    pub block_pos: usize,
    /// Error from the tail of a partially decoded block (0 when clean).
    pub block_error: u32,
    /// Shapes referenced by the last batch-decoded block tape.
    pub block_shapes: Vec<u32>,
    /// Incoming BlockFrameStream bytes.
    pub recv: Vec<u8>,
    pub recv_pos: usize,
    /// Incoming FrameStream bytes.
    pub frame_recv: Vec<u8>,
    /// Read offset into `frame_recv` (frames consumed from the front).
    pub frame_pos: usize,
    /// Extension decoding kinds indexed by msgpack extension type:
    /// 0 unknown (raw payload), 1 write/read marker (fixext1 + child),
    /// 2 raw pack/unpack payload, 3 reject with E_UNSUPPORTED and
    /// subtype 0x100 | type. Built-in extension types ignore this table.
    pub ext_kinds: [u8; 256],

    // Last unsupported subtype (JS-only type) for unsupported-type errors
    pub subtype: u32,
}

impl Default for Codec {
    fn default() -> Self {
        Codec {
            w: Vec::new(),
            f: Vec::new(),
            s: Vec::new(),
            b: Vec::new(),
            ascii: true,
            bin_refs: false,
            shapes: ShapeCache::default(),
            mp: Vec::new(),
            out: Vec::new(),
            out_start: 0,
            out_len: 0,
            json: Vec::new(),
            aux: Vec::new(),
            seq_enc: SeqEnc::default(),
            seq_dec: SeqDec::default(),
            dict: DictState::default(),
            dict_enc: DictEncFrame::default(),
            dict_dec: DictDecFrame::default(),
            dict_changed: false,
            block: Vec::new(),
            block_mp: Vec::new(),
            block_len: 0,
            block_pos: 0,
            block_error: 0,
            block_shapes: Vec::new(),
            recv: Vec::new(),
            recv_pos: 0,
            frame_recv: Vec::new(),
            frame_pos: 0,
            ext_kinds: [0; 256],
            subtype: 0,
        }
    }
}

fn reset_vec<T>(v: &mut Vec<T>, max_cap: usize) {
    if v.capacity() > max_cap {
        *v = Vec::new();
    } else {
        v.clear();
    }
}

impl Codec {
    /// Reset all codec state for a pooled WASM instance, keeping modest
    /// capacities to avoid re-growing memory on the next stream.
    pub fn reset(&mut self) {
        const KEEP: usize = 4 * 1024 * 1024;
        reset_vec(&mut self.w, KEEP / 4);
        reset_vec(&mut self.f, KEEP / 8);
        reset_vec(&mut self.s, KEEP);
        reset_vec(&mut self.b, KEEP);
        self.ascii = true;
        self.shapes.clear();
        reset_vec(&mut self.mp, KEEP);
        reset_vec(&mut self.out, KEEP);
        self.out_start = 0;
        self.out_len = 0;
        reset_vec(&mut self.json, KEEP);
        reset_vec(&mut self.aux, KEEP);
        self.seq_enc = SeqEnc::default();
        self.seq_dec = SeqDec::default();
        self.dict = DictState::default();
        self.dict_enc = DictEncFrame::default();
        self.dict_dec = DictDecFrame::default();
        self.dict_changed = false;
        reset_vec(&mut self.block, KEEP);
        reset_vec(&mut self.block_mp, KEEP);
        self.block_len = 0;
        self.block_pos = 0;
        self.block_error = 0;
        self.block_shapes.clear();
        reset_vec(&mut self.recv, KEEP);
        self.recv_pos = 0;
        reset_vec(&mut self.frame_recv, KEEP);
        self.frame_pos = 0;
        self.subtype = 0;
    }

    pub fn clear_tape(&mut self) {
        self.w.clear();
        self.f.clear();
        self.s.clear();
        self.b.clear();
        self.ascii = true;
    }

    /// Drop the bounded shape cache. Live sequential/dictionary structures keep
    /// their own key copies and only lose their cached shape ids.
    pub fn clear_shapes(&mut self) {
        self.shapes.clear();
        for slot in self.seq_enc.slots.iter_mut().flatten() {
            slot.cached = None;
        }
        for slot in self.seq_dec.slots.iter_mut().flatten() {
            slot.cached = None;
        }
        for slot in self.dict.shared.iter_mut() {
            slot.cached = None;
        }
        for slot in self.dict_enc.slots.iter_mut().flatten() {
            slot.cached = None;
        }
    }

    /// Reserve `aux` for any shape-key JSON so JS shape lookups cannot grow
    /// WASM memory after decode hands out binary views.
    pub fn ensure_aux(&mut self) -> crate::error::R<()> {
        let need = self.shapes.max_json_keys;
        if self.aux.capacity() < need {
            self.aux.clear();
            if self.aux.try_reserve(need).is_err() {
                return Err(crate::error::E_ALLOC);
            }
        }
        Ok(())
    }

    pub fn shape_limit_note(&mut self) -> u32 {
        self.shapes.mark_over();
        if self.shapes.over {
            crate::error::FLAG_SHAPES_OVER
        } else {
            0
        }
    }

    /// Intern keys into the bounded cache, returning an id (existing or new).
    pub fn intern_keys(&mut self, keys: Vec<String>) -> crate::error::R<u32> {
        self.shapes.intern_keys(keys)
    }

    /// Resolve a slot's cached shape id, interning its keys again if the cache
    /// was cleared since the slot was created.
    pub fn slot_shape(
        &mut self,
        keys: &[String],
        enc: &[u8],
        cached: &mut Option<u32>,
    ) -> crate::error::R<u32> {
        if let Some(id) = *cached {
            if (id as usize) < self.shapes.shapes.len() {
                return Ok(id);
            }
            *cached = None;
        }
        let id = if let Some(&id) = self.shapes.by_enc.get(enc) {
            id
        } else {
            self.shapes.intern_keys_cloned(keys)?
        };
        *cached = Some(id);
        Ok(id)
    }
}

/// Build a msgpack array header for `n` items (used for record key arrays).
pub fn keys_array_header(n: usize) -> [u8; 5] {
    let mut v = Vec::with_capacity(5);
    hdr(&mut v, n, 0x90, 16, 0, 0xdc);
    let mut out = [0u8; 5];
    let len = v.len();
    out[..len].copy_from_slice(&v);
    out
}
