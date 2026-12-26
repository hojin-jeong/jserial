//! Tape -> msgpack encoding (normal records, sequential, dictionary).
//! Preorder tape means one linear pass.

use crate::bigint;
use crate::date;
use crate::error::{E_TAPE, E_UTF8, R};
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

fn install_slot(
    slots: &mut [Option<SlotKeys>],
    by_enc: &mut std::collections::HashMap<Vec<u8>, usize>,
    slot: usize,
    enc: &[u8],
    n: u32,
) -> R<()> {
    let old = slots[slot].take();
    let mut map_key = None;
    if let Some(old_slot) = old.as_ref() {
        if by_enc.get(old_slot.enc.as_slice()) == Some(&slot) {
            if let Some((mut key, _)) = by_enc.remove_entry(old_slot.enc.as_slice()) {
                key.clear();
                reserve(&mut key, enc.len())?;
                key.extend_from_slice(enc);
                map_key = Some(key);
            }
        }
    }
    let slot_keys = fill_slot(old, enc, n)?;
    let key = match map_key {
        Some(k) => k,
        None => {
            let mut k = Vec::new();
            reserve(&mut k, enc.len())?;
            k.extend_from_slice(enc);
            k
        }
    };
    reserve(by_enc, 1)?;
    by_enc.insert(key, slot);
    slots[slot] = Some(slot_keys);
    Ok(())
}

fn fill_slot(slot: Option<SlotKeys>, enc: &[u8], n: u32) -> R<SlotKeys> {
    let mut slot_keys = match slot {
        Some(mut s) => {
            s.enc.clear();
            reserve(&mut s.enc, enc.len())?;
            s.enc.extend_from_slice(enc);
            s.keys.clear();
            s
        }
        None => {
            let mut e = Vec::new();
            reserve(&mut e, enc.len())?;
            e.extend_from_slice(enc);
            SlotKeys {
                keys: Vec::new(),
                enc: e,
                cached: None,
                enc_hash: 0,
            }
        }
    };
    slot_keys.cached = Some(n);
    slot_keys.enc_hash = enc_hash(enc);
    Ok(slot_keys)
}

pub(crate) fn enc_hash(enc: &[u8]) -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325u64;
    for &b in enc {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

fn set_slot(slots: &mut [Option<SlotKeys>], slot: usize, enc: &[u8], n: u32) -> R<()> {
    let target = slots.get_mut(slot).ok_or(E_TAPE)?;
    *target = Some(fill_slot(target.take(), enc, n)?);
    Ok(())
}

/// Read one `STR` key word of a `WIDE_REC` and return it with the new string
/// lane position. Validation and errors match every caller.
fn read_wide_key<'a>(
    w: &[u32],
    i: &mut usize,
    s: &'a [u8],
    si: usize,
    ascii: bool,
) -> R<(&'a str, usize)> {
    let kw = *w.get(*i).ok_or(E_TAPE)?;
    *i += 1;
    if kw & T_MASK != STR {
        return Err(E_TAPE);
    }
    let units = payload(kw);
    if units > MAX_PAYLOAD {
        return Err(E_TAPE);
    }
    let end = si.checked_add(units).ok_or(E_TAPE)?;
    let len = if ascii {
        if end > s.len() {
            return Err(E_TAPE);
        }
        units
    } else {
        str_end(s, si, units).ok_or(E_TAPE)? - si
    };
    let bytes = &s[si..si + len];
    let key = std::str::from_utf8(bytes).map_err(|_| E_UTF8)?;
    Ok((key, si + len))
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
    /// Length of the binary at the end of `b` that stays there, else 0.
    tail: usize,
    /// Where that binary belongs in `mp`.
    split: Option<usize>,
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
        tail: usize,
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
            tail,
            split: None,
            ep,
            owner: [u32::MAX; 64],
            nrec: 0,
            fi: 0,
            si: 0,
            bi: 0,
            changed_shared: false,
        }
    }

    /// Reserve `extra` output bytes plus the most that the tape from word `i` on
    /// can add: 5 bytes per word, 4 more per float, and the string and binary
    /// bytes. Tokens that can exceed this call it again once the output holds
    /// `LARGE_BUFFER`, so a large buffer never has to double.
    #[inline]
    fn room(&mut self, i: usize, extra: usize) -> R<()> {
        let rest = ((self.w.len() - i) * 5)
            .saturating_add((self.f.len() - self.fi) * 4)
            .saturating_add(self.s.len() - self.si)
            .saturating_add((self.b.len() - self.bi).saturating_sub(self.tail))
            .saturating_add(64);
        reserve(self.mp, rest.saturating_add(extra))
    }

    /// `room` for a few bytes beyond the tape bound. A small output may double.
    #[inline(always)]
    fn extra(&mut self, i: usize, n: usize) -> R<()> {
        if self.mp.capacity() < crate::util::LARGE_BUFFER {
            return Ok(());
        }
        self.room(i, n)
    }

    #[inline(always)]
    fn encode_record(&mut self, n: usize, i: usize) -> R<()> {
        match self.mode {
            EncodeMode::Normal => {
                let (epoch, slot) = {
                    let sh = self.shapes.shapes.get(n).ok_or(E_TAPE)?;
                    (sh.epoch, sh.slot)
                };
                if epoch == self.ep && self.owner[slot as usize] == n as u32 {
                    self.mp.push(0x40 | slot);
                } else {
                    let def = self.shapes.shapes[n].enc.len();
                    self.extra(i, def)?;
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
                let cached = {
                    let sh = self.shapes.shapes.get(n).ok_or(E_TAPE)?;
                    let slot = sh.seq_slot as usize;
                    if slot < 32
                        && self
                            .seq_enc
                            .slots
                            .get(slot)
                            .and_then(|s| s.as_ref())
                            .and_then(|s| s.cached)
                            == Some(n as u32)
                    {
                        Some(slot)
                    } else {
                        None
                    }
                };
                let existing = cached.or_else(|| {
                    let sh = self.shapes.shapes.get(n).ok_or(E_TAPE).ok()?;
                    let slot = self.seq_enc.by_enc.get(sh.enc.as_slice()).copied()?;
                    if slot < 32
                        && self
                            .seq_enc
                            .slots
                            .get(slot)
                            .and_then(|s| s.as_ref())
                            .is_some()
                    {
                        if let Some(s) = self.seq_enc.slots[slot].as_mut() {
                            s.cached = Some(n as u32);
                        }
                        self.shapes.shapes[n].seq_slot = slot as u8;
                        Some(slot)
                    } else {
                        None
                    }
                });
                if let Some(slot) = existing {
                    self.mp.push(0x40 | slot as u8);
                } else {
                    let len = self.shapes.shapes.get(n).ok_or(E_TAPE)?.enc.len();
                    self.extra(i, len)?;
                    let shape = &mut self.shapes.shapes[n];
                    let slot = self.seq_enc.next;
                    self.seq_enc.next = (slot + 1) & 31;
                    install_slot(
                        &mut self.seq_enc.slots,
                        &mut self.seq_enc.by_enc,
                        slot,
                        &shape.enc,
                        n as u32,
                    )?;
                    shape.seq_slot = slot as u8;
                    self.mp.extend_from_slice(&[0xd4, 0x72, 0x40 | slot as u8]);
                    self.mp.extend_from_slice(&shape.enc);
                }
            }
            EncodeMode::Dict => {
                let cached = {
                    let sh = self.shapes.shapes.get(n).ok_or(E_TAPE)?;
                    let idx = sh.dict_slot as usize;
                    if idx < self.dict.shared.len()
                        && self.dict.shared[idx].cached == Some(n as u32)
                    {
                        Some(idx)
                    } else {
                        None
                    }
                };
                let existing = cached.or_else(|| {
                    let sh = self.shapes.shapes.get(n).ok_or(E_TAPE).ok()?;
                    let idx = self.dict.by_enc.get(sh.enc.as_slice()).copied()?;
                    if idx < self.dict.shared.len() {
                        self.dict.shared[idx].cached = Some(n as u32);
                        self.shapes.shapes[n].dict_slot = idx as u8;
                        Some(idx)
                    } else {
                        None
                    }
                });
                if let Some(idx) = existing {
                    self.mp.push(0x40 | idx as u8);
                } else if self.dict.shared.len() < 32 {
                    let (enc, keys) = {
                        let sh = self.shapes.shapes.get(n).ok_or(E_TAPE)?;
                        (copy(sh.enc.as_slice())?, copy_strings(&sh.keys)?)
                    };
                    let idx = self.dict.shared.len();
                    let shared_hash = enc_hash(&enc);
                    self.dict.shared.push(SlotKeys {
                        keys,
                        enc: copy(enc.as_slice())?,
                        cached: Some(n as u32),
                        enc_hash: shared_hash,
                    });
                    self.dict.by_enc.insert(enc, idx);
                    self.shapes.shapes[n].dict_slot = idx as u8;
                    self.changed_shared = true;
                    self.mp.push(0x40 | idx as u8);
                } else {
                    let enc = &self.shapes.shapes.get(n).ok_or(E_TAPE)?.enc;
                    let query_hash = enc_hash(enc);
                    let existing_slot = self
                        .dict_enc
                        .slots
                        .iter()
                        .position(|s| {
                            s.as_ref().is_some_and(|s| {
                                match s.cached {
                                    Some(id) if id == n as u32 => true,
                                    _ => s.enc_hash == query_hash && s.enc == *enc,
                                }
                            })
                        });
                    if let Some(slot) = existing_slot {
                        self.mp.push(0x60 | slot as u8);
                    } else {
                        let len = enc.len();
                        self.extra(i, len)?;
                        let enc = &self.shapes.shapes[n].enc;
                        let slot = self.dict_enc.next & 31;
                        self.dict_enc.next += 1;
                        set_slot(&mut self.dict_enc.slots, slot, enc, n as u32)?;
                        self.mp.extend_from_slice(&[0xd4, 0x72, 0x60 | slot as u8]);
                        self.mp.extend_from_slice(enc);
                    }
                }
            }
        }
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
                    if n > MAX_PAYLOAD {
                        return Err(E_TAPE);
                    }
                    hdr(self.mp, n, 0x90, 16, 0, 0xdc);
                    pending = pending.checked_add(n).ok_or(E_TAPE)?;
                }
                OBJ => {
                    let key_count = self.shapes.shapes.get(n).ok_or(E_TAPE)?.keys.len();
                    pending = pending.checked_add(key_count).ok_or(E_TAPE)?;
                    self.encode_record(n, i)?;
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
                    self.extra(i, 16)?;
                    date::encode_date(ms, self.mp);
                }
                BIGINT => {
                    if n > MAX_PAYLOAD || n == 0 {
                        return Err(E_TAPE);
                    }
                    let end = self.bi.checked_add(n).ok_or(E_TAPE)?;
                    let raw = self.b.get(self.bi..end).ok_or(E_TAPE)?;
                    self.extra(i, 16)?;
                    self.bi = end;
                    if n == 8 {
                        // Already the big-endian i64 payload.
                        self.mp.push(0xd3);
                        self.mp.extend_from_slice(raw);
                        continue;
                    }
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
                    self.extra(i, 8)?;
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
                    if n == BIN_ROOMY {
                        let len = raw_len as usize;
                        let start = self.bi.checked_add(BIN_ROOM).ok_or(E_TAPE)?;
                        let end = start.checked_add(len).ok_or(E_TAPE)?;
                        let bytes = self.b.get(start..end).ok_or(E_TAPE)?;
                        hdr(self.mp, len, 0, 0, 0xc4, 0xc5);
                        if len == self.tail && end == self.b.len() {
                            self.split = Some(self.mp.len());
                            self.tail = 0;
                        } else {
                            self.mp.extend_from_slice(bytes);
                        }
                        self.bi = end;
                        continue;
                    }
                    if n == BIN_LONG {
                        let len = raw_len as usize;
                        let end = self.bi.checked_add(len).ok_or(E_TAPE)?;
                        let bytes = self.b.get(self.bi..end).ok_or(E_TAPE)?;
                        hdr(self.mp, len, 0, 0, 0xc4, 0xc5);
                        self.mp.extend_from_slice(bytes);
                        self.bi = end;
                        continue;
                    }
                    if n == WIDE_REC {
                        let key_count = raw_len as usize;
                        if key_count > MAX_PAYLOAD {
                            return Err(E_TAPE);
                        }
                        let seq_direct = self.mode == EncodeMode::Sequential
                            && self.shapes.shapes.len() >= crate::shape::MAX_SHAPES;
                        if self.mode == EncodeMode::Normal || seq_direct {
                            let slot = if seq_direct {
                                let s = self.seq_enc.next & 31;
                                self.seq_enc.next = (s + 1) & 31;
                                s
                            } else {
                                let k = self.nrec & 63;
                                self.nrec += 1;
                                self.owner[k] = u32::MAX;
                                k
                            };
                            reserve(self.mp, 8)?;
                            self.mp.extend_from_slice(&[0xd4, 0x72, 0x40 | slot as u8]);
                            hdr(self.mp, key_count, 0x90, 16, 0, 0xdc);
                            for _ in 0..key_count {
                                let (key, end) =
                                    read_wide_key(self.w, &mut i, self.s, self.si, self.ascii)?;
                                reserve(self.mp, 5 + key.len())?;
                                put_str(self.mp, key.as_bytes());
                                self.si = end;
                            }
                            if seq_direct {
                                // The slot now holds a definition nobody looks up.
                                if let Some(old) = self.seq_enc.slots[slot].take() {
                                    if self.seq_enc.by_enc.get(&old.enc) == Some(&slot) {
                                        self.seq_enc.by_enc.remove(&old.enc);
                                    }
                                }
                                self.shapes.over = true;
                            }
                            pending = pending.checked_add(key_count).ok_or(E_TAPE)?;
                            continue;
                        }
                        if self.mode == EncodeMode::Dict && self.dict.shared.len() >= 32 {
                            let start = self.mp.len();
                            reserve(self.mp, 11)?;
                            self.mp.extend_from_slice(&[0, 0, 0]);
                            hdr(self.mp, key_count, 0x90, 16, 0, 0xdc);
                            for _ in 0..key_count {
                                let (key, end) =
                                    read_wide_key(self.w, &mut i, self.s, self.si, self.ascii)?;
                                reserve(self.mp, 5 + key.len())?;
                                put_str(self.mp, key.as_bytes());
                                self.si = end;
                            }
                            let enc_start = start + 3;
                            if let Some(idx) =
                                self.dict.by_enc.get(self.mp[enc_start..].as_ref()).copied()
                            {
                                self.mp.truncate(start);
                                self.mp.push(0x40 | idx as u8);
                                pending = pending.checked_add(key_count).ok_or(E_TAPE)?;
                                continue;
                            }
                            let slot = self.dict_enc.next & 31;
                            self.dict_enc.next += 1;
                            self.mp[start..start + 3].copy_from_slice(&[
                                0xd4,
                                0x72,
                                0x60 | slot as u8,
                            ]);
                            let enc = &self.mp[enc_start..];
                            set_slot(&mut self.dict_enc.slots, slot, enc, u32::MAX)?;
                            pending = pending.checked_add(key_count).ok_or(E_TAPE)?;
                            continue;
                        }
                        let mut keys: Vec<String> = Vec::new();
                        reserve(&mut keys, key_count)?;
                        for _ in 0..key_count {
                            let (key, end) =
                                read_wide_key(self.w, &mut i, self.s, self.si, self.ascii)?;
                            keys.push(copy(key)?);
                            self.si = end;
                        }
                        let id = self.shapes.intern_keys(keys)? as usize;
                        pending = pending.checked_add(key_count).ok_or(E_TAPE)?;
                        self.encode_record(id, i)?;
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
        tail,
        around,
        ..
    } = codec;
    mp.clear();
    // Building around the last binary pays off while the rest is smaller.
    let rest = (w.len() * 5 + f.len() * 4 + s.len() + b.len()).saturating_sub(*tail);
    let tail = std::mem::take(tail);
    let tail = if rest <= tail { tail } else { 0 };
    let bin_at = b.len().saturating_sub(tail);
    let w: &[u32] = w;
    let f: &[f64] = f;
    let s: &[u8] = s;
    let mut enc = Enc::new(
        w, f, s, b, ascii, mode, shapes, seq_enc, dict, dict_enc, mp, tail,
    );
    enc.room(0, 0)?;
    let end = enc.encode_subtree(0, 1)?;
    if end != w.len() || enc.fi != f.len() || enc.si != s.len() || enc.bi != b.len() {
        return Err(E_TAPE);
    }
    let changed_shared = enc.changed_shared;
    *around = match enc.split {
        Some(split) => Some(build_around(mp, b, split, bin_at)?),
        None => None,
    };
    Ok(changed_shared)
}

/// Put the output `mp`, cut at `split`, around the binary that starts at
/// `bin_at` and ends `b`. Returns where the whole output starts in `b`.
fn build_around(mp: &[u8], b: &mut Vec<u8>, split: usize, bin_at: usize) -> R<usize> {
    let (head, rest) = mp.split_at(split);
    reserve(b, rest.len() + split.saturating_sub(bin_at))?;
    b.extend_from_slice(rest);
    let start = bin_at.saturating_sub(split);
    if split <= bin_at {
        b[start..bin_at].copy_from_slice(head);
    } else {
        b.splice(..bin_at, head.iter().copied());
    }
    Ok(start)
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
        ..
    } = codec;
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
        0,
    );
    enc.room(1, 0)?;
    let mut i = 1usize;
    let mut failure = None;
    for _ in 0..count {
        let before = enc.mp.len();
        match enc.encode_subtree(i, 1) {
            Ok(next) => i = next,
            Err(e) => {
                enc.mp.truncate(before);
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
    if let Some(e) = failure {
        return Err(e);
    }
    Ok(count as u32)
}
