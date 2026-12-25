//! Tape -> msgpack encoding (normal records, sequential, dictionary).
//! Preorder tape means one linear pass.

use crate::bigint;
use crate::date;
use crate::error::{E_TAPE, R};
use crate::shape::ShapeCache;
use crate::tape::*;
use crate::util::{copy, copy_strings, hdr, put_int, put_num, put_str, reserve, str_end};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum EncodeMode {
    Normal,
    Sequential,
    Dict,
}

fn write_ext_data(o: &mut Vec<u8>, type_code: u8, payload: &[u8]) {
    match payload.len() {
        1 => o.extend_from_slice(&[0xd4, type_code]),
        2 => o.extend_from_slice(&[0xd5, type_code]),
        4 => o.extend_from_slice(&[0xd6, type_code]),
        8 => o.extend_from_slice(&[0xd7, type_code]),
        16 => o.extend_from_slice(&[0xd8, type_code]),
        n if n < 256 => o.extend_from_slice(&[0xc7, n as u8, type_code]),
        n if n < 65536 => {
            o.push(0xc8);
            o.extend_from_slice(&(n as u16).to_be_bytes());
            o.push(type_code);
        }
        n => {
            o.push(0xc9);
            o.extend_from_slice(&(n as u32).to_be_bytes());
            o.push(type_code);
        }
    }
    o.extend_from_slice(payload);
}

fn container_header(o: &mut Vec<u8>, n: usize, fix: u8, max: usize, t16: u8) -> R<()> {
    if n > MAX_PAYLOAD {
        return Err(E_TAPE);
    }
    hdr(o, n, fix, max, 0, t16);
    Ok(())
}

struct Enc<'a> {
    w: &'a [u32],
    f: &'a [f64],
    s: &'a [u8],
    b: &'a [u8],
    ascii: bool,
    mode: EncodeMode,
    shapes: &'a mut ShapeCache,
    seq_enc: &'a mut SeqEnc,
    dict: &'a mut DictState,
    dict_enc: &'a mut DictEncFrame,
    mp: &'a mut Vec<u8>,
    aux: &'a mut Vec<u8>,
    ep: u32,
    owner: [u32; 64],
    nrec: usize,
    fi: usize,
    si: usize,
    bi: usize,
    changed_shared: bool,
}

impl<'a> Enc<'a> {
    #[allow(clippy::too_many_arguments)]
    fn new(
        w: &'a [u32],
        f: &'a [f64],
        s: &'a [u8],
        b: &'a [u8],
        ascii: bool,
        mode: EncodeMode,
        shapes: &'a mut ShapeCache,
        seq_enc: &'a mut SeqEnc,
        dict: &'a mut DictState,
        dict_enc: &'a mut DictEncFrame,
        mp: &'a mut Vec<u8>,
        aux: &'a mut Vec<u8>,
    ) -> Self {
        let ep = if mode == EncodeMode::Normal {
            shapes.epoch = shapes.epoch.wrapping_add(1);
            if shapes.epoch == 0 {
                shapes.epoch = 1;
                for sh in shapes.shapes.iter_mut() {
                    sh.epoch = 0;
                }
            }
            shapes.epoch
        } else {
            0
        };
        if mode == EncodeMode::Dict {
            dict_enc.next = 0;
            dict_enc.by_enc.clear();
            for s in dict_enc.slots.iter_mut() {
                *s = None;
            }
        }
        Self {
            w,
            f,
            s,
            b,
            ascii,
            mode,
            shapes,
            seq_enc,
            dict,
            dict_enc,
            mp,
            aux,
            ep,
            owner: [u32::MAX; 64],
            nrec: 0,
            fi: 0,
            si: 0,
            bi: 0,
            changed_shared: false,
        }
    }

    fn record_hole(&mut self, offset: usize, len: usize) -> R<()> {
        if offset > u32::MAX as usize || len > u32::MAX as usize {
            return Err(E_TAPE);
        }
        if self.aux.is_empty() {
            reserve(self.aux, 8)?;
            self.aux.resize(8, 0);
        }
        reserve(self.aux, 8)?;
        self.aux.extend_from_slice(&(offset as u32).to_le_bytes());
        self.aux.extend_from_slice(&(len as u32).to_le_bytes());
        Ok(())
    }

    /// Encode one preorder subtree starting at word index `start` with
    /// `pending` values to consume. Returns the word index after the subtree.
    fn encode_subtree(&mut self, start: usize, mut pending: usize) -> R<usize> {
        let mut i = start;
        while pending > 0 {
            let wd = *self.w.get(i).ok_or(E_TAPE)?;
            i += 1;
            pending -= 1;
            let n = payload(wd);
            match wd & T_MASK {
                NULL => self.mp.push(0xc0),
                FALSE => self.mp.push(0xc2),
                TRUE => self.mp.push(0xc3),
                UNDEF => self.mp.extend_from_slice(&[0xd4, 0, 0]),
                INT => put_int(self.mp, int_payload(wd)),
                F64 => {
                    let v = *self.f.get(self.fi).ok_or(E_TAPE)?;
                    self.fi += 1;
                    put_num(self.mp, v);
                }
                STR => {
                    if n > MAX_PAYLOAD {
                        return Err(E_TAPE);
                    }
                    let len = if self.ascii {
                        if self.si + n > self.s.len() {
                            return Err(E_TAPE);
                        }
                        n
                    } else {
                        let end = str_end(self.s, self.si, n).ok_or(E_TAPE)?;
                        end - self.si
                    };
                    if len < 32 && self.s.len() - self.si >= 32 {
                        reserve(self.mp, 33)?;
                        let at = self.mp.len();
                        // Safety: 32 source bytes exist, 33 bytes are reserved, and
                        // only the `1 + len` initialized bytes become visible.
                        unsafe {
                            let dst = self.mp.as_mut_ptr().add(at);
                            *dst = 0xa0 | len as u8;
                            let src = self.s.as_ptr().add(self.si);
                            std::ptr::copy_nonoverlapping(src, dst.add(1), 32);
                            self.mp.set_len(at + 1 + len);
                        }
                    } else {
                        put_str(self.mp, &self.s[self.si..self.si + len]);
                    }
                    self.si += len;
                }
                ARR => {
                    container_header(self.mp, n, 0x90, 16, 0xdc)?;
                    pending = pending.checked_add(n).ok_or(E_TAPE)?;
                }
                OBJ => {
                    let key_count = self.shapes.shapes.get(n).ok_or(E_TAPE)?.keys.len();
                    pending = pending.checked_add(key_count).ok_or(E_TAPE)?;
                    match self.mode {
                        EncodeMode::Normal => {
                            let (epoch, slot) = {
                                let sh = self.shapes.shapes.get(n).ok_or(E_TAPE)?;
                                (sh.epoch, sh.slot)
                            };
                            if epoch == self.ep && self.owner[slot as usize] == n as u32 {
                                self.mp.push(0x40 | slot);
                            } else {
                                let k = self.nrec & 63;
                                self.nrec += 1;
                                self.owner[k] = n as u32;
                                let sh = &mut self.shapes.shapes[n];
                                sh.epoch = self.ep;
                                sh.slot = k as u8;
                                self.mp.extend_from_slice(&[0xd4, 0x72, 0x40 | k as u8]);
                                self.mp.extend_from_slice(&sh.enc);
                            }
                        }
                        EncodeMode::Sequential => {
                            let existing = {
                                let sh = self.shapes.shapes.get(n).ok_or(E_TAPE)?;
                                self.seq_enc.by_enc.get(sh.enc.as_slice()).copied()
                            };
                            if let Some(slot) = existing {
                                self.mp.push(0x40 | slot as u8);
                            } else {
                                let (enc, keys) = {
                                    let sh = self.shapes.shapes.get(n).ok_or(E_TAPE)?;
                                    (copy(sh.enc.as_slice())?, copy_strings(&sh.keys)?)
                                };
                                let slot = self.seq_enc.next;
                                self.seq_enc.next = (slot + 1) % 32;
                                if let Some(old) = self.seq_enc.slots[slot].take() {
                                    if self.seq_enc.by_enc.get(old.enc.as_slice()) == Some(&slot) {
                                        self.seq_enc.by_enc.remove(old.enc.as_slice());
                                    }
                                }
                                self.seq_enc.by_enc.insert(copy(enc.as_slice())?, slot);
                                self.seq_enc.slots[slot] = Some(SlotKeys {
                                    keys,
                                    enc: copy(enc.as_slice())?,
                                    cached: Some(n as u32),
                                });
                                self.mp.extend_from_slice(&[0xd4, 0x72, 0x40 | slot as u8]);
                                self.mp.extend_from_slice(&enc);
                            }
                        }
                        EncodeMode::Dict => {
                            let existing = {
                                let sh = self.shapes.shapes.get(n).ok_or(E_TAPE)?;
                                self.dict.by_enc.get(sh.enc.as_slice()).copied()
                            };
                            if let Some(idx) = existing {
                                self.mp.push(0x40 | idx as u8);
                            } else if self.dict.shared.len() < 32 {
                                let (enc, keys) = {
                                    let sh = self.shapes.shapes.get(n).ok_or(E_TAPE)?;
                                    (copy(sh.enc.as_slice())?, copy_strings(&sh.keys)?)
                                };
                                let idx = self.dict.shared.len();
                                self.dict.shared.push(SlotKeys {
                                    keys,
                                    enc: copy(enc.as_slice())?,
                                    cached: Some(n as u32),
                                });
                                self.dict.by_enc.insert(enc, idx);
                                self.changed_shared = true;
                                self.mp.push(0x40 | idx as u8);
                            } else {
                                let existing_slot = {
                                    let sh = self.shapes.shapes.get(n).ok_or(E_TAPE)?;
                                    self.dict_enc.by_enc.get(sh.enc.as_slice()).copied()
                                };
                                if let Some(slot) = existing_slot {
                                    self.mp.push(0x60 | slot as u8);
                                } else {
                                    let (enc, keys) = {
                                        let sh = self.shapes.shapes.get(n).ok_or(E_TAPE)?;
                                        (copy(sh.enc.as_slice())?, copy_strings(&sh.keys)?)
                                    };
                                    let slot = self.dict_enc.next & 31;
                                    self.dict_enc.next += 1;
                                    if let Some(old) = self.dict_enc.slots[slot].take() {
                                        if self.dict_enc.by_enc.get(old.enc.as_slice())
                                            == Some(&slot)
                                        {
                                            self.dict_enc.by_enc.remove(old.enc.as_slice());
                                        }
                                    }
                                    self.dict_enc.by_enc.insert(copy(enc.as_slice())?, slot);
                                    self.dict_enc.slots[slot] = Some(SlotKeys {
                                        keys,
                                        enc: copy(enc.as_slice())?,
                                        cached: Some(n as u32),
                                    });
                                    self.mp.extend_from_slice(&[0xd4, 0x72, 0x60 | slot as u8]);
                                    self.mp.extend_from_slice(&enc);
                                }
                            }
                        }
                    }
                }
                BIN => {
                    if n > MAX_PAYLOAD {
                        return Err(E_TAPE);
                    }
                    let end = self.bi.checked_add(n).ok_or(E_TAPE)?;
                    let bytes = self.b.get(self.bi..end).ok_or(E_TAPE)?;
                    hdr(self.mp, n, 0, 0, 0xc4, 0xc5);
                    self.mp.extend_from_slice(bytes);
                    self.bi = end;
                }
                DATE => {
                    let ms = *self.f.get(self.fi).ok_or(E_TAPE)?;
                    self.fi += 1;
                    date::encode_date(ms, self.mp);
                }
                BIGINT => {
                    if n > MAX_PAYLOAD || n == 0 {
                        return Err(E_TAPE);
                    }
                    let end = self.bi.checked_add(n).ok_or(E_TAPE)?;
                    let raw = self.b.get(self.bi..end).ok_or(E_TAPE)?;
                    self.bi = end;
                    let canon = bigint::canonical(raw);
                    if let Some(v) = bigint::to_i64(canon) {
                        self.mp.push(0xd3);
                        self.mp.extend_from_slice(&v.to_be_bytes());
                    } else if let Some(v) = bigint::to_u64(canon) {
                        self.mp.push(0xcf);
                        self.mp.extend_from_slice(&v.to_be_bytes());
                    } else if self.mode == EncodeMode::Sequential {
                        // Sequential FrameStream/BlockFrameStream packers use
                        // msgpackr's default moreTypes: false, which rejects
                        // BigInts outside the 64-bit range.
                        return Err(crate::error::E_UNSUPPORTED);
                    } else {
                        let payload_bytes = bigint::to_ext_payload(canon)?;
                        write_ext_data(self.mp, 0x42, &payload_bytes);
                    }
                }
                SET => {
                    if n > MAX_PAYLOAD {
                        return Err(E_TAPE);
                    }
                    if self.mode != EncodeMode::Sequential {
                        self.mp.extend_from_slice(&[0xd4, 0x73, 0x00]);
                    }
                    hdr(self.mp, n, 0x90, 16, 0, 0xdc);
                    pending = pending.checked_add(n).ok_or(E_TAPE)?;
                }
                TYPED => {
                    let raw_len = *self.w.get(i).ok_or(E_TAPE)?;
                    i += 1;
                    if n == STR_BYTES {
                        let len = raw_len as usize;
                        let end = self.si.checked_add(len).ok_or(E_TAPE)?;
                        let bytes = self.s.get(self.si..end).ok_or(E_TAPE)?;
                        put_str(self.mp, bytes);
                        self.si = end;
                        continue;
                    }
                    if n == BIN_HOST {
                        let len = raw_len as usize;
                        if len > MAX_PAYLOAD {
                            return Err(E_TAPE);
                        }
                        hdr(self.mp, len, 0, 0, 0xc4, 0xc5);
                        let offset = self.mp.len();
                        reserve(self.mp, len)?;
                        self.record_hole(offset, len)?;
                        // Safety: the hole bytes are written by the host before
                        // the encoder output is read or compressed.
                        unsafe {
                            self.mp.set_len(offset + len);
                        }
                        continue;
                    }
                    let len = raw_len as usize;
                    let code = n;
                    let end = self.bi.checked_add(len).ok_or(E_TAPE)?;
                    let bytes = self.b.get(self.bi..end).ok_or(E_TAPE)?;
                    self.bi = end;
                    if code >= 0x100 {
                        if code > 0x1ff {
                            return Err(E_TAPE);
                        }
                        write_ext_data(self.mp, (code & 0xff) as u8, bytes);
                    } else {
                        if code > 255 {
                            return Err(E_TAPE);
                        }
                        if self.mode == EncodeMode::Sequential {
                            hdr(self.mp, len, 0, 0, 0xc4, 0xc5);
                        } else {
                            let plen = len + 1;
                            if plen < 256 {
                                self.mp.extend_from_slice(&[0xc7, plen as u8]);
                            } else if plen < 65536 {
                                self.mp.push(0xc8);
                                self.mp.extend_from_slice(&(plen as u16).to_be_bytes());
                            } else {
                                self.mp.push(0xc9);
                                self.mp.extend_from_slice(&(plen as u32).to_be_bytes());
                            }
                            self.mp.extend_from_slice(&[0x74, code as u8]);
                        }
                        self.mp.extend_from_slice(bytes);
                    }
                }
                MAP => {
                    if n > MAX_PAYLOAD {
                        return Err(E_TAPE);
                    }
                    if n < 16 {
                        self.mp.push(0x80 | n as u8);
                    } else if n < 65536 {
                        self.mp.push(0xde);
                        self.mp.extend_from_slice(&(n as u16).to_be_bytes());
                    } else {
                        self.mp.push(0xdf);
                        self.mp.extend_from_slice(&(n as u32).to_be_bytes());
                    }
                    let children = n.checked_mul(2).ok_or(E_TAPE)?;
                    pending = pending.checked_add(children).ok_or(E_TAPE)?;
                }
                EXT => {
                    if n > 255 {
                        return Err(E_TAPE);
                    }
                    if i >= self.w.len() {
                        return Err(E_TAPE);
                    }
                    pending = pending.checked_add(1).ok_or(E_TAPE)?;
                    // Sequential streams follow msgpackr's moreTypes: false, so
                    // built-in Error/RegExp values are plain arrays.
                    if self.mode == EncodeMode::Sequential && (n == 0x65 || n == 0x78) {
                        continue;
                    }
                    self.mp.extend_from_slice(&[0xd4, n as u8, 0]);
                }
                _ => return Err(E_TAPE),
            }
        }
        Ok(i)
    }
}

/// Encode the current tape lanes into `self.mp`. Returns `true` when dictionary
/// encoding added new shared structures.
pub fn encode_tape(codec: &mut Codec, mode: EncodeMode) -> R<bool> {
    let ascii = codec.ascii;
    let Codec {
        w,
        f,
        s,
        b,
        shapes,
        mp,
        seq_enc,
        dict,
        dict_enc,
        aux,
        ..
    } = codec;
    mp.clear();
    aux.clear();
    let w: &[u32] = w;
    let f: &[f64] = f;
    let s: &[u8] = s;
    let b: &[u8] = b;
    let mut enc = Enc::new(
        w, f, s, b, ascii, mode, shapes, seq_enc, dict, dict_enc, mp, aux,
    );
    let end = enc.encode_subtree(0, 1)?;
    if end != w.len() || enc.fi != f.len() || enc.si != s.len() || enc.bi != b.len() {
        return Err(E_TAPE);
    }
    let changed_shared = enc.changed_shared;
    drop(enc);
    if !aux.is_empty() {
        let target = mp.as_ptr() as usize as u32;
        let count = ((aux.len() - 8) / 8) as u32;
        aux[0..4].copy_from_slice(&target.to_le_bytes());
        aux[4..8].copy_from_slice(&count.to_le_bytes());
    }
    Ok(changed_shared)
}

/// Encode a tape whose root is an ARR of sequential values, appending each
/// encoded value directly to `codec.block`. On error the block is unchanged.
pub fn encode_tape_many(codec: &mut Codec) -> R<u32> {
    let ascii = codec.ascii;
    let Codec {
        w,
        f,
        s,
        b,
        shapes,
        seq_enc,
        dict,
        dict_enc,
        block,
        aux,
        ..
    } = codec;
    aux.clear();
    let first = *w.first().ok_or(E_TAPE)?;
    if first & T_MASK != ARR {
        return Err(E_TAPE);
    }
    let count = payload(first);
    if count > 0x3fff_ffff {
        return Err(E_TAPE);
    }
    if count == 0 {
        if w.len() != 1 {
            return Err(E_TAPE);
        }
        return Ok(0);
    }
    let w_slice: &[u32] = w;
    let f_slice: &[f64] = f;
    let s_slice: &[u8] = s;
    let b_slice: &[u8] = b;
    let mut enc = Enc::new(
        w_slice,
        f_slice,
        s_slice,
        b_slice,
        ascii,
        EncodeMode::Sequential,
        shapes,
        seq_enc,
        dict,
        dict_enc,
        block,
        aux,
    );
    let mut i = 1usize;
    let mut failure = None;
    for _ in 0..count {
        let before = enc.mp.len();
        let aux_before = enc.aux.len();
        match enc.encode_subtree(i, 1) {
            Ok(next) => i = next,
            Err(e) => {
                enc.mp.truncate(before);
                enc.aux.truncate(aux_before);
                failure = Some(e);
                break;
            }
        }
    }
    if failure.is_none()
        && (i != w_slice.len()
            || enc.fi != f_slice.len()
            || enc.si != s_slice.len()
            || enc.bi != b_slice.len())
    {
        failure = Some(E_TAPE);
    }
    if failure.is_some() {
        // Later writes must re-emit record definitions for a clean stream.
        *enc.seq_enc = SeqEnc::default();
    }
    drop(enc);
    if !aux.is_empty() {
        let target = block.as_ptr() as usize as u32;
        let count = ((aux.len() - 8) / 8) as u32;
        aux[0..4].copy_from_slice(&target.to_le_bytes());
        aux[4..8].copy_from_slice(&count.to_le_bytes());
    }
    if let Some(e) = failure {
        return Err(e);
    }
    Ok(count as u32)
}
