//! Raw LZ4 and legacy `jserial/lz4` ABI.
//!
//! `jserial/lz4` (and older socket packages) call these exports directly with
//! pointers into WASM memory. The new codec uses the pure functions below.

use crate::error::{E_HEADER, E_LZ4, R};

const MAX_HEADER_RESERVE: usize = 10;

fn uint_bound(v: usize) -> usize {
    if v == 0 {
        0
    } else if v < 256 {
        1
    } else if v < 65536 {
        2
    } else if v < 16777216 {
        3
    } else {
        4
    }
}

fn write_uint_be(buf: &mut [u8], value: usize, byte_len: usize) {
    for i in 0..byte_len {
        buf[byte_len - 1 - i] = ((value >> (i * 8)) & 0xFF) as u8;
    }
}

fn read_uint_be(buf: &[u8], offset: usize, byte_len: usize) -> usize {
    let mut value: usize = 0;
    for i in 0..byte_len {
        value = (value << 8) | (buf[offset + i] as usize);
    }
    value
}

/// A raw LZ4 block cannot expand by more than 255x (each length extension
/// byte contributes at most 255 output bytes). Reject impossible headers
/// before reserving the claimed output size.
fn expansion_ok(s0: usize, s1: usize) -> bool {
    s1 > 0 && (s0 as u64) <= (s1 as u64).saturating_mul(255).saturating_add(16)
}

/// Raw LZ4 block compression.
pub fn compress_raw(src: &[u8], dst: &mut [u8]) -> R<usize> {
    if src.is_empty() {
        return Err(E_LZ4);
    }
    lz4_flex::compress_into(src, dst).map_err(|_| E_LZ4)
}

#[inline]
fn guard_needed(src_len: usize, dst_len: usize) -> bool {
    (src_len as u128) * 255 + 19 + (dst_len as u128) > usize::MAX as u128
}

/// Validate enough LZ4 length arithmetic before calling upstream on targets where
/// a hostile length extension could overflow `usize` inside lz4_flex (wasm32).
fn validate_block(src: &[u8], out_len: usize) -> bool {
    let mut ip = 0usize;
    let mut op = 0usize;
    while ip < src.len() {
        let token = src[ip];
        ip += 1;
        let mut lit = (token >> 4) as u64;
        if lit == 15 {
            loop {
                if ip >= src.len() {
                    return false;
                }
                let b = src[ip];
                ip += 1;
                lit = match lit.checked_add(b as u64) {
                    Some(v) if v <= usize::MAX as u64 => v,
                    _ => return false,
                };
                if b != 255 {
                    break;
                }
            }
        }
        let lit = lit as usize;
        if lit > src.len() - ip || lit > out_len - op {
            return false;
        }
        ip += lit;
        op += lit;
        if ip >= src.len() {
            return true;
        }
        if src.len() - ip < 2 {
            return false;
        }
        let offset = u16::from_le_bytes([src[ip], src[ip + 1]]) as usize;
        ip += 2;
        if offset == 0 || offset > op {
            return false;
        }
        let mut match_len = 4u64 + (token & 0xf) as u64;
        if (token & 0xf) == 15 {
            loop {
                if ip >= src.len() {
                    return false;
                }
                let b = src[ip];
                ip += 1;
                match_len = match match_len.checked_add(b as u64) {
                    Some(v) if v <= usize::MAX as u64 => v,
                    _ => return false,
                };
                if b != 255 {
                    break;
                }
            }
        }
        let match_len = match_len as usize;
        if match_len > out_len - op {
            return false;
        }
        op += match_len;
    }
    true
}

/// Raw LZ4 block decompression guarded against upstream usize overflow on wasm32.
pub fn decompress_into_checked(src: &[u8], dst: &mut [u8]) -> R<usize> {
    if src.is_empty() {
        return Err(E_LZ4);
    }
    if guard_needed(src.len(), dst.len()) && !validate_block(src, dst.len()) {
        return Err(E_LZ4);
    }
    lz4_flex::decompress_into(src, dst).map_err(|_| E_LZ4)
}

/// Raw LZ4 block decompression.
pub fn decompress_raw(src: &[u8], dst: &mut [u8]) -> R<usize> {
    decompress_into_checked(src, dst)
}

/// Compress `src` into `out` with a jserial header. Returns `(header_start, total_len)`
/// where `out[header_start..header_start + total_len]` is the frame.
///
/// The output buffer must have room for `30 + src.len() + src.len() / 10`.
pub fn compress_frame_into(src: &[u8], out: &mut [u8]) -> R<(usize, usize)> {
    if src.is_empty() || out.len() <= MAX_HEADER_RESERVE {
        return Err(E_LZ4);
    }
    let s1 = lz4_flex::compress_into(src, &mut out[MAX_HEADER_RESERVE..]).map_err(|_| E_LZ4)?;
    let s0 = src.len();
    let n0 = uint_bound(s0);
    let n1 = uint_bound(s1);
    let header_size = 2 + n0 + n1;
    let header_start = MAX_HEADER_RESERVE - header_size;
    out[header_start] = n0 as u8;
    out[header_start + 1] = n1 as u8;
    write_uint_be(&mut out[header_start + 2..], s0, n0);
    write_uint_be(&mut out[header_start + 2 + n0..], s1, n1);
    Ok((header_start, header_size + s1))
}

/// Parse a jserial header. Returns `Ok((header_size, s0, s1))`, or `E_HEADER` when
/// the prefix is incomplete/invalid and `E_LZ4` when the declared compressed size
/// does not match `frame.len()`.
pub fn parse_frame_header(frame: &[u8]) -> R<(usize, usize, usize)> {
    if frame.len() < 2 {
        return Err(E_HEADER);
    }
    let n0 = frame[0] as usize;
    let n1 = frame[1] as usize;
    if n0 > 4 || n1 > 4 {
        return Err(E_HEADER);
    }
    let header_size = 2 + n0 + n1;
    if frame.len() < header_size {
        return Err(E_HEADER);
    }
    let s0 = read_uint_be(frame, 2, n0);
    let s1 = read_uint_be(frame, 2 + n0, n1);
    if s0 == 0 {
        return Err(E_HEADER);
    }
    if !expansion_ok(s0, s1) {
        return Err(E_LZ4);
    }
    let total = header_size.checked_add(s1).ok_or(E_LZ4)?;
    if frame.len() != total {
        return Err(E_LZ4);
    }
    Ok((header_size, s0, s1))
}

/// Decompress a full jserial frame into `dst` (capacity >= s0). Returns s0.
pub fn decompress_frame(frame: &[u8], dst: &mut [u8]) -> R<usize> {
    let (header_size, s0, s1) = parse_frame_header(frame)?;
    if dst.len() < s0 {
        return Err(E_LZ4);
    }
    let compressed = &frame[header_size..header_size + s1];
    let written = decompress_into_checked(compressed, &mut dst[..s0])?;
    if written != s0 {
        return Err(E_LZ4);
    }
    Ok(s0)
}

/// Read decompressed size from a jserial header without decompressing.
pub fn frame_decompressed_size(frame: &[u8]) -> R<usize> {
    if frame.len() < 2 {
        return Err(E_HEADER);
    }
    let n0 = frame[0] as usize;
    let n1 = frame[1] as usize;
    if n0 > 4 || n1 > 4 {
        return Err(E_HEADER);
    }
    if frame.len() < 2 + n0 + n1 {
        return Err(E_HEADER);
    }
    let s0 = read_uint_be(frame, 2, n0);
    if s0 == 0 {
        return Err(E_HEADER);
    }
    let s1 = read_uint_be(frame, 2 + n0, n1);
    if !expansion_ok(s0, s1) {
        return Err(E_LZ4);
    }
    Ok(s0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decode::DecodeMode;
    use crate::tape::Codec;

    #[test]
    fn rejects_wide_and_overflowing_headers() {
        let wide = [1u8, 8, 1, 255, 255, 255, 255, 255, 255, 255, 255];
        assert!(parse_frame_header(&wide).is_err());
        assert!(frame_decompressed_size(&wide).is_err());
        assert!(Codec::default()
            .decode_frame(&wide, DecodeMode::Normal)
            .is_err());
        let max_s1 = [1u8, 4, 1, 0xff, 0xff, 0xff, 0xff];
        assert!(parse_frame_header(&max_s1).is_err());
        assert!(frame_decompressed_size(&max_s1).is_ok());
    }
}

// ─── C ABI: legacy raw LZ4 (used by `jserial/lz4`) ───────────────────────────

#[no_mangle]
pub unsafe extern "C" fn compress_raw_into(
    src_ptr: *const u8,
    src_len: usize,
    dst_ptr: *mut u8,
    dst_len: usize,
) -> usize {
    if src_ptr.is_null() || dst_ptr.is_null() || src_len == 0 {
        return 0;
    }
    let src = std::slice::from_raw_parts(src_ptr, src_len);
    let dst = std::slice::from_raw_parts_mut(dst_ptr, dst_len);
    match compress_raw(src, dst) {
        Ok(n) => n,
        Err(_) => 0,
    }
}

#[no_mangle]
pub unsafe extern "C" fn decompress_raw_into(
    src_ptr: *const u8,
    src_len: usize,
    dst_ptr: *mut u8,
    dst_len: usize,
) -> usize {
    if src_ptr.is_null() || dst_ptr.is_null() || src_len == 0 {
        return 0;
    }
    let src = std::slice::from_raw_parts(src_ptr, src_len);
    let dst = std::slice::from_raw_parts_mut(dst_ptr, dst_len);
    match decompress_raw(src, dst) {
        Ok(n) => n,
        Err(_) => 0,
    }
}

#[no_mangle]
pub unsafe extern "C" fn compress_with_header(
    src_ptr: *const u8,
    src_len: usize,
    dst_ptr: *mut u8,
    dst_len: usize,
) -> usize {
    if src_ptr.is_null() || dst_ptr.is_null() || src_len == 0 || dst_len <= MAX_HEADER_RESERVE {
        return 0;
    }
    let src = std::slice::from_raw_parts(src_ptr, src_len);
    let dst = std::slice::from_raw_parts_mut(dst_ptr, dst_len);
    match compress_frame_into(src, dst) {
        Ok((header_start, total_size)) if total_size <= 0x07FF_FFFF => {
            (total_size << 5) | header_start
        }
        _ => 0,
    }
}

#[no_mangle]
pub unsafe extern "C" fn decompress_with_header(
    src_ptr: *const u8,
    src_len: usize,
    dst_ptr: *mut u8,
    dst_len: usize,
) -> usize {
    if src_ptr.is_null() || dst_ptr.is_null() || src_len < 2 {
        return 0;
    }
    let frame = std::slice::from_raw_parts(src_ptr, src_len);
    let dst = std::slice::from_raw_parts_mut(dst_ptr, dst_len);
    match decompress_frame(frame, dst) {
        Ok(n) => n,
        Err(_) => 0,
    }
}

#[no_mangle]
pub unsafe extern "C" fn get_decompressed_size(src_ptr: *const u8, src_len: usize) -> usize {
    if src_ptr.is_null() || src_len < 2 {
        return 0;
    }
    let frame = std::slice::from_raw_parts(src_ptr, src_len);
    match frame_decompressed_size(frame) {
        Ok(n) => n,
        Err(_) => 0,
    }
}
