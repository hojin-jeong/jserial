//! Tape -> msgpack encoding (normal records, sequential, dictionary).
//! Preorder tape means one linear pass.

use crate::bigint;
use crate::date;
use crate::error::{E_TAPE, R};
use crate::tape::*;
use crate::util::{hdr, put_num, put_str, str_end};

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

/// Encode the current tape lanes into `self.mp`. Returns `true` when dictionary
/// encoding added new shared structures.
pub fn encode_tape(codec: &mut Codec, mode: EncodeMode) -> R<bool> {
    let mut changed_shared = false;
    let ascii = codec.ascii;
    let ep = if mode == EncodeMode::Normal {
        let c = &mut codec.shapes;
        c.epoch = c.epoch.wrapping_add(1);
        if c.epoch == 0 {
            c.epoch = 1;
            for sh in c.shapes.iter_mut() {
                sh.epoch = 0;
            }
        }
        c.epoch
    } else {
        0
    };
    let mut owner = [u32::MAX; 64];
    let mut nrec = 0usize;

    if mode == EncodeMode::Dict {
        codec.dict_enc.next = 0;
        codec.dict_enc.by_enc.clear();
        for s in codec.dict_enc.slots.iter_mut() {
            *s = None;
        }
    }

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
        ..
    } = codec;
    mp.clear();
    let (mut fi, mut si, mut bi) = (0usize, 0usize, 0usize);
    let mut i = 0usize;
    while i < w.len() {
        let wd = w[i];
        i += 1;
        let n = payload(wd);
        match wd & T_MASK {
            NULL => mp.push(0xc0),
            FALSE => mp.push(0xc2),
            TRUE => mp.push(0xc3),
            UNDEF => mp.extend_from_slice(&[0xd4, 0, 0]),
            INT => put_num(mp, int_payload(wd) as f64),
            F64 => {
                let v = *f.get(fi).ok_or(E_TAPE)?;
                fi += 1;
                put_num(mp, v);
            }
            STR => {
                if n > MAX_PAYLOAD {
                    return Err(E_TAPE);
                }
                let len = if ascii {
                    if si + n > s.len() {
                        return Err(E_TAPE);
                    }
                    n
                } else {
                    let end = str_end(s, si, n).ok_or(E_TAPE)?;
                    end - si
                };
                put_str(mp, &s[si..si + len]);
                si += len;
            }
            ARR => container_header(mp, n, 0x90, 16, 0xdc)?,
            OBJ => {
                let sh = shapes.shapes.get(n).ok_or(E_TAPE)?;
                match mode {
                    EncodeMode::Normal => {
                        if sh.epoch == ep && owner[sh.slot as usize] == n as u32 {
                            mp.push(0x40 | sh.slot);
                        } else {
                            let k = nrec & 63;
                            nrec += 1;
                            owner[k] = n as u32;
                            let sh = &mut shapes.shapes[n];
                            sh.epoch = ep;
                            sh.slot = k as u8;
                            mp.extend_from_slice(&[0xd4, 0x72, 0x40 | k as u8]);
                            mp.extend_from_slice(&sh.enc);
                        }
                    }
                    EncodeMode::Sequential => {
                        if let Some(&slot) = seq_enc.by_enc.get(sh.enc.as_slice()) {
                            mp.push(0x40 | slot as u8);
                        } else {
                            let slot = seq_enc.next;
                            seq_enc.next = (slot + 1) % 32;
                            if let Some(old) = seq_enc.slots[slot].take() {
                                if seq_enc.by_enc.get(old.enc.as_slice()) == Some(&slot) {
                                    seq_enc.by_enc.remove(old.enc.as_slice());
                                }
                            }
                            seq_enc.by_enc.insert(sh.enc.clone(), slot);
                            seq_enc.slots[slot] = Some(SlotKeys {
                                keys: sh.keys.clone(),
                                enc: sh.enc.clone(),
                                cached: Some(n as u32),
                            });
                            mp.extend_from_slice(&[0xd4, 0x72, 0x40 | slot as u8]);
                            mp.extend_from_slice(&sh.enc);
                        }
                    }
                    EncodeMode::Dict => {
                        if let Some(&idx) = dict.by_enc.get(sh.enc.as_slice()) {
                            mp.push(0x40 | idx as u8);
                        } else if dict.shared.len() < 32 {
                            let idx = dict.shared.len();
                            dict.shared.push(SlotKeys {
                                keys: sh.keys.clone(),
                                enc: sh.enc.clone(),
                                cached: Some(n as u32),
                            });
                            dict.by_enc.insert(sh.enc.clone(), idx);
                            changed_shared = true;
                            mp.push(0x40 | idx as u8);
                        } else if let Some(&slot) = dict_enc.by_enc.get(sh.enc.as_slice()) {
                            mp.push(0x60 | slot as u8);
                        } else {
                            let slot = dict_enc.next & 31;
                            dict_enc.next += 1;
                            if let Some(old) = dict_enc.slots[slot].take() {
                                if dict_enc.by_enc.get(old.enc.as_slice()) == Some(&slot) {
                                    dict_enc.by_enc.remove(old.enc.as_slice());
                                }
                            }
                            dict_enc.by_enc.insert(sh.enc.clone(), slot);
                            dict_enc.slots[slot] = Some(SlotKeys {
                                keys: sh.keys.clone(),
                                enc: sh.enc.clone(),
                                cached: Some(n as u32),
                            });
                            mp.extend_from_slice(&[0xd4, 0x72, 0x60 | slot as u8]);
                            mp.extend_from_slice(&sh.enc);
                        }
                    }
                }
            }
            BIN => {
                if n > MAX_PAYLOAD {
                    return Err(E_TAPE);
                }
                let end = bi.checked_add(n).ok_or(E_TAPE)?;
                let bytes = b.get(bi..end).ok_or(E_TAPE)?;
                hdr(mp, n, 0, 0, 0xc4, 0xc5);
                mp.extend_from_slice(bytes);
                bi = end;
            }
            DATE => {
                let ms = *f.get(fi).ok_or(E_TAPE)?;
                fi += 1;
                date::encode_date(ms, mp);
            }
            BIGINT => {
                if n > MAX_PAYLOAD || n == 0 {
                    return Err(E_TAPE);
                }
                let end = bi.checked_add(n).ok_or(E_TAPE)?;
                let raw = b.get(bi..end).ok_or(E_TAPE)?;
                bi = end;
                let canon = bigint::canonicalize(raw);
                if let Some(v) = bigint::to_i64(&canon) {
                    mp.push(0xd3);
                    mp.extend_from_slice(&v.to_be_bytes());
                } else if let Some(v) = bigint::to_u64(&canon) {
                    mp.push(0xcf);
                    mp.extend_from_slice(&v.to_be_bytes());
                } else if mode == EncodeMode::Sequential {
                    // Sequential FrameStream/BlockFrameStream packers use
                    // msgpackr's default moreTypes: false, which rejects
                    // BigInts outside the 64-bit range.
                    return Err(crate::error::E_UNSUPPORTED);
                } else {
                    let payload_bytes = bigint::to_ext_payload(&canon);
                    write_ext_data(mp, 0x42, &payload_bytes);
                }
            }
            SET => {
                if n > MAX_PAYLOAD {
                    return Err(E_TAPE);
                }
                if mode != EncodeMode::Sequential {
                    mp.extend_from_slice(&[0xd4, 0x73, 0x00]);
                }
                hdr(mp, n, 0x90, 16, 0, 0xdc);
            }
            TYPED => {
                let raw_len = *w.get(i).ok_or(E_TAPE)?;
                i += 1;
                let len = raw_len as usize;
                let code = n;
                if code > 255 {
                    return Err(E_TAPE);
                }
                let end = bi.checked_add(len).ok_or(E_TAPE)?;
                let bytes = b.get(bi..end).ok_or(E_TAPE)?;
                bi = end;
                if mode == EncodeMode::Sequential {
                    hdr(mp, len, 0, 0, 0xc4, 0xc5);
                } else {
                    let plen = len + 1;
                    if plen < 256 {
                        mp.extend_from_slice(&[0xc7, plen as u8]);
                    } else if plen < 65536 {
                        mp.push(0xc8);
                        mp.extend_from_slice(&(plen as u16).to_be_bytes());
                    } else {
                        mp.push(0xc9);
                        mp.extend_from_slice(&(plen as u32).to_be_bytes());
                    }
                    mp.extend_from_slice(&[0x74, code as u8]);
                }
                mp.extend_from_slice(bytes);
            }
            MAP => {
                if n > MAX_PAYLOAD {
                    return Err(E_TAPE);
                }
                if n < 16 {
                    mp.push(0x80 | n as u8);
                } else if n < 65536 {
                    mp.push(0xde);
                    mp.extend_from_slice(&(n as u16).to_be_bytes());
                } else {
                    mp.push(0xdf);
                    mp.extend_from_slice(&(n as u32).to_be_bytes());
                }
            }
            EXT => {
                if n > 255 {
                    return Err(E_TAPE);
                }
                if i >= w.len() {
                    return Err(E_TAPE);
                }
                // Sequential streams follow msgpackr's moreTypes: false, so
                // built-in Error/RegExp values are plain arrays.
                if mode == EncodeMode::Sequential && (n == 0x65 || n == 0x78) {
                    continue;
                }
                mp.extend_from_slice(&[0xd4, n as u8, 0]);
            }
            _ => return Err(E_TAPE),
        }
    }
    if fi != f.len() || si != s.len() || bi != b.len() {
        return Err(E_TAPE);
    }
    Ok(changed_shared)
}
