//! C ABI exported by the single WASM module (also callable from native tests).
//!
//! # Tape ABI
//!
//! A value is a forest in four lanes owned by the WASM instance:
//! * words: `u32` lane; `word = payload << 4 | tag` (4-bit tag, 28-bit payload).
//! * f64: `f64` lane (numbers that do not fit INT, DATE milliseconds).
//! * utf8: concatenated UTF-8 bytes for STR.
//! * bytes: binary / BigInt / typed-array data.
//!
//! Tags and preorder children:
//! * 0 NULL
//! * 1 FALSE
//! * 2 TRUE
//! * 3 UNDEF
//! * 4 INT: signed 28-bit value in payload (`(word as i32) >> 4`)
//! * 5 F64: consumes one f64
//! * 6 STR: payload is UTF-16 code units; consumes UTF-8 bytes from `utf8`
//! * 7 ARR: payload is element count; followed by that many nodes
//! * 8 OBJ: payload is shape id (`js_shape`/`js_shape_keys`), or
//!   `WIDE_SHAPE | ordinal` for a frame-local `WIDE_REC`, or
//!   `WIDE_SHAPE | WIDE_SLOT | [WIDE_SEQ] | gen << 6 | slot` for a wide slot;
//!   followed by value nodes in key order (the shape's keys, or the matching
//!   wide record keys). `WIDE_SEQ` selects the sequential namespace (slots
//!   0..63) from the dictionary shared namespace (slots 0..31); gen is the
//!   19-bit key generation of that slot.
//! * 9 BIN: payload is byte length; consumes bytes from `bytes`
//! * 10 DATE: consumes one f64 (milliseconds since epoch, NaN = invalid Date)
//! * 11 BIGINT: payload is byte length of big-endian two's-complement bytes;
//!   values in [-2^63, 2^63) use 8 bytes, [2^63, 2^64) use 9 bytes with a
//!   leading zero, and larger values use minimal bytes; consumes bytes from
//!   `bytes` (at least one byte)
//! * 12 SET: payload is element count; followed by that many value nodes
//! * 13 TYPED: payload is msgpackr typed-array code (0..10,16,17), an
//!   extension code (0x100 | type), or a JS-host code; followed by one raw,
//!   untagged `u32` word. It consumes `bytes` from the lane unless noted:
//!   - 0x200 BIN_REF: a binary left in the unpacked msgpack buffer; the raw
//!     word is its byte length and one more raw `u32` word follows with its
//!     linear-memory address. Consumes no lane bytes.
//!   - 0x201 WIDE_MAP: the raw word is the pair count; followed by `2 * count`
//!     key and value nodes (keys are `STR`, `INT` or `F64`). The `TYPED` node
//!     itself consumes no bytes; the following nodes use their lanes normally.
//!   - 0x202 WIDE_REC: the raw word is the key count; followed by that many
//!     plain `STR` key nodes and then that many value nodes. Key strings
//!     consume `s` like any `STR` node; the `TYPED` node itself consumes no
//!     bytes. Later references to the record are `OBJ` nodes with payload
//!     `WIDE_SHAPE | ordinal`, where the ordinal counts `WIDE_REC` nodes in
//!     tape order.
//!   - 0x203 WIDE_REC_SLOT: two raw words (key count, raw slot word), then key
//!     `STR` nodes and values as for `WIDE_REC`. The slot word packs
//!     `slot | gen << 6` (6-bit slot, 19-bit key generation). Later references
//!     are `OBJ` nodes with payload from `wide_slot_id`; the host caches keys
//!     per namespace, slot and generation, so a changed slot or unread
//!     definition refreshes them through `js_seq_keys`/`js_dict_keys`.
//!   - 0x204 STR_BYTES (JS-host writer only): the raw word is the UTF-8 byte
//!     length; it consumes that many bytes from `s` instead of `b` and
//!     encodes a msgpack str without scanning the string for its end.
//!   - 0x205 BIN_ROOMY (JS-host writer only): the raw word is the binary byte
//!     length; it consumes `BIN_ROOM` unused bytes and then that many bytes
//!     from `bytes`. When one ends the lane and the host announces it with
//!     `js_tape_tail(len)`, the encoder can build its output around it.
//!   - 0x20a BIN_LONG (JS-host writer only): the raw word is the binary byte
//!     length; it consumes that many bytes from `bytes` and encodes a msgpack
//!     bin, allowing lengths above `0x0fffffff`.
//! * 14 MAP: payload is pair count; followed by `2 * count` nodes key,value
//! * 15 EXT: payload is extension type; followed by exactly one value node
//!   (Set/Error/RegExp/custom extension payload; write extensions encode as
//!   `d4 type 00` + packed child value)
//!
//! Counts above 0x0fffffff are rejected, never wrapped.
//!
//! # Instance state and functions
//!
//! One WASM instance owns one `Codec` (shape cache, dictionary state,
//! sequential structures, block buffers). JS creates one instance per
//! JsonSerializer and per BlockFrameStream; Go/Rust create one per codec.
//!
//! All status returns put an error code in the low bits (0 = success); the
//! high bit `FLAG_SHAPES_OVER` (0x80000000) may be set on a successful call
//! when the shape cache crossed its limit. After consuming the tape/result,
//! the host clears its shape/constructor caches and calls `js_shapes_clear`.
//!
//! Memory:
//! * `js_alloc(size) -> ptr`, `js_free(ptr, size)`; `walloc`/`wfree` are the
//!   same 8-byte-aligned allocator retained for `jserial/lz4`.
//! * `js_tape_prepare(w,f,s,b)` clears all lanes and reserves capacity.
//! * `js_tape_commit(w,f,s,b,ascii)` sets lane lengths and the ASCII hint.
//! * `js_sync(out_ptr)` writes 18 u32s (72 bytes):
//!   `[0..3]` words ptr,len,cap; `[3..6]` f64 ptr,len,cap;
//!   `[6..9]` utf8 ptr,len,cap; `[9..12]` bytes ptr,len,cap;
//!   `[12]` out ptr, `[13]` out len; `[14]` json ptr, `[15]` json len;
//!   `[16]` aux ptr, `[17]` aux len. Pointers are byte offsets into linear
//!   memory; lane len/cap are elements for words/f64 and bytes for utf8/bytes.
//!   Call after every call that can allocate or change results; memory growth
//!   detaches JS ArrayBuffers, so hosts must re-read pointers from memory.
//! * `js_sync_addr() -> ptr`: optional fixed 72-byte sync block. Once a host
//!   asks for it, decode/stream-read exports (`js_decode`, `js_decode_with_dict`,
//!   `js_frame_next`, `js_frame_next_raw`, `js_block_next_batch`) update it
//!   before returning, so the host can read lengths without a second `js_sync`
//!   call. `js_sync(out_ptr)` still works. Asking for it also marks the JS
//!   host, which enables JS-host tape tokens (`BIN_REF`, `BIN_ARR`, `BIG_ARR`,
//!   `SCALAR_REC`, `LONG_STR` and wide maps/records 0x201..0x203) in tape
//!   exports consumed by JS; internal JSON and dictionary-load decoders keep
//!   them disabled. Go and native Rust never ask for it.
//! * `js_shapes_clear()` drops the shape cache (live sequential/dictionary
//!   structures keep their key copies and re-intern cached ids lazily).
//! * `js_subtype() -> u32`.
//!
//! Shapes:
//! * `js_shape(ptr, len) -> id`: JSON UTF-8 array of key strings; returns
//!   `0xffffffff` on error.
//! * `js_shape_keys(id) -> len`: writes JSON key array to `aux`; returns
//!   `0xffffffff` if the id is not in the cache.
//! * `js_dict_keys(slot) -> len`: writes the loaded shared structure's key
//!   array as JSON to `aux`; returns `0xffffffff` when the slot is missing.
//! * `js_seq_keys(slot) -> len`: writes a sequential decoder slot's key array
//!   as JSON to `aux`; returns `0xffffffff` when the slot is missing.
//!
//! Values:
//! * `js_ext_set(ptr, 256) -> status` sets the extension decoding kind per
//!   msgpack extension type: 0 unknown, 1 write/read marker (fixext1 plus
//!   child value), 2 raw pack/unpack payload, 3 reject with E_UNSUPPORTED and
//!   `js_subtype()` = `0x100 | type` without reading a child value. Built-in
//!   types (undefined, BigInt, Date, Set, typed arrays, RegExp, Error) ignore
//!   the table. Hosts without extension callbacks set every kind to 3.
//! * `js_encode() -> status`: tape -> jserial frame in `out` (normal records).
//!   It can grow the bytes lane or free large lanes, so the host reads the lane
//!   pointers again afterwards.
//! * `js_decode(ptr, len) -> status`: jserial frame -> tape; a custom extension
//!   with kind 3 returns E_UNSUPPORTED and `js_subtype()` = `0x100 | type`.
//! * `js_encode_json(ptr, len) -> status`: JSON text -> jserial frame in `out`.
//! * `js_decode_json(ptr, len) -> status`: jserial frame -> JSON text in `json`;
//!   JS-only types return E_UNSUPPORTED and `js_subtype()`:
//!   `0..17` typed-array code, `0x100 | ext_type` for other extensions
//!   (0x178 RegExp, 0x165 Error, 0x100 | custom type).
//!   JSON conventions: Date -> ISO string or null, BigInt -> integer literal,
//!   Set -> array, binary/Uint8Array(code 1) -> base64 string, undefined
//!   dropped in objects / null in arrays/root, non-finite numbers -> null.
//! * `js_encode_with_dict() -> status`, `js_dict_changed()`,
//!   `js_dict_save() -> status` (shared structures frame in `out`),
//!   `js_dict_load(ptr, len) -> status`, `js_decode_with_dict(ptr, len,
//!   reloaded) -> status`. E_NEED_SHARED reports a shared id the instance does
//!   not know; the host loads the structures and retries once with
//!   `reloaded = 1`. On that retry, ids known before the load keep their old
//!   keys and only still-unknown ids decode as plain integers, matching
//!   msgpackr when writers exchange structures.
//! * `js_seq_pack() -> status` (sequential encode appended to pending block;
//!   `js_seq_pending() -> len`), `js_seq_flush() -> status` (raw block frame
//!   `[u32 LE decompressed][u32 LE compressed][LZ4]` in `out`),
//!   `js_seq_take_raw() -> status` (pending msgpack bytes in `out`),
//!   `js_seq_append_raw(ptr, len) -> status` (append msgpack bytes),
//! * `js_block_reserve(len) -> ptr` reserves `len` more receive bytes and
//!   returns their offset (0 on allocation failure). The host writes there and
//!   calls `js_block_commit(len)`; reserved bytes are not part of the receive
//!   buffer and are invisible to decoding until that commit, and a host that
//!   skips the commit leaves the buffered block unchanged.
//!   `js_block_next_batch() -> result` decodes the block into tape.
//! * `js_block_abort(consumed)`: the host failed while reading value `consumed`
//!   of the current batch; drop sequential slot changes from roots after it.
//! * `js_block_need() -> n`: additional input bytes the block decoder needs
//!   before it can make progress (rest of the 8-byte header, then rest of the
//!   current block or skipped payload, following its 64 MiB limit and header
//!   skip rules); 0 when a complete block is already buffered. Allocates
//!   nothing and does not consume input.
//! * `js_frame_reserve(len) -> ptr` reserves `len` more receive bytes and
//!   returns their address (0 on allocation failure); the host writes the bytes
//!   there and calls `js_frame_commit(len)`. `js_frame_next(max) -> result` /
//!   `js_frame_next_raw(max) -> result` return 0 = need more, 2 = too large,
//!   1 = value/raw frame (raw bytes in `out`), or `0x100 | error`
//!   (FLAG_SHAPES_OVER may be OR'd with 1). `js_frame_pending() -> len`
//!   reports bytes buffered in an incomplete frame.

use crate::decode::DecodeMode;
use crate::encode::EncodeMode;
use crate::error::*;
use crate::frame;
use crate::tape::Codec;
use crate::util::reserve;

const FLAG_DICT_CHANGED: u32 = 0x2000_0000;
const FLAG_ERROR_MASK: u32 = 0x0000_ffff;

static mut CODEC: Option<Codec> = None;

#[inline]
fn codec() -> &'static mut Codec {
    unsafe {
        let p = std::ptr::addr_of_mut!(CODEC);
        if (*p).is_none() {
            *p = Some(Codec::default());
        }
        (*p).as_mut().unwrap_unchecked()
    }
}

const ALIGN: usize = 8;

fn layout_for(size: usize) -> Option<std::alloc::Layout> {
    std::alloc::Layout::from_size_align(size.max(1), ALIGN).ok()
}

#[no_mangle]
pub extern "C" fn walloc(size: usize) -> *mut u8 {
    if size == 0 {
        return std::ptr::null_mut();
    }
    match layout_for(size) {
        Some(layout) => unsafe { std::alloc::alloc(layout) },
        None => std::ptr::null_mut(),
    }
}

#[no_mangle]
pub extern "C" fn wfree(ptr: *mut u8, size: usize) {
    if ptr.is_null() || size == 0 {
        return;
    }
    if let Some(layout) = layout_for(size) {
        unsafe { std::alloc::dealloc(ptr, layout) };
    }
}

/// While `on` is not 0, allocations that need more memory fail.
#[no_mangle]
pub extern "C" fn js_hold_memory(on: u32) {
    crate::memory::HOLD.store(on != 0, core::sync::atomic::Ordering::Relaxed);
}

/// Address (`what` 0) or size (`what` 1) of the buffer of the last decoded
/// value (`which` 0) or of the last output (`which` 1).
#[no_mangle]
pub extern "C" fn js_unused(which: u32, what: u32) -> usize {
    let c = codec();
    let v = if which == 0 { &c.mp } else { &c.out };
    if what == 0 {
        v.as_ptr() as usize
    } else {
        v.capacity()
    }
}

/// Free the two buffers of `js_unused`.
#[no_mangle]
pub extern "C" fn js_free_unused() {
    let c = codec();
    c.mp = Vec::new();
    c.out = Vec::new();
    c.out_len = 0;
}

#[no_mangle]
pub extern "C" fn js_alloc(size: usize) -> *mut u8 {
    walloc(size)
}

#[no_mangle]
pub extern "C" fn js_free(ptr: *mut u8, size: usize) {
    wfree(ptr, size)
}

#[inline]
fn finish_sync(c: &mut Codec, res: R<()>) -> u32 {
    let status = match res {
        Ok(()) => {
            c.shapes.mark_over();
            if c.shapes.over {
                FLAG_SHAPES_OVER
            } else {
                0
            }
        }
        Err(e) => e,
    };
    sync_static(c);
    status
}

/// Grow one tape lane (0=words, 1=f64, 2=utf8, 3=bytes), keeping `used`
/// elements/bytes and reserving at least `cap`. Returns the lane pointer as a
/// linear-memory byte offset, or 0 on allocation failure.
#[no_mangle]
pub extern "C" fn js_lane(kind: u32, used: usize, cap: usize) -> u32 {
    fn grow<T>(v: &mut Vec<T>, used: usize, cap: usize) -> u32 {
        if used > v.capacity() {
            return 0;
        }
        unsafe { v.set_len(used) };
        let target = cap.max(used);
        // The host decides how much to grow.
        if target > v.capacity() && v.try_reserve_exact(target - used).is_err() {
            return 0;
        }
        v.as_ptr() as u32
    }
    let c = codec();
    match kind {
        0 => grow(&mut c.w, used, cap),
        1 => grow(&mut c.f, used, cap),
        2 => grow(&mut c.s, used, cap),
        _ => grow(&mut c.b, used, cap),
    }
}

#[no_mangle]
pub extern "C" fn js_tape_prepare(w_len: u32, f_len: u32, s_len: u32, b_len: u32) -> u32 {
    let c = codec();
    c.w.clear();
    c.f.clear();
    c.s.clear();
    c.b.clear();
    c.ascii = true;
    if reserve(&mut c.w, w_len as usize).is_err()
        || reserve(&mut c.f, f_len as usize).is_err()
        || reserve(&mut c.s, s_len as usize).is_err()
        || reserve(&mut c.b, b_len as usize).is_err()
    {
        return E_ALLOC;
    }
    0
}

#[no_mangle]
pub extern "C" fn js_tape_commit(
    w_len: u32,
    f_len: u32,
    s_len: u32,
    b_len: u32,
    ascii: u32,
) -> u32 {
    let c = codec();
    if w_len as usize > c.w.capacity()
        || f_len as usize > c.f.capacity()
        || s_len as usize > c.s.capacity()
        || b_len as usize > c.b.capacity()
    {
        return E_TAPE;
    }
    unsafe {
        c.w.set_len(w_len as usize);
        c.f.set_len(f_len as usize);
        c.s.set_len(s_len as usize);
        c.b.set_len(b_len as usize);
    }
    c.ascii = ascii != 0;
    0
}

/// The tape ends in a `BIN_ROOMY` binary of `len` bytes; call between
/// `js_tape_commit` and the encode call.
#[no_mangle]
pub extern "C" fn js_tape_tail(len: usize) {
    codec().tail = len;
}

static mut SYNC_OUT: [u32; 18] = [0; 18];
static mut JS_SYNC: bool = false;

#[inline]
fn write_sync(c: &Codec, out_ptr: *mut u32) {
    let out_frame_ptr = if c.out_len > 0 {
        unsafe { c.out.as_ptr().add(c.out_start) }
    } else {
        c.out.as_ptr()
    };
    let vals: [u32; 18] = [
        c.w.as_ptr() as u32,
        c.w.len() as u32,
        c.w.capacity() as u32,
        c.f.as_ptr() as u32,
        c.f.len() as u32,
        c.f.capacity() as u32,
        c.s.as_ptr() as u32,
        c.s.len() as u32,
        c.s.capacity() as u32,
        c.b.as_ptr() as u32,
        c.b.len() as u32,
        c.b.capacity() as u32,
        out_frame_ptr as u32,
        c.out_len as u32,
        c.json.as_ptr() as u32,
        c.json.len() as u32,
        c.aux.as_ptr() as u32,
        c.aux.len() as u32,
    ];
    unsafe {
        for (i, v) in vals.iter().enumerate() {
            *out_ptr.add(i) = *v;
        }
    }
}

#[inline]
fn sync_static(c: &Codec) {
    unsafe {
        if JS_SYNC {
            write_sync(c, std::ptr::addr_of_mut!(SYNC_OUT) as *mut u32);
        }
    }
}

#[no_mangle]
pub extern "C" fn js_sync_addr() -> *const u32 {
    codec().bin_refs = true;
    unsafe {
        JS_SYNC = true;
        std::ptr::addr_of!(SYNC_OUT) as *const u32
    }
}

#[no_mangle]
pub extern "C" fn js_sync(out_ptr: *mut u32) {
    if out_ptr.is_null() {
        return;
    }
    write_sync(codec(), out_ptr);
}

#[no_mangle]
pub extern "C" fn js_reset() -> u32 {
    codec().reset();
    0
}

#[no_mangle]
pub extern "C" fn js_shapes_clear() -> u32 {
    codec().clear_shapes();
    0
}

#[no_mangle]
pub extern "C" fn js_subtype() -> u32 {
    codec().subtype
}

#[no_mangle]
pub extern "C" fn js_ext_set(ptr: *const u8, len: usize) -> u32 {
    if ptr.is_null() || len != 256 {
        return E_HEADER;
    }
    let bytes = unsafe { std::slice::from_raw_parts(ptr, 256) };
    codec().ext_kinds.copy_from_slice(bytes);
    0
}

#[no_mangle]
pub extern "C" fn js_shape(ptr: *const u8, len: usize) -> u32 {
    if ptr.is_null() && len > 0 {
        return u32::MAX;
    }
    let bytes = if len == 0 {
        &[][..]
    } else {
        unsafe { std::slice::from_raw_parts(ptr, len) }
    };
    let keys: Vec<String> = match crate::json::parse_json_key_array(bytes) {
        Ok(Some(v)) => v,
        Ok(None) => return u32::MAX,
        Err(_) => return u32::MAX,
    };
    let c = codec();
    match c.shapes.intern_keys(keys) {
        Ok(id) => id,
        Err(_) => u32::MAX,
    }
}

#[no_mangle]
pub extern "C" fn js_shape_keys(id: u32) -> u32 {
    let c = codec();
    let keys = match c.shapes.shapes.get(id as usize) {
        Some(sh) => &sh.keys,
        None => return u32::MAX,
    };
    if crate::json::encode_json_key_array(keys, &mut c.aux).is_err() {
        return u32::MAX;
    }
    c.aux.len() as u32
}

#[no_mangle]
pub extern "C" fn js_dict_keys(slot: u32) -> u32 {
    let c = codec();
    let keys = match c.dict.shared.get(slot as usize) {
        Some(entry) => &entry.keys,
        None => return u32::MAX,
    };
    if crate::json::encode_json_key_array(keys, &mut c.aux).is_err() {
        return u32::MAX;
    }
    c.aux.len() as u32
}

#[no_mangle]
pub extern "C" fn js_seq_keys(slot: u32) -> u32 {
    let c = codec();
    let entry = match c
        .seq_dec
        .slots
        .get_mut(slot as usize)
        .and_then(|s| s.as_mut())
    {
        Some(entry) => entry,
        None => return u32::MAX,
    };
    if crate::decode::slot_materialize(entry).is_err() {
        return u32::MAX;
    }
    if crate::json::encode_json_key_array(&entry.keys, &mut c.aux).is_err() {
        return u32::MAX;
    }
    c.aux.len() as u32
}

#[no_mangle]
pub extern "C" fn js_encode() -> u32 {
    let c = codec();
    c.out_len = 0;
    c.json.clear();
    let res = c.encode_frame(EncodeMode::Normal).map(|_| ());
    finish_sync(c, res)
}

#[no_mangle]
pub extern "C" fn js_encode_with_dict() -> u32 {
    let c = codec();
    c.out_len = 0;
    c.json.clear();
    let res = c.encode_frame(EncodeMode::Dict).map(|changed| {
        c.dict_changed = changed;
    });
    let mut status = finish_sync(c, res);
    if status & FLAG_ERROR_MASK == 0 && c.dict_changed {
        status |= FLAG_DICT_CHANGED;
    }
    status
}

#[no_mangle]
pub extern "C" fn js_dict_changed() -> u32 {
    codec().dict_changed as u32
}

#[no_mangle]
pub extern "C" fn js_dict_save() -> u32 {
    let c = codec();
    c.out_len = 0;
    c.json.clear();
    match c.dict_save_frame() {
        Ok(()) => 0,
        Err(e) => e,
    }
}

#[no_mangle]
pub extern "C" fn js_dict_load(ptr: *const u8, len: usize) -> u32 {
    if ptr.is_null() && len > 0 {
        return E_HEADER;
    }
    let bytes = if len == 0 {
        &[][..]
    } else {
        unsafe { std::slice::from_raw_parts(ptr, len) }
    };
    let c = codec();
    c.out_len = 0;
    c.json.clear();
    match c.dict_load_frame(bytes) {
        Ok(()) => 0,
        Err(e) => e,
    }
}

#[no_mangle]
pub extern "C" fn js_seq_pack() -> u32 {
    let c = codec();
    c.out_len = 0;
    c.json.clear();
    let res = c.seq_pack(EncodeMode::Sequential).map(|_| ());
    finish_sync(c, res)
}

#[no_mangle]
pub extern "C" fn js_seq_pack_many() -> u32 {
    let c = codec();
    c.out_len = 0;
    c.json.clear();
    let res = c.seq_pack_many().map(|_| ());
    finish_sync(c, res)
}

#[no_mangle]
pub extern "C" fn js_seq_pending() -> u32 {
    let len = codec().block.len();
    if len > u32::MAX as usize {
        u32::MAX
    } else {
        len as u32
    }
}

#[no_mangle]
pub extern "C" fn js_seq_flush() -> u32 {
    let c = codec();
    c.json.clear();
    match c.seq_flush() {
        Ok(()) => 0,
        Err(e) => {
            c.out_len = 0;
            e
        }
    }
}

#[no_mangle]
pub extern "C" fn js_seq_append_raw(ptr: *const u8, len: usize) -> u32 {
    if ptr.is_null() && len > 0 {
        return E_EOF;
    }
    let bytes = if len == 0 {
        &[][..]
    } else {
        unsafe { std::slice::from_raw_parts(ptr, len) }
    };
    let c = codec();
    c.json.clear();
    match c.seq_append_raw(bytes) {
        Ok(_) => 0,
        Err(e) => e,
    }
}

#[no_mangle]
pub extern "C" fn js_seq_take_raw() -> u32 {
    match codec().seq_take_raw() {
        Ok(()) => 0,
        Err(e) => e,
    }
}

#[no_mangle]
pub extern "C" fn js_block_reserve(len: usize) -> *mut u8 {
    codec().block_reserve(len).unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "C" fn js_block_commit(len: usize) -> u32 {
    // Safety: the host writes exactly `len` bytes at the pointer returned by
    // `js_block_reserve(len)` before calling this.
    unsafe { codec().block_commit(len) };
    0
}

#[no_mangle]
pub extern "C" fn js_block_need() -> usize {
    codec().block_need()
}

#[no_mangle]
pub extern "C" fn js_block_abort(consumed: u32) -> u32 {
    codec().seq_dec.abort_after_root(consumed);
    0
}

#[no_mangle]
pub extern "C" fn js_block_next_batch() -> u32 {
    let c = codec();
    c.json.clear();
    c.out_len = 0;
    c.block_error = 0;
    c.block_shapes.clear();
    if c.shapes.over {
        c.clear_shapes();
    }
    let res = match c.block_next_batch() {
        Ok(0) => 0,
        Ok(n) => match c.ensure_aux() {
            Ok(()) => {
                c.shapes.mark_over();
                let mut res = n & 0x3fff_ffff;
                if c.shapes.over {
                    res |= 0x4000_0000;
                }
                if c.block_error != 0 {
                    res |= 0x8000_0000;
                }
                res
            }
            Err(e) => {
                c.block_error = e;
                0x8000_0000
            }
        },
        Err(e) => {
            c.block_error = e;
            0x8000_0000
        }
    };
    sync_static(c);
    res
}

#[no_mangle]
pub extern "C" fn js_block_batch_error() -> u32 {
    codec().block_error
}

#[no_mangle]
pub extern "C" fn js_block_batch_shapes() -> u32 {
    let c = codec();
    match c.collect_block_shapes() {
        Ok(n) => n,
        Err(e) => {
            c.block_error = e;
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn js_block_batch_shape(index: u32) -> u32 {
    codec()
        .block_shapes
        .get(index as usize)
        .copied()
        .unwrap_or(u32::MAX)
}

#[no_mangle]
pub extern "C" fn js_block_next_raw() -> u32 {
    let c = codec();
    c.json.clear();
    c.out_len = 0;
    match c.block_next_raw() {
        Ok(0) => 0,
        Ok(_) => 1,
        Err(e) => {
            if e & 0x4000_0000 != 0 {
                0x100 | (e & 0x00ff_ffff)
            } else {
                0x100 | e
            }
        }
    }
}

#[no_mangle]
pub extern "C" fn js_frame_header(
    ptr: *const u8,
    len: usize,
    offset: usize,
    max_data: usize,
) -> u32 {
    if ptr.is_null() && len > 0 {
        return 0;
    }
    let bytes = if len == 0 {
        &[][..]
    } else {
        unsafe { std::slice::from_raw_parts(ptr, len) }
    };
    frame::header_status(bytes, offset, max_data)
}

#[no_mangle]
pub extern "C" fn js_frame_reserve(len: usize) -> *mut u8 {
    codec().frame_begin(len)
}

#[no_mangle]
pub extern "C" fn js_frame_commit(len: usize) -> u32 {
    // Safety: the host writes exactly `len` bytes at the pointer returned by
    // `js_frame_reserve(len)` before calling this.
    unsafe { codec().frame_commit(len) };
    0
}

#[no_mangle]
pub extern "C" fn js_frame_next(max_data: usize) -> u32 {
    let c = codec();
    c.json.clear();
    c.out_len = 0;
    let res = match c.frame_next(max_data) {
        Ok(frame::FRAME_NEED_MORE) => 0,
        Ok(frame::FRAME_TOO_LARGE) => 2,
        Ok(_) => match c.ensure_aux() {
            Ok(()) => {
                c.shapes.mark_over();
                if c.shapes.over {
                    1 | FLAG_SHAPES_OVER
                } else {
                    1
                }
            }
            Err(e) => 0x100 | e,
        },
        Err(e) => {
            if e & 0x4000_0000 != 0 {
                0x100 | (e & 0x00ff_ffff)
            } else {
                0x100 | e
            }
        }
    };
    sync_static(c);
    res
}

#[no_mangle]
pub extern "C" fn js_frame_pending() -> u32 {
    let c = codec();
    let n = c.frame_pending();
    if n > u32::MAX as usize {
        u32::MAX
    } else {
        n as u32
    }
}

#[no_mangle]
pub extern "C" fn js_frame_next_raw(max_data: usize) -> u32 {
    let c = codec();
    c.json.clear();
    c.out_len = 0;
    let res = match c.frame_next_raw(max_data) {
        Ok(frame::FRAME_NEED_MORE) => 0,
        Ok(frame::FRAME_TOO_LARGE) => 2,
        Ok(_) => 1,
        Err(e) => {
            if e & 0x4000_0000 != 0 {
                0x100 | (e & 0x00ff_ffff)
            } else {
                0x100 | e
            }
        }
    };
    sync_static(c);
    res
}

#[no_mangle]
pub extern "C" fn js_decode(ptr: *const u8, len: usize) -> u32 {
    if ptr.is_null() || len < 2 {
        sync_static(codec());
        return E_HEADER;
    }
    let frame = unsafe { std::slice::from_raw_parts(ptr, len) };
    let c = codec();
    c.out_len = 0;
    c.json.clear();
    let res = c
        .decode_frame(frame, DecodeMode::Normal)
        .and_then(|()| c.ensure_aux());
    finish_sync(c, res)
}

#[no_mangle]
pub extern "C" fn js_decode_with_dict(ptr: *const u8, len: usize, reloaded: u32) -> u32 {
    if ptr.is_null() || len < 2 {
        sync_static(codec());
        return E_HEADER;
    }
    let frame = unsafe { std::slice::from_raw_parts(ptr, len) };
    let c = codec();
    c.out_len = 0;
    c.json.clear();
    c.dict.reloaded = reloaded != 0;
    let res = if c.dict.reloaded {
        c.dict.overlay().and_then(|loaded| {
            let res = c.decode_frame(frame, DecodeMode::Dict);
            c.dict.restore(loaded);
            res
        })
    } else {
        c.decode_frame(frame, DecodeMode::Dict)
    };
    let res = res.and_then(|()| c.ensure_aux());
    finish_sync(c, res)
}

#[no_mangle]
pub extern "C" fn js_encode_json(ptr: *const u8, len: usize) -> u32 {
    if ptr.is_null() && len > 0 {
        return E_JSON;
    }
    let bytes = if len == 0 {
        &[][..]
    } else {
        unsafe { std::slice::from_raw_parts(ptr, len) }
    };
    let c = codec();
    c.out_len = 0;
    c.json.clear();
    match c.encode_json_frame(bytes) {
        Ok(_) => 0,
        Err(e) => e,
    }
}

#[no_mangle]
pub extern "C" fn js_decode_json(ptr: *const u8, len: usize) -> u32 {
    if ptr.is_null() || len < 2 {
        return E_HEADER;
    }
    let frame = unsafe { std::slice::from_raw_parts(ptr, len) };
    let c = codec();
    c.out_len = 0;
    match c.decode_json_frame(frame) {
        Ok(()) => 0,
        Err(e) => e,
    }
}
