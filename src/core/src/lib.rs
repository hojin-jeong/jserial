//! jserial core: msgpack, record structures, LZ4 framing, sequential blocks,
//! dictionary state and tape<->JSON conversion.
//!
//! The pure Rust API in this module is used by the native Rust binding; the
//! C ABI exports in `abi` are shared by the JS and Go hosts.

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

use crate::decode::{decode_frame_to_tape, decode_one_from_mp, DecodeMode};
use crate::encode::{encode_tape, EncodeMode};
use crate::error::*;
use crate::tape::{
    payload, Codec as InnerCodec, SlotKeys, ARR, BIN_REF, EXT, MAP, OBJ, SET, STR, TYPED, T_MASK,
};
use crate::util::{hdr, put_str, str_end};

#[cfg(target_arch = "wasm32")]
#[global_allocator]
static ALLOC: talc::wasm::WasmDynamicTalc = talc::wasm::new_wasm_dynamic_allocator();

/// Result of `block_next`: no complete value yet, one value decoded, or an error.
pub(crate) const BLOCK_NEED_MORE: u32 = 0;
pub(crate) const BLOCK_VALUE: u32 = 1;

impl InnerCodec {
    fn ensure_out_len(&mut self, need: usize) -> R<()> {
        if self.out.len() < need {
            let add = need - self.out.len();
            if self.out.try_reserve(add).is_err() {
                return Err(E_ALLOC);
            }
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
        self.ensure_out_len(bound)?;
        let (start, total) = lz4::compress_frame_into(&self.mp, &mut self.out)?;
        self.out_start = start;
        self.out_len = total;
        Ok(())
    }

    /// Encode the current tape lanes into a jserial frame in `self.out`.
    /// Returns whether dictionary encoding added shared structures.
    pub fn encode_frame(&mut self, mode: EncodeMode) -> R<bool> {
        let changed = encode_tape(self, mode)?;
        match self.compress_mp_frame() {
            Ok(()) => Ok(changed),
            Err(e) => {
                self.out_len = 0;
                Err(e)
            }
        }
    }

    /// Decode a jserial frame into the tape lanes.
    pub fn decode_frame(&mut self, frame: &[u8], mode: DecodeMode) -> R<()> {
        match decode_frame_to_tape(self, frame, mode) {
            Ok(()) => {
                self.shapes.mark_over();
                Ok(())
            }
            Err(e) => {
                if self.shapes.is_over() {
                    self.clear_shapes();
                }
                Err(e)
            }
        }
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
        let res = decode_frame_to_tape(self, frame, DecodeMode::Normal)
            .and_then(|()| json::json_out(self));
        self.clear_shapes();
        if res.is_err() {
            self.json.clear();
        }
        res
    }

    /// Build the dictionary shared-structures frame in `self.out`.
    pub fn dict_save_frame(&mut self) -> R<()> {
        let mp = &mut self.mp;
        mp.clear();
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
        if let Err(e) = decode_frame_to_tape(self, frame, DecodeMode::Normal) {
            if self.shapes.is_over() {
                self.clear_shapes();
            }
            return Err(e);
        }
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
        if slots.try_reserve(n).is_err() {
            return Err(E_ALLOC);
        }
        let mut by_enc = std::collections::HashMap::new();
        if by_enc.try_reserve(n).is_err() {
            return Err(E_ALLOC);
        }
        for idx in 0..n {
            let wa = *w.get(wi).ok_or(E_DICT)?;
            if wa & T_MASK != ARR {
                return Err(E_DICT);
            }
            wi += 1;
            let k = payload(wa);
            let mut keys: Vec<String> = Vec::new();
            if keys.try_reserve(k).is_err() {
                return Err(E_ALLOC);
            }
            let mut enc = Vec::new();
            if enc.try_reserve(5).is_err() {
                return Err(E_ALLOC);
            }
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
                if enc.try_reserve(need).is_err() {
                    return Err(E_ALLOC);
                }
                put_str(&mut enc, key.as_bytes());
                let mut owned = String::new();
                if owned.try_reserve(key.len()).is_err() {
                    return Err(E_ALLOC);
                }
                owned.push_str(key);
                keys.push(owned);
                si = end;
            }
            let mut enc_key = Vec::new();
            if enc_key.try_reserve(enc.len()).is_err() {
                return Err(E_ALLOC);
            }
            enc_key.extend_from_slice(&enc);
            by_enc.insert(enc_key, idx);
            slots.push(SlotKeys {
                keys,
                enc,
                cached: None,
            });
        }
        if wi != w.len() || si != s.len() || !self.f.is_empty() || !self.b.is_empty() {
            return Err(E_DICT);
        }
        self.dict.shared = slots;
        self.dict.by_enc = by_enc;
        self.dict.loaded = true;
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
            if self.block.try_reserve(self.mp.len()).is_err() {
                return Err(E_ALLOC);
            }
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
        if self.block.try_reserve(mp.len()).is_err() {
            return Err(E_ALLOC);
        }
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
        if self.recv.try_reserve(len).is_err() {
            return Err(E_ALLOC);
        }
        let at = self.recv.len();
        self.recv.resize(at + len, 0);
        Ok(unsafe { self.recv.as_mut_ptr().add(at) })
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
                if self.block_mp.try_reserve(dec_len - have).is_err() {
                    return Err(E_ALLOC);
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

    /// Decode the next value from buffered BlockFrameStream data.
    /// Returns `BLOCK_VALUE` after decoding one value into the tape lanes,
    /// `BLOCK_NEED_MORE` when more bytes are required, or an error status.
    pub fn block_next(&mut self) -> R<u32> {
        loop {
            if self.block_pos < self.block_len {
                let start = self.block_pos;
                let len = self.block_len;
                let mp = std::mem::take(&mut self.block_mp);
                let res = decode_one_from_mp(self, &mp[..len], start, DecodeMode::Sequential);
                self.block_mp = mp;
                match res {
                    Ok(p) => {
                        self.block_pos = p;
                        return Ok(BLOCK_VALUE);
                    }
                    Err(e) => {
                        self.block_len = 0;
                        self.block_pos = 0;
                        return Err(e);
                    }
                }
            }
            if !self.load_block()? {
                return Ok(BLOCK_NEED_MORE);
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
            ..
        } = self;
        block_shapes.clear();
        let nshapes = shapes.shapes.len();
        if block_shapes.try_reserve(nshapes).is_err() {
            return Err(E_ALLOC);
        }
        let mut seen = Vec::new();
        if seen.try_reserve(nshapes).is_err() {
            return Err(E_ALLOC);
        }
        seen.resize(nshapes, false);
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
                TYPED => i += if n == BIN_REF { 2 } else { 1 },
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
            self.ensure_out_len(dec_len)?;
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
