//! Value tape ABI constants and codec state.
//!
//! Tape ABI (see also `abi.rs`):
//! * lanes: `w: u32[]`, `f: f64[]`, `s: utf8 bytes`, `b: bytes`
//! * word = payload << 4 | tag (4-bit tag, 28-bit count/index payload)
//! * `INT` payload is a signed 28-bit integer (`(w as i32) >> 4`)
//! * preorder: containers are followed by their children; `MAP` is followed
//!   by `2 * payload` nodes (key, value); `EXT` by exactly one payload node.
//! * `TYPED` (payload = type code) is followed by one raw u32 byte-length word
//!   (not a tagged node), then the bytes from `b`.

use crate::shape::{ShapeCache, MAX_SHAPES};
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
}

impl Default for SeqDec {
    fn default() -> Self {
        Self {
            slots: (0..32).map(|_| None).collect(),
        }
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
    /// Decompressed block currently being decoded.
    pub block_mp: Vec<u8>,
    pub block_pos: usize,
    /// Incoming BlockFrameStream bytes.
    pub recv: Vec<u8>,
    pub recv_pos: usize,

    // Last unsupported subtype (JS-only type) for JSON-text errors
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
            block_pos: 0,
            recv: Vec::new(),
            recv_pos: 0,
            subtype: 0,
        }
    }
}

impl Codec {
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

    pub fn shape_limit_note(&mut self) -> u32 {
        self.shapes.mark_over();
        if self.shapes.over {
            crate::error::FLAG_SHAPES_OVER
        } else {
            0
        }
    }

    /// Intern keys into the bounded cache, returning an id (existing or new).
    pub fn intern_keys(&mut self, keys: &[String]) -> crate::error::R<u32> {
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
            self.shapes.intern_keys(keys)?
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

pub const _MAX_SHAPES_UNUSED: usize = MAX_SHAPES;
