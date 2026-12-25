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
//!   msgpack buffer) and consumes no bytes from `b`. JS-host `STR_BYTES` (code
//!   0x204) has one raw u32 word (byte length) and consumes that many bytes from
//!   `s` instead of `b`.

use crate::error::{E_REC, R};
use crate::shape::ShapeCache;
use crate::util::reserve;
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
/// JS host writer only: a string already encoded in the utf8 lane. The
/// following raw u32 word is its byte length; it consumes that many bytes from
/// `s` instead of `b`.
pub const STR_BYTES: usize = 0x204;
/// JS-host writer only: a binary payload written directly into the encoder
/// output. The following raw u32 word is its byte length; it consumes no lane
/// bytes. The encoder records a hole descriptor in `aux` for the host to fill.
pub const BIN_HOST: usize = 0x205;
/// JS host only: a normal-mode map whose keys stay on the tape. The word is
/// followed by the pair count, then key (`STR`, `INT` or `F64`) and value of
/// each pair.
pub const WIDE_MAP: usize = 0x201;
/// JS host only: an array whose elements are all non-empty msgpack binary
/// values left in the unpacked buffer. The word is followed by one raw count
/// word, then `count` pairs of raw `(length, byte offset)` words.
pub const BIN_ARR: usize = 0x206;
/// JS host only: an array of signed 64-bit msgpack integers (`0xd3`) left in
/// the unpacked buffer. The word is followed by one raw count word and one raw
/// word pointing at the first 8-byte payload; values are 9 bytes apart.
pub const BIG_ARR: usize = 0x207;
/// JS host only: a cached record whose fields are all scalar integers left in
/// the unpacked msgpack buffer. The word is followed by raw shape-id and byte
/// offset words; field values use fixint, `0xcc`, `0xcd` or `0xce` tokens.
pub const SCALAR_REC: usize = 0x208;
/// JS host only: a long UTF-8 string left in the unpacked msgpack buffer. The
/// word is followed by raw byte-length and byte-offset words.
pub const LONG_STR: usize = 0x209;
/// JS host only: fewest pairs emitted as `WIDE_MAP`. A map whose first key is
/// not a string uses `WIDE_INT_MIN`; one whose first key is a string waits for
/// `WIDE_TEXT_MIN`, because below that point a cached shape is cheaper than
/// repeating text keys on the tape.
pub const WIDE_TEXT_MIN: usize = 8192;
pub const WIDE_INT_MIN: usize = 32;
/// JS host only: a record definition too large for the shape cache. The word is
/// followed by the key count, one `STR` per key, then the values. Later uses in
/// the frame are `OBJ` words with payload `WIDE_SHAPE | ordinal`.
pub const WIDE_REC: usize = 0x202;
/// JS host only: a wide record bound to a stable record slot (sequential and
/// dictionary shared structures). The word is followed by the key count, one
/// raw slot word, one `STR` per key, then the values. The slot word carries
/// the 6-bit slot index and a 19-bit key generation (`slot | gen << 6`).
/// Later uses are `OBJ` words with payload from `wide_slot_id`; the host
/// caches keys per namespace/slot/generation so it can refresh stale keys.
pub const WIDE_REC_SLOT: usize = 0x203;
/// Payload flag marking a slot-bound wide record from a frame-local `WIDE_REC`.
pub const WIDE_SLOT: u32 = 1 << 26;
/// Payload flag distinguishing a sequential slot from a dictionary slot.
pub const WIDE_SEQ: u32 = 1 << 25;
/// Shift and mask of the key generation packed into wide slot references and
/// `WIDE_REC_SLOT` raw slot words.
pub const WIDE_GEN_SHIFT: u32 = 6;
pub const WIDE_GEN_MASK: u32 = 0x0007_ffff;
/// Payloads at or above this value in an `OBJ` word are wide-record references;
/// shape ids stay below it (see `shape::ShapeCache::intern_keys`).
pub const WIDE_SHAPE: u32 = 1 << 27;
/// Shortest binary emitted as `BIN_REF`. An empty binary stays in `b` so
/// its token still fits the one-word-per-input-byte tape bound.
pub const BIN_REF_MIN: usize = 1;

/// `OBJ` payload for a reference to a wide record slot.
#[inline]
pub fn wide_slot_id(seq: bool, slot: usize, gen: u32) -> u32 {
    WIDE_SHAPE
        | WIDE_SLOT
        | if seq { WIDE_SEQ } else { 0 }
        | ((gen & WIDE_GEN_MASK) << WIDE_GEN_SHIFT)
        | (slot as u32 & 63)
}

/// Raw slot word following `TYPED WIDE_REC_SLOT`.
#[inline]
pub fn wide_slot_word(slot: usize, gen: u32) -> u32 {
    (slot as u32 & 63) | ((gen & WIDE_GEN_MASK) << WIDE_GEN_SHIFT)
}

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
    reserve(words, 1)?;
    words.push(w);
    Ok(())
}

pub fn push_f64(f: &mut Vec<f64>, v: f64) -> crate::error::R<()> {
    reserve(f, 1)?;
    f.push(v);
    Ok(())
}

pub fn extend_bytes(dst: &mut Vec<u8>, src: &[u8]) -> crate::error::R<()> {
    reserve(dst, src.len())?;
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
    /// Per-slot key generation, advanced whenever a slot's keys change.
    pub gens: [u32; 64],
    undo: Vec<(usize, Option<SlotKeys>, u32)>,
    /// Completed root index and undo length after it, only for roots that
    /// changed sequential slots. Used to drop unread roots in a block.
    root_undo: Vec<(u32, usize)>,
}

impl Default for SeqDec {
    fn default() -> Self {
        Self {
            slots: (0..64).map(|_| None).collect(),
            gens: [0; 64],
            undo: Vec::new(),
            root_undo: Vec::new(),
        }
    }
}

impl SeqDec {
    /// Install slot keys and return the new key generation for this slot.
    #[inline]
    pub fn set_slot(&mut self, idx: usize, value: SlotKeys) -> crate::error::R<u32> {
        if idx >= 64 || idx >= self.slots.len() {
            return Err(E_REC);
        }
        reserve(&mut self.undo, 1)?;
        let old = self.slots[idx].take();
        let old_gen = self.gens[idx];
        self.undo.push((idx, old, old_gen));
        self.slots[idx] = Some(value);
        self.gens[idx] = self.gens[idx].wrapping_add(1);
        Ok(self.gens[idx])
    }

    #[inline]
    pub fn undo_len(&self) -> usize {
        self.undo.len()
    }

    /// Record a root boundary when sequential slots changed while decoding it.
    #[inline]
    pub fn note_root(&mut self, root: u32) -> crate::error::R<()> {
        let len = self.undo.len();
        let last = self.root_undo.last().map_or(0, |&(_, after)| after);
        if len != last {
            reserve(&mut self.root_undo, 1)?;
            self.root_undo.push((root, len));
        }
        Ok(())
    }

    #[inline]
    pub fn clear_block_undo(&mut self) {
        self.root_undo.clear();
    }

    /// Drop slot changes made by roots after `failed_root` in the current block.
    pub fn abort_after_root(&mut self, failed_root: u32) {
        let mut keep = 0;
        while let Some(&(root, after)) = self.root_undo.last() {
            if root > failed_root {
                self.root_undo.pop();
            } else {
                keep = after;
                break;
            }
        }
        while self.undo.len() > keep {
            let (idx, old, old_gen) = self.undo.pop().unwrap();
            self.slots[idx] = old;
            self.gens[idx] = old_gen;
        }
        self.commit_undo();
        self.clear_block_undo();
    }

    #[inline]
    pub fn commit_undo(&mut self) {
        self.undo.clear();
    }

    pub fn rollback_undo(&mut self) {
        self.rollback_undo_to(0);
    }

    pub fn rollback_undo_to(&mut self, mark: usize) {
        while self.undo.len() > mark {
            let (idx, old, old_gen) = self.undo.pop().unwrap();
            self.slots[idx] = old;
            self.gens[idx] = old_gen;
        }
    }
}

pub struct DictEncFrame {
    pub slots: Vec<Option<SlotKeys>>,
    pub next: usize,
}

impl Default for DictEncFrame {
    fn default() -> Self {
        Self {
            slots: (0..32).map(|_| None).collect(),
            next: 0,
        }
    }
}

pub struct DictDecFrame {
    /// Own record definitions (ids 0x60..0x7f) for the current frame.
    pub own: Vec<Option<u32>>,
    /// Bit `i` is set when `own[i]` was written during this frame.
    pub own_mask: u32,
    /// Temporary overrides for shared slots (ids 0x40..0x5f) defined inline.
    pub shared_override: HashMap<usize, u32>,
}

impl DictDecFrame {
    pub fn set_shared_override(&mut self, idx: usize, shape_id: u32) -> crate::error::R<()> {
        reserve(&mut self.shared_override, 1)?;
        self.shared_override.insert(idx, shape_id);
        Ok(())
    }
}

impl Default for DictDecFrame {
    fn default() -> Self {
        Self {
            own: (0..32).map(|_| None).collect(),
            own_mask: 0,
            shared_override: HashMap::new(),
        }
    }
}

/// Persistent dictionary shared structures (up to 32).
#[derive(Default)]
pub struct DictState {
    pub shared: Vec<SlotKeys>,
    pub by_enc: HashMap<Vec<u8>, usize>,
    /// The table before the last load. See `DictState::overlay`.
    pub previous: Vec<SlotKeys>,
    /// The host reloaded the structures for the current frame, so ids that are
    /// still unknown are plain integers. Otherwise they ask for a reload: another
    /// instance may have added structures.
    pub reloaded: bool,
    /// Parallel to `shared`: generation of each slot's keys, changed on load
    /// and when a writer appends a shared structure.
    gens: Vec<u32>,
    next_gen: u32,
}

impl DictState {
    /// Give every shared slot a generation, assigning fresh ones to slots the
    /// writer appended since the last decode. Keeps `gens` aligned with `shared`.
    pub fn sync_gens(&mut self) -> R<()> {
        if self.gens.len() > self.shared.len() {
            self.gens.truncate(self.shared.len());
        }
        let add = self.shared.len() - self.gens.len();
        if add > 0 {
            reserve(&mut self.gens, add)?;
            for _ in 0..add {
                self.next_gen = self.next_gen.wrapping_add(1);
                self.gens.push(self.next_gen);
            }
        }
        Ok(())
    }

    /// Reset generations for a newly loaded table. All slots share the new
    /// table generation; stale host caches have a different slot generation.
    pub fn reset_gens(&mut self, n: usize) -> R<()> {
        reserve(&mut self.gens, n)?;
        self.next_gen = self.next_gen.wrapping_add(1);
        let gen = self.next_gen;
        self.gens.clear();
        for _ in 0..n {
            self.gens.push(gen);
        }
        Ok(())
    }

    #[inline]
    pub fn slot_gen(&self, idx: usize) -> u32 {
        self.gens.get(idx).copied().unwrap_or(0)
    }

    /// Decode one frame with `shared` as loaded from the host, except that ids
    /// known before the load keep their old keys. msgpackr does the same, which
    /// matters when writers overwrote each other's structures.
    /// `restore` with the returned length puts the loaded table back.
    pub fn overlay(&mut self) -> R<usize> {
        let loaded = self.shared.len();
        let known = self.previous.len().min(loaded);
        reserve(&mut self.shared, self.previous.len() - known)?;
        self.shared.extend(self.previous.drain(known..));
        self.swap_known();
        Ok(loaded)
    }

    pub fn restore(&mut self, loaded: usize) {
        self.shared.truncate(loaded);
        self.swap_known();
        self.previous.clear();
    }

    /// Drop shared structures appended after `len` when an encode fails, so
    /// ids added in memory are never emitted without being saved.
    pub fn truncate_shared(&mut self, len: usize) {
        if self.shared.len() <= len {
            return;
        }
        self.shared.truncate(len);
        self.by_enc.retain(|_, idx| *idx < len);
    }

    fn swap_known(&mut self) {
        for (slot, old) in self.shared.iter_mut().zip(self.previous.iter_mut()) {
            std::mem::swap(slot, old);
        }
    }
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
        // LZ4 overwrites `mp`/`out` up to their used length before anyone reads
        // them, so keep them initialized to avoid zero-filling on the first
        // decode or compression after a pooled reset.
        if self.mp.capacity() > KEEP {
            self.mp = Vec::new();
        }
        if self.out.capacity() > KEEP {
            self.out = Vec::new();
        }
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
        // Slots from the table replaced by `dict_load_frame` are swapped back in
        // by `DictState::overlay`; shape ids from before the clear are not valid.
        for slot in self.dict.previous.iter_mut() {
            slot.cached = None;
        }
        for slot in self.dict_enc.slots.iter_mut().flatten() {
            slot.cached = None;
        }
        for slot in self.dict_dec.own.iter_mut() {
            *slot = None;
        }
        self.dict_dec.own_mask = 0;
        self.dict_dec.shared_override.clear();
    }

    /// Reserve `aux` for any shape-key JSON so JS shape lookups cannot grow
    /// WASM memory after decode hands out binary views.
    pub fn ensure_aux(&mut self) -> crate::error::R<()> {
        let need = self.shapes.max_json_keys;
        if self.aux.capacity() < need {
            self.aux.clear();
            reserve(&mut self.aux, need)?;
        }
        Ok(())
    }

    /// Intern keys into the bounded cache, returning an id (existing or new).
    pub fn intern_keys(&mut self, keys: Vec<String>) -> crate::error::R<u32> {
        self.shapes.intern_keys(keys)
    }
}
