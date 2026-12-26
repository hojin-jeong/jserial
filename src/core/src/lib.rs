//! jserial core: msgpack, record structures, LZ4 framing, sequential blocks,
//! dictionary state and tape<->JSON conversion.
//!
//! The pure Rust API in this module is used by the native Rust binding; the
//! C ABI exports in `abi` are shared by the JS and Go hosts.

#![cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]

#[cfg(target_arch = "wasm32")]
mod abi;
mod bigint;
mod date;
mod decode;
mod encode;
mod error;
mod fast;
mod frame;
mod json;
mod lz4;
mod shape;
mod tape;
mod util;
mod value;

#[cfg(test)]
mod native_api;

pub use value::{BigInt, Codec, Error, Value};

use crate::decode::{decode_frame_to_tape, DecodeMode};
use crate::encode::{encode_tape, EncodeMode};
use crate::error::*;
use crate::tape::{
    payload, Codec as InnerCodec, SlotKeys, ARR, BIG_ARR, BIN_ARR, BIN_REF, EXT, LONG_STR, MAP,
    OBJ, SCALAR_REC, SET, STR, TYPED, T_MASK, WIDE_GEN_MASK, WIDE_GEN_SHIFT, WIDE_MAP, WIDE_REC,
    WIDE_REC_SLOT, WIDE_SEQ, WIDE_SHAPE, WIDE_SLOT,
};
use crate::util::{copy, hdr, put_str, reserve, str_end};

#[cfg(target_arch = "wasm32")]
#[global_allocator]
static ALLOC: talc::wasm::WasmDynamicTalc = talc::wasm::new_wasm_dynamic_allocator();

/// Result of `block_next`: no complete value yet, one value decoded, or an error.
pub(crate) const BLOCK_NEED_MORE: u32 = 0;
pub(crate) const BLOCK_VALUE: u32 = 1;

impl InnerCodec {
    fn ensure_out_len(&mut self, need: usize) -> R<()> {
        if self.out.len() < need {
            if need > self.out.capacity() {
                // The old output is not needed any more.
                self.out.clear();
            }
            let add = need - self.out.len();
            reserve(&mut self.out, add)?;
            self.out.resize(need, 0);
        }
        Ok(())
    }

    /// Compress `self.mp` into a jserial frame in `self.out` (`out_start`, `out_len`).
    pub fn compress_mp_frame(&mut self) -> R<()> {
        let src_len = self.mp.len();
        if src_len == 0 {
            return Err(E_LZ4);
        }
        let bound = 10usize
            .checked_add(lz4_flex::block::get_maximum_output_size(src_len))
            .ok_or(E_LZ4)?;
        if src_len > crate::util::LARGE_BUFFER {
            // The lanes are encoded; free them to make room for the output.
            self.w = Vec::new();
            self.f = Vec::new();
            self.s = Vec::new();
            self.b = Vec::new();
        }
        self.ensure_out_len(bound)?;
        let (start, total) = lz4::compress_frame_into(&self.mp, &mut self.out)?;
        self.out_start = start;
        self.out_len = total;
        Ok(())
    }

    /// Encode the current tape lanes into a jserial frame in `self.out`.
    /// Returns whether dictionary encoding added shared structures. When the
    /// tape has host-filled binary holes, `aux` lists them and the frame is
    /// left uncompressed until `finish_encode_frame`.
    pub fn encode_frame(&mut self, mode: EncodeMode) -> R<bool> {
        let shared_before = self.dict.shared.len();
        let res = (|| {
            let changed = encode_tape(self, mode)?;
            if !self.aux.is_empty() {
                self.out_len = 0;
                return Ok(changed);
            }
            match self.compress_mp_frame() {
                Ok(()) => Ok(changed),
                Err(e) => {
                    self.out_len = 0;
                    Err(e)
                }
            }
        })();
        if res.is_err() && mode == EncodeMode::Dict {
            self.dict.truncate_shared(shared_before);
        }
        res
    }

    /// Compress a frame left pending by `encode_frame` after the host filled
    /// its binary holes.
    pub fn finish_encode_frame(&mut self) -> R<()> {
        self.aux.clear();
        match self.compress_mp_frame() {
            Ok(()) => Ok(()),
            Err(e) => {
                self.out_len = 0;
                Err(e)
            }
        }
    }

    /// Decode a jserial frame into the tape lanes.
    pub fn decode_frame(&mut self, frame: &[u8], mode: DecodeMode) -> R<()> {
        decode_frame_to_tape(self, frame, mode)?;
        self.shapes.mark_over();
        Ok(())
    }

    /// Encode a JSON text value directly into a jserial frame in `self.out`.
    pub fn encode_json_frame(&mut self, json: &[u8]) -> R<bool> {
        let res = json::json_in(self, json).and_then(|()| {
            let changed = encode_tape(self, EncodeMode::Normal)?;
            self.compress_mp_frame()?;
            Ok(changed)
        });
        if res.is_err() {
            self.out_len = 0;
        }
        self.clear_shapes();
        res
    }

    /// Decode a jserial frame and convert its value to JSON text in `self.json`.
    pub fn decode_json_frame(&mut self, frame: &[u8]) -> R<()> {
        self.subtype = 0;
        let res = self
            .decode_tape_no_refs(frame, DecodeMode::Normal)
            .and_then(|()| json::json_out(self));
        self.clear_shapes();
        if res.is_err() {
            self.json.clear();
        }
        res
    }

    /// Decode a frame whose tape is consumed by Rust rather than the JS host.
    /// The JS-only `BIN_REF`, `BIN_ARR`, `BIG_ARR`, `SCALAR_REC` and `LONG_STR`
    /// tokens carry raw pointers into `mp` and are not understood by the JSON,
    /// dictionary-load or value consumers.
    fn decode_tape_no_refs(&mut self, frame: &[u8], mode: DecodeMode) -> R<()> {
        let saved = self.bin_refs;
        self.bin_refs = false;
        let res = decode_frame_to_tape(self, frame, mode);
        self.bin_refs = saved;
        res
    }

    /// Build the dictionary shared-structures frame in `self.out`.
    pub fn dict_save_frame(&mut self) -> R<()> {
        let mut total = 5usize;
        for slot in &self.dict.shared {
            total = total.checked_add(slot.enc.len()).ok_or(E_ALLOC)?;
        }
        let mp = &mut self.mp;
        mp.clear();
        reserve(mp, total)?;
        hdr(mp, self.dict.shared.len(), 0x90, 16, 0, 0xdc);
        for slot in &self.dict.shared {
            mp.extend_from_slice(&slot.enc);
        }
        self.compress_mp_frame()
    }

    /// Load shared structures from a dictionary structures frame.
    /// The frame is the same jserial frame format; its value is an array of
    /// key arrays. Bundled strings from 0.1.x files decode through the normal
    /// tape decoder.
    pub fn dict_load_frame(&mut self, frame: &[u8]) -> R<()> {
        self.decode_tape_no_refs(frame, DecodeMode::Normal)?;
        let w = &self.w;
        let s = &self.s;
        let mut wi = 0usize;
        let mut si = 0usize;
        let total = w.get(wi).copied().ok_or(E_DICT)?;
        if total & T_MASK != ARR {
            return Err(E_DICT);
        }
        wi += 1;
        let n = payload(total);
        if n > 32 {
            return Err(E_DICT);
        }
        let mut slots: Vec<SlotKeys> = Vec::new();
        reserve(&mut slots, n)?;
        for _ in 0..n {
            let wa = *w.get(wi).ok_or(E_DICT)?;
            if wa & T_MASK != ARR {
                return Err(E_DICT);
            }
            wi += 1;
            let k = payload(wa);
            let mut keys: Vec<String> = Vec::new();
            reserve(&mut keys, k)?;
            let mut enc = Vec::new();
            reserve(&mut enc, 5)?;
            hdr(&mut enc, k, 0x90, 16, 0, 0xdc);
            for _ in 0..k {
                let ws = *w.get(wi).ok_or(E_DICT)?;
                if ws & T_MASK != STR {
                    return Err(E_DICT);
                }
                wi += 1;
                let units = payload(ws);
                let end = str_end(s, si, units).ok_or(E_DICT)?;
                let key = std::str::from_utf8(&s[si..end]).map_err(|_| E_UTF8)?;
                let need = key.len().checked_add(5).ok_or(E_ALLOC)?;
                reserve(&mut enc, need)?;
                put_str(&mut enc, key.as_bytes());
                keys.push(copy(key)?);
                si = end;
            }
            slots.push(SlotKeys {
                keys,
                enc,
                cached: None,
            });
        }
        if wi != w.len() || si != s.len() || !self.f.is_empty() || !self.b.is_empty() {
            return Err(E_DICT);
        }
        let mut by_enc = std::collections::HashMap::new();
        reserve(&mut by_enc, n)?;
        for (idx, slot) in slots.iter().enumerate() {
            by_enc.insert(copy(slot.enc.as_slice())?, idx);
        }
        self.dict.previous = std::mem::replace(&mut self.dict.shared, slots);
        self.dict.by_enc = by_enc;
        self.dict_changed = false;
        self.clear_tape();
        Ok(())
    }

    /// Encode tape in sequential mode and append the msgpack bytes to the
    /// pending block buffer. Returns the pending byte count.
    pub fn seq_pack(&mut self, mode: EncodeMode) -> R<usize> {
        let saved = if mode == EncodeMode::Sequential {
            Some(self.seq_enc.clone())
        } else {
            None
        };
        let res = (|| {
            encode_tape(self, mode)?;
            if !self.aux.is_empty() {
                return Err(E_TAPE);
            }
            reserve(&mut self.block, self.mp.len())?;
            self.block.extend_from_slice(&self.mp);
            Ok(self.block.len())
        })();
        if res.is_err() {
            if let Some(saved) = saved {
                self.seq_enc = saved;
            }
        }
        res
    }

    /// Encode a tape rooted at an ARR of sequential values, appending each
    /// encoded message directly to the pending block buffer.
    pub fn seq_pack_many(&mut self) -> R<usize> {
        crate::encode::encode_tape_many(self)?;
        Ok(self.block.len())
    }

    /// Compress the pending block into `self.out` as
    /// `[u32 LE decompressed][u32 LE compressed][raw LZ4]` and clear pending.
    pub fn seq_flush(&mut self) -> R<()> {
        let len = self.block.len();
        if len == 0 {
            self.out_start = 0;
            self.out_len = 0;
            return Ok(());
        }
        if len > u32::MAX as usize {
            return Err(E_LZ4);
        }
        let comp_bound = lz4_flex::block::get_maximum_output_size(len);
        let need = 8usize.checked_add(comp_bound).ok_or(E_LZ4)?;
        self.ensure_out_len(need)?;
        // Compress directly after the 8-byte block header.
        let written =
            lz4_flex::compress_into(&self.block, &mut self.out[8..]).map_err(|_| E_LZ4)?;
        if written > u32::MAX as usize {
            return Err(E_LZ4);
        }
        self.out[0..4].copy_from_slice(&(len as u32).to_le_bytes());
        self.out[4..8].copy_from_slice(&(written as u32).to_le_bytes());
        self.out_start = 0;
        self.out_len = 8 + written;
        self.block.clear();
        Ok(())
    }

    /// Append already-packed msgpack bytes to the pending block.
    pub fn seq_append_raw(&mut self, mp: &[u8]) -> R<usize> {
        if mp.is_empty() {
            return Ok(self.block.len());
        }
        reserve(&mut self.block, mp.len())?;
        self.block.extend_from_slice(mp);
        // `mp` may redefine record slots, so later writes must define their own.
        self.seq_enc = crate::tape::SeqEnc::default();
        Ok(self.block.len())
    }

    /// Move the pending block into `self.out` uncompressed and clear pending.
    pub fn seq_take_raw(&mut self) -> R<()> {
        let len = self.block.len();
        self.ensure_out_len(len)?;
        self.out[..len].copy_from_slice(&self.block);
        self.out_start = 0;
        self.out_len = len;
        self.block.clear();
        self.seq_enc = crate::tape::SeqEnc::default();
        Ok(())
    }

    /// Reserve room for `len` more receive bytes and return the write position.
    pub fn block_reserve(&mut self, len: usize) -> R<*mut u8> {
        reserve(&mut self.recv, len)?;
        Ok(unsafe { self.recv.as_mut_ptr().add(self.recv.len()) })
    }

    /// Mark `len` bytes written through the pointer from `block_reserve` as
    /// received.
    ///
    /// Safety: `len` must not exceed the last reservation from `block_reserve`.
    pub unsafe fn block_commit(&mut self, len: usize) {
        self.recv.set_len(self.recv.len() + len);
    }

    /// Bytes still needed before the block decoder can make progress: the rest
    /// of an 8-byte header, or the rest of the current block or skipped
    /// payload. Follows `load_block`'s 64 MiB limit and header skip rules;
    /// returns 0 when a complete block is already buffered. Allocates nothing.
    pub fn block_need(&self) -> usize {
        if self.block_len != 0 {
            return 0;
        }
        let mut p = self.recv_pos;
        loop {
            let avail = self.recv.len().saturating_sub(p);
            if avail < 8 {
                return 8 - avail;
            }
            let dec_len = u32::from_le_bytes([
                self.recv[p],
                self.recv[p + 1],
                self.recv[p + 2],
                self.recv[p + 3],
            ]) as usize;
            let comp_len = u32::from_le_bytes([
                self.recv[p + 4],
                self.recv[p + 5],
                self.recv[p + 6],
                self.recv[p + 7],
            ]) as usize;
            const MAX_BLOCK: usize = 64 * 1024 * 1024;
            if dec_len > MAX_BLOCK || comp_len > MAX_BLOCK {
                p += 8;
                continue;
            }
            let total = 8 + comp_len;
            if avail < total {
                return total - avail;
            }
            if dec_len == 0 {
                p += total;
                continue;
            }
            return 0;
        }
    }

    fn compact_recv(&mut self) {
        if self.recv_pos == 0 {
            return;
        }
        if self.recv_pos >= self.recv.len() {
            self.recv.clear();
            self.recv_pos = 0;
        } else if self.recv_pos >= 65536 || self.recv_pos * 2 >= self.recv.len() {
            let rest = self.recv.len() - self.recv_pos;
            self.recv.copy_within(self.recv_pos.., 0);
            self.recv.truncate(rest);
            self.recv_pos = 0;
        }
    }

    /// Decompress the next complete block from `recv` into `block_mp`.
    /// Returns `false` when more input bytes are required.
    fn load_block(&mut self) -> R<bool> {
        if self.block_len != 0 {
            self.block_len = 0;
            self.block_pos = 0;
        }
        loop {
            let avail = self.recv.len().saturating_sub(self.recv_pos);
            if avail < 8 {
                self.compact_recv();
                return Ok(false);
            }
            let p = self.recv_pos;
            let dec_len = u32::from_le_bytes([
                self.recv[p],
                self.recv[p + 1],
                self.recv[p + 2],
                self.recv[p + 3],
            ]) as usize;
            let comp_len = u32::from_le_bytes([
                self.recv[p + 4],
                self.recv[p + 5],
                self.recv[p + 6],
                self.recv[p + 7],
            ]) as usize;
            const MAX_BLOCK: usize = 64 * 1024 * 1024;
            if dec_len > MAX_BLOCK || comp_len > MAX_BLOCK {
                self.recv_pos = p + 8;
                self.compact_recv();
                continue;
            }
            let total = match 8usize.checked_add(comp_len) {
                Some(t) => t,
                None => {
                    self.recv_pos = p + 8;
                    continue;
                }
            };
            if avail < total {
                self.compact_recv();
                return Ok(false);
            }
            if dec_len == 0 {
                self.recv_pos = p + total;
                self.compact_recv();
                continue;
            }
            let have = self.block_mp.len();
            if have < dec_len {
                if let Err(e) = reserve(&mut self.block_mp, dec_len - have) {
                    self.recv_pos = p + total;
                    self.compact_recv();
                    return Err(e);
                }
                self.block_mp.resize(dec_len, 0);
            }
            let compressed = &self.recv[p + 8..p + total];
            let dec =
                crate::lz4::decompress_into_checked(compressed, &mut self.block_mp[..dec_len]);
            self.recv_pos = p + total;
            self.compact_recv();
            match dec {
                Ok(written) if written == dec_len => {
                    self.block_pos = 0;
                    self.block_len = dec_len;
                    return Ok(true);
                }
                _ => {
                    self.block_len = 0;
                    continue;
                }
            }
        }
    }

    /// Decode all remaining values in the current block into one tape rooted
    /// at an ARR wrapper. Returns the number of decoded values (0 when no
    /// complete block is buffered). A corrupt tail is skipped after any
    /// complete values, with its error recorded in `block_error`.
    pub fn block_next_batch(&mut self) -> R<u32> {
        loop {
            if self.block_pos < self.block_len {
                let start = self.block_pos;
                let len = self.block_len;
                let mp = std::mem::take(&mut self.block_mp);
                let res = crate::decode::decode_block_values(self, &mp[..len], start);
                self.block_mp = mp;
                match res {
                    Ok((end, count, tail_error)) => {
                        self.block_error = tail_error;
                        if tail_error != 0 {
                            self.block_len = 0;
                            self.block_pos = 0;
                        } else {
                            self.block_pos = end;
                        }
                        return Ok(count);
                    }
                    Err(e) => {
                        self.block_error = e;
                        self.block_len = 0;
                        self.block_pos = 0;
                        return Err(e);
                    }
                }
            }
            if !self.load_block()? {
                self.block_error = 0;
                return Ok(0);
            }
        }
    }

    /// Collect the unique shape ids referenced by the current block tape.
    pub fn collect_block_shapes(&mut self) -> R<u32> {
        let InnerCodec {
            w,
            shapes,
            block_shapes,
            seq_dec,
            ..
        } = self;
        block_shapes.clear();
        let nshapes = shapes.shapes.len();
        reserve(block_shapes, nshapes)?;
        let mut seen = Vec::new();
        reserve(&mut seen, nshapes)?;
        seen.resize(nshapes, false);
        // Key counts of wide records defined in this tape, in tape order, and
        // per sequential slot word so references still know their children.
        let mut wide_counts: Vec<usize> = Vec::new();
        let mut slot_counts: Vec<(u32, usize)> = Vec::new();
        let mut i = 0usize;
        let mut pending = 1usize;
        while pending > 0 {
            let wd = *w.get(i).ok_or(E_TAPE)?;
            i += 1;
            pending -= 1;
            let n = payload(wd);
            match wd & T_MASK {
                ARR => pending = pending.checked_add(n).ok_or(E_TAPE)?,
                OBJ => {
                    if n >= WIDE_SHAPE as usize {
                        let id = n as u32;
                        let cnt = if id & WIDE_SLOT != 0 {
                            if id & WIDE_SEQ == 0 {
                                break;
                            }
                            let slot = (id & 63) as usize;
                            let gen = (id >> WIDE_GEN_SHIFT) & WIDE_GEN_MASK;
                            let word = (slot as u32) | (gen << WIDE_GEN_SHIFT);
                            let mut found = None;
                            for &(k, c) in slot_counts.iter().rev() {
                                if k == word {
                                    found = Some(c);
                                    break;
                                }
                            }
                            if found.is_none()
                                && slot < seq_dec.slots.len()
                                && (seq_dec.gens[slot] & WIDE_GEN_MASK) == gen
                            {
                                found = seq_dec.slots[slot].as_ref().map(crate::decode::slot_count);
                            }
                            match found {
                                Some(c) => c,
                                None => break,
                            }
                        } else {
                            match wide_counts.get((id - WIDE_SHAPE) as usize) {
                                Some(&c) => c,
                                None => break,
                            }
                        };
                        pending = pending.checked_add(cnt).ok_or(E_TAPE)?;
                        continue;
                    }
                    let idx = n;
                    if idx >= nshapes {
                        return Err(E_TAPE);
                    }
                    let cnt = shapes.shapes[idx].keys.len();
                    pending = pending.checked_add(cnt).ok_or(E_TAPE)?;
                    if !seen[idx] {
                        seen[idx] = true;
                        block_shapes.push(idx as u32);
                    }
                }
                SET => pending = pending.checked_add(n).ok_or(E_TAPE)?,
                MAP => {
                    let children = n.checked_mul(2).ok_or(E_TAPE)?;
                    pending = pending.checked_add(children).ok_or(E_TAPE)?;
                }
                EXT => pending = pending.checked_add(1).ok_or(E_TAPE)?,
                TYPED => match n {
                    BIN_REF => i = i.checked_add(2).ok_or(E_TAPE)?,
                    BIG_ARR => i = i.checked_add(2).ok_or(E_TAPE)?,
                    LONG_STR => i = i.checked_add(2).ok_or(E_TAPE)?,
                    SCALAR_REC => {
                        let idx = *w.get(i).ok_or(E_TAPE)? as usize;
                        if idx >= nshapes {
                            return Err(E_TAPE);
                        }
                        i = i.checked_add(2).ok_or(E_TAPE)?;
                        if !seen[idx] {
                            seen[idx] = true;
                            block_shapes.push(idx as u32);
                        }
                    }
                    BIN_ARR => {
                        let cnt = *w.get(i).ok_or(E_TAPE)? as usize;
                        let skip = cnt
                            .checked_mul(2)
                            .and_then(|v| v.checked_add(1))
                            .ok_or(E_TAPE)?;
                        i = i.checked_add(skip).ok_or(E_TAPE)?;
                    }
                    WIDE_MAP => {
                        let pairs = *w.get(i).ok_or(E_TAPE)? as usize;
                        i = i.checked_add(1).ok_or(E_TAPE)?;
                        let children = pairs.checked_mul(2).ok_or(E_TAPE)?;
                        pending = pending.checked_add(children).ok_or(E_TAPE)?;
                    }
                    WIDE_REC => {
                        let cnt = *w.get(i).ok_or(E_TAPE)? as usize;
                        i = i.checked_add(1).ok_or(E_TAPE)?;
                        let end = i.checked_add(cnt).ok_or(E_TAPE)?;
                        if end > w.len() {
                            return Err(E_TAPE);
                        }
                        i = end;
                        pending = pending.checked_add(cnt).ok_or(E_TAPE)?;
                        reserve(&mut wide_counts, 1)?;
                        wide_counts.push(cnt);
                    }
                    WIDE_REC_SLOT => {
                        let cnt = *w.get(i).ok_or(E_TAPE)? as usize;
                        let slot_word = *w.get(i + 1).ok_or(E_TAPE)?;
                        i = i.checked_add(2).ok_or(E_TAPE)?;
                        let end = i.checked_add(cnt).ok_or(E_TAPE)?;
                        if end > w.len() {
                            return Err(E_TAPE);
                        }
                        i = end;
                        pending = pending.checked_add(cnt).ok_or(E_TAPE)?;
                        reserve(&mut slot_counts, 1)?;
                        slot_counts.push((slot_word, cnt));
                    }
                    _ => i = i.checked_add(1).ok_or(E_TAPE)?,
                },
                _ => {}
            }
        }
        Ok(block_shapes.len() as u32)
    }

    /// Read the next raw decompressed block into `self.out` for a host-side
    /// unpacker. Returns `BLOCK_VALUE` with one compressed-framed block in
    /// `out`, `BLOCK_NEED_MORE` when more bytes are required, or an error.
    pub fn block_next_raw(&mut self) -> R<u32> {
        loop {
            let avail = self.recv.len().saturating_sub(self.recv_pos);
            if avail < 8 {
                self.compact_recv();
                return Ok(BLOCK_NEED_MORE);
            }
            let p = self.recv_pos;
            let dec_len = u32::from_le_bytes([
                self.recv[p],
                self.recv[p + 1],
                self.recv[p + 2],
                self.recv[p + 3],
            ]) as usize;
            let comp_len = u32::from_le_bytes([
                self.recv[p + 4],
                self.recv[p + 5],
                self.recv[p + 6],
                self.recv[p + 7],
            ]) as usize;
            const MAX_BLOCK: usize = 64 * 1024 * 1024;
            if dec_len > MAX_BLOCK || comp_len > MAX_BLOCK {
                self.recv_pos = p + 8;
                self.compact_recv();
                continue;
            }
            let total = match 8usize.checked_add(comp_len) {
                Some(t) => t,
                None => {
                    self.recv_pos = p + 8;
                    self.compact_recv();
                    continue;
                }
            };
            if avail < total {
                self.compact_recv();
                return Ok(BLOCK_NEED_MORE);
            }
            if dec_len == 0 {
                self.recv_pos = p + total;
                self.compact_recv();
                continue;
            }
            if let Err(e) = self.ensure_out_len(dec_len) {
                self.recv_pos = p + total;
                self.compact_recv();
                return Err(e);
            }
            let compressed = &self.recv[p + 8..p + total];
            let dec = crate::lz4::decompress_into_checked(compressed, &mut self.out[..dec_len]);
            self.recv_pos = p + total;
            self.compact_recv();
            match dec {
                Ok(written) if written == dec_len => {
                    self.out_start = 0;
                    self.out_len = dec_len;
                    return Ok(BLOCK_VALUE);
                }
                _ => continue,
            }
        }
    }
}
