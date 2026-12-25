//! Streaming jserial frame parsing over a WASM receive buffer.
//!
//! The host feeds raw transport chunks and asks for one decoded value at a
//! time. Header parsing, 64 MiB policy checks (via the host-supplied limit) and
//! frame extraction all happen here.

use crate::decode::{decode_frame_to_tape, DecodeMode};
use crate::error::{E_ALLOC, R};
use crate::tape::Codec;
use crate::util::reserve;

pub const FRAME_NEED_MORE: u32 = 0;
pub const FRAME_VALUE: u32 = 1;
pub const FRAME_TOO_LARGE: u32 = 2;

enum Header {
    Incomplete,
    TooLarge,
    Complete { total: usize },
}

fn parse_header(buf: &[u8], offset: usize, max_data: usize) -> Header {
    let avail = buf.len().saturating_sub(offset);
    if avail < 2 {
        return Header::Incomplete;
    }
    let n0 = buf[offset] as usize;
    let n1 = buf[offset + 1] as usize;
    let header_size = 2 + n0 + n1;
    if avail < header_size {
        return Header::Incomplete;
    }
    let mut data_size: u64 = 0;
    let data_offset = offset + 2 + n0;
    for i in 0..n1 {
        data_size = (data_size << 8) | buf[data_offset + i] as u64;
        if data_size > max_data as u64 {
            return Header::TooLarge;
        }
    }
    let total = match header_size.checked_add(data_size as usize) {
        Some(t) => t,
        None => return Header::TooLarge,
    };
    Header::Complete { total }
}

pub fn header_status(buf: &[u8], offset: usize, max_data: usize) -> u32 {
    match parse_header(buf, offset, max_data) {
        Header::Incomplete => 0,
        Header::TooLarge => u32::MAX,
        Header::Complete { total } => {
            if total > u32::MAX as usize {
                u32::MAX
            } else {
                total as u32
            }
        }
    }
}

impl Codec {
    /// Bytes buffered in an incomplete frame.
    pub fn frame_pending(&self) -> usize {
        self.frame_recv.len().saturating_sub(self.frame_pos)
    }

    /// Drop consumed frames, reserve `len` bytes for the next chunk and return
    /// the destination pointer (null when allocation fails).
    pub fn frame_begin(&mut self, len: usize) -> *mut u8 {
        if self.frame_pos > 0 {
            let total = self.frame_recv.len();
            if self.frame_pos >= total {
                self.frame_recv.clear();
            } else {
                self.frame_recv.copy_within(self.frame_pos.., 0);
                self.frame_recv.truncate(total - self.frame_pos);
            }
            self.frame_pos = 0;
        }
        if reserve(&mut self.frame_recv, len).is_err() {
            return std::ptr::null_mut();
        }
        let at = self.frame_recv.len();
        // Safety: `reserve` guarantees `len` spare bytes starting at `at`.
        unsafe { self.frame_recv.as_mut_ptr().add(at) }
    }

    /// Mark `len` bytes written through the pointer from `frame_begin` as received.
    ///
    /// Safety: `len` must not exceed the reservation returned by `frame_begin`.
    pub unsafe fn frame_commit(&mut self, len: usize) {
        let end = self.frame_recv.len() + len;
        self.frame_recv.set_len(end);
    }

    /// Extract and decode one complete frame from `frame_recv`.
    /// A malformed or undecodable frame is still consumed so later frames can proceed.
    pub fn frame_next(&mut self, max_data: usize) -> R<u32> {
        let pos = self.frame_pos;
        let total = match parse_header(&self.frame_recv[pos..], 0, max_data) {
            Header::Complete { total } => total,
            Header::TooLarge => {
                self.frame_recv.clear();
                self.frame_pos = 0;
                return Ok(FRAME_TOO_LARGE);
            }
            Header::Incomplete => return Ok(FRAME_NEED_MORE),
        };
        if self.frame_recv.len() - pos < total {
            return Ok(FRAME_NEED_MORE);
        }
        let mut recv = std::mem::take(&mut self.frame_recv);
        let slice = &recv[pos..pos + total];
        let res = decode_frame_to_tape(self, slice, DecodeMode::Normal);
        // A failed frame cannot be trusted to delimit the next one (garbage can
        // look like a tiny header); discard the failed chunk so later chunks start clean.
        if res.is_err() {
            recv.clear();
            self.frame_pos = 0;
        } else {
            let next = pos + total;
            if next >= recv.len() {
                recv.clear();
                self.frame_pos = 0;
            } else {
                self.frame_pos = next;
            }
        }
        self.frame_recv = recv;
        res?;
        Ok(FRAME_VALUE)
    }

    /// Extract one complete frame's raw bytes into `out` for a host-side unpacker.
    pub fn frame_next_raw(&mut self, max_data: usize) -> R<u32> {
        let pos = self.frame_pos;
        let total = match parse_header(&self.frame_recv[pos..], 0, max_data) {
            Header::Complete { total } => total,
            Header::TooLarge => {
                self.frame_recv.clear();
                self.frame_pos = 0;
                return Ok(FRAME_TOO_LARGE);
            }
            Header::Incomplete => return Ok(FRAME_NEED_MORE),
        };
        if self.frame_recv.len() - pos < total {
            return Ok(FRAME_NEED_MORE);
        }
        let slice = &self.frame_recv[pos..pos + total];
        let (header_size, s0, s1) = match crate::lz4::parse_frame_header(slice) {
            Ok(header) => header,
            Err(e) => {
                self.frame_recv.clear();
                self.frame_pos = 0;
                return Err(e);
            }
        };
        if self.mp.len() < s0 {
            let add = s0 - self.mp.len();
            if reserve(&mut self.mp, add).is_err() {
                self.frame_recv.clear();
                self.frame_pos = 0;
                return Err(E_ALLOC);
            }
            self.mp.resize(s0, 0);
        }
        if crate::lz4::decompress_raw(&slice[header_size..header_size + s1], &mut self.mp[..s0])
            .map_or(true, |written| written != s0)
        {
            self.frame_recv.clear();
            self.frame_pos = 0;
            return Err(crate::error::E_LZ4);
        }
        self.out.clear();
        if reserve(&mut self.out, total).is_err() {
            self.frame_recv.clear();
            self.frame_pos = 0;
            return Err(E_ALLOC);
        }
        self.out
            .extend_from_slice(&self.frame_recv[pos..pos + total]);
        let next = pos + total;
        if next >= self.frame_recv.len() {
            self.frame_recv.clear();
            self.frame_pos = 0;
        } else {
            self.frame_pos = next;
        }
        self.out_start = 0;
        self.out_len = total;
        Ok(FRAME_VALUE)
    }
}
