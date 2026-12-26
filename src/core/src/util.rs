//! Small shared helpers for msgpack headers, strings, numbers and base64.

use crate::error::{E_ALLOC, E_UTF8, R};

pub trait FallibleReserve {
    fn try_reserve_more(
        &mut self,
        additional: usize,
    ) -> Result<(), std::collections::TryReserveError>;
}

/// Buffers of this many bytes stop doubling: in a 4 GiB address space a doubled
/// buffer can fail to fit although the data does.
pub const LARGE_BUFFER: usize = 64 * 1024 * 1024;

#[cold]
#[inline(never)]
fn grow_vec<T>(v: &mut Vec<T>, additional: usize) -> Result<(), std::collections::TryReserveError> {
    let cap = v.capacity();
    if v.is_empty() {
        // Nothing to copy, so give the old buffer back first.
        *v = Vec::new();
        return v.try_reserve_exact(additional);
    }
    // Grow the capacity itself by a quarter: `additional` also counts the room
    // that is still free, so comparing it alone would allow tiny steps.
    // Near the end of the address space a small step is better than an error.
    let spare = cap - v.len();
    v.try_reserve_exact(additional.max(spare + cap / 4))
        .or_else(|_| v.try_reserve_exact(additional.max(spare + cap / 64)))
}

impl<T> FallibleReserve for Vec<T> {
    #[inline]
    fn try_reserve_more(
        &mut self,
        additional: usize,
    ) -> Result<(), std::collections::TryReserveError> {
        if self.capacity() < LARGE_BUFFER / std::mem::size_of::<T>().max(1) {
            return self.try_reserve(additional);
        }
        if additional <= self.capacity() - self.len() {
            return Ok(());
        }
        grow_vec(self, additional)
    }
}

impl<K, V, S> FallibleReserve for std::collections::HashMap<K, V, S>
where
    K: std::hash::Hash + Eq,
    S: std::hash::BuildHasher,
{
    #[inline]
    fn try_reserve_more(
        &mut self,
        additional: usize,
    ) -> Result<(), std::collections::TryReserveError> {
        self.try_reserve(additional)
    }
}

impl FallibleReserve for String {
    #[inline]
    fn try_reserve_more(
        &mut self,
        additional: usize,
    ) -> Result<(), std::collections::TryReserveError> {
        self.try_reserve(additional)
    }
}

impl<V: FallibleReserve + ?Sized> FallibleReserve for &mut V {
    #[inline]
    fn try_reserve_more(
        &mut self,
        additional: usize,
    ) -> Result<(), std::collections::TryReserveError> {
        (**self).try_reserve_more(additional)
    }
}

/// Fallibly reserve room for `additional` more elements/bytes.
#[inline]
pub fn reserve<V: FallibleReserve + ?Sized>(v: &mut V, additional: usize) -> R<()> {
    v.try_reserve_more(additional).map_err(|_| E_ALLOC)
}

pub trait FallibleCopy {
    type Output;

    fn fallible_copy(&self) -> R<Self::Output>;
}

impl FallibleCopy for str {
    type Output = String;

    fn fallible_copy(&self) -> R<String> {
        let mut out = String::new();
        reserve(&mut out, self.len())?;
        out.push_str(self);
        Ok(out)
    }
}

impl<T: Copy> FallibleCopy for [T] {
    type Output = Vec<T>;

    fn fallible_copy(&self) -> R<Vec<T>> {
        let mut out = Vec::new();
        reserve(&mut out, self.len())?;
        out.extend_from_slice(self);
        Ok(out)
    }
}

/// Copy a list of owned keys into a new vector, returning `E_ALLOC` on
/// allocation failure.
pub fn copy_strings(src: &[String]) -> R<Vec<String>> {
    let mut out = Vec::new();
    reserve(&mut out, src.len())?;
    for s in src {
        out.push(copy(s.as_str())?);
    }
    Ok(out)
}

/// Copy a slice or string into a new owned value, returning `E_ALLOC` on
/// allocation failure instead of aborting.
pub fn copy<C: FallibleCopy + ?Sized>(src: &C) -> R<C::Output> {
    src.fallible_copy()
}

/// Convert sanitized bytes into an owned `String`, reusing owned buffers.
pub fn cow_to_string(cow: std::borrow::Cow<'_, [u8]>) -> R<String> {
    match cow {
        std::borrow::Cow::Owned(bytes) => String::from_utf8(bytes).map_err(|_| E_UTF8),
        std::borrow::Cow::Borrowed(bytes) => {
            let s = std::str::from_utf8(bytes).map_err(|_| E_UTF8)?;
            copy(s)
        }
    }
}

/// Write a msgpack header using the same choices as msgpackr:
/// `fix | n` when `n < max`; else t8 (if non-zero and n < 256); else t16 for
/// 16-bit sizes, or `t16 + 1` for 32-bit sizes.
#[inline]
pub fn hdr(o: &mut Vec<u8>, n: usize, fix: u8, max: usize, t8: u8, t16: u8) {
    if n < max {
        o.push(fix | n as u8);
    } else if t8 != 0 && n < 256 {
        o.extend_from_slice(&[t8, n as u8]);
    } else if n < 65536 {
        o.push(t16);
        o.extend_from_slice(&(n as u16).to_be_bytes());
    } else {
        o.push(t16 + 1);
        o.extend_from_slice(&(n as u32).to_be_bytes());
    }
}

/// Encode a signed 32-bit integer like msgpackr (`variableMapSize:false`,
/// records enabled so 0x40..0x7f cannot be fixints).
#[inline]
pub fn put_int(o: &mut Vec<u8>, i: i32) {
    if (0..=0x3f).contains(&i) {
        o.push(i as u8);
    } else if (0x40..=0xff).contains(&i) {
        o.extend_from_slice(&[0xcc, i as u8]);
    } else if (0x100..=0xffff).contains(&i) {
        o.push(0xcd);
        o.extend_from_slice(&(i as u16).to_be_bytes());
    } else if i >= 0x1_0000 {
        o.push(0xce);
        o.extend_from_slice(&(i as u32).to_be_bytes());
    } else if (-32..=-1).contains(&i) {
        o.push(i as i8 as u8);
    } else if (-128..=-33).contains(&i) {
        o.extend_from_slice(&[0xd0, i as i8 as u8]);
    } else if (-32768..=-129).contains(&i) {
        o.push(0xd1);
        o.extend_from_slice(&(i as i16).to_be_bytes());
    } else {
        o.push(0xd2);
        o.extend_from_slice(&i.to_be_bytes());
    }
}

#[inline]
pub fn put_str(o: &mut Vec<u8>, s: &[u8]) {
    hdr(o, s.len(), 0xa0, 32, 0xd9, 0xda);
    o.extend_from_slice(s);
}

/// Encode a JS number exactly like msgpackr's Packr (`variableMapSize:false`,
/// records enabled so values 0x40..0x7f cannot be fixints).
#[inline]
pub fn put_num(o: &mut Vec<u8>, v: f64) {
    let i = v as i64;
    if i as f64 != v || i > u32::MAX as i64 || i < i32::MIN as i64 {
        o.push(0xcb);
        o.extend_from_slice(&v.to_be_bytes());
        return;
    }
    match i {
        0..=0x3f => o.push(i as u8),
        0x40..=0xff => o.extend_from_slice(&[0xcc, i as u8]),
        0x100..=0xffff => {
            o.push(0xcd);
            o.extend_from_slice(&(i as u16).to_be_bytes());
        }
        0x1_0000.. => {
            o.push(0xce);
            o.extend_from_slice(&(i as u32).to_be_bytes());
        }
        -32..=-1 => o.push(i as i8 as u8),
        -128..=-33 => o.extend_from_slice(&[0xd0, i as i8 as u8]),
        -32768..=-129 => {
            o.push(0xd1);
            o.extend_from_slice(&(i as i16).to_be_bytes());
        }
        _ => {
            o.push(0xd2);
            o.extend_from_slice(&(i as i32).to_be_bytes());
        }
    }
}

/// Count UTF-16 code units in valid UTF-8 bytes without decoding chars.
#[inline]
pub fn utf16_units(s: &[u8]) -> usize {
    s.iter()
        .map(|&b| ((b & 0xc0) != 0x80) as usize + (b >= 0xf0) as usize)
        .sum()
}

/// Byte length of the next `units` UTF-16 code units starting at `start`.
/// Returns the exclusive end offset, or None if the lane ends early.
#[inline]
pub fn str_end(s: &[u8], start: usize, units: usize) -> Option<usize> {
    let mut e = start;
    let mut u = 0usize;
    while u < units {
        let c = *s.get(e)?;
        let (l, k) = match c {
            0..=0x7f => (1, 1),
            0xc0..=0xdf => (2, 1),
            0xe0..=0xef => (3, 1),
            0xf0..=0xff => (4, 2),
            _ => return None,
        };
        e = e.checked_add(l)?;
        if e > s.len() {
            return None;
        }
        u += k;
    }
    Some(e)
}

/// Validate UTF-8 and return (valid bytes owned or borrowed slice, units).
/// Invalid sequences become U+FFFD, matching WHATWG/TextDecoder replacement.
pub fn sanitize_utf8(bytes: &[u8]) -> R<(std::borrow::Cow<'_, [u8]>, usize)> {
    if bytes.is_ascii() {
        return Ok((std::borrow::Cow::Borrowed(bytes), bytes.len()));
    }
    match std::str::from_utf8(bytes) {
        Ok(_) => Ok((std::borrow::Cow::Borrowed(bytes), utf16_units(bytes))),
        Err(_) => {
            let mut out = String::new();
            let mut rest = bytes;
            loop {
                match std::str::from_utf8(rest) {
                    Ok(valid) => {
                        reserve(&mut out, valid.len())?;
                        out.push_str(valid);
                        break;
                    }
                    Err(e) => {
                        let valid = &rest[..e.valid_up_to()];
                        let s = std::str::from_utf8(valid).map_err(|_| E_UTF8)?;
                        let need = s.len().checked_add(3).ok_or(E_ALLOC)?;
                        reserve(&mut out, need)?;
                        out.push_str(s);
                        out.push('\u{FFFD}');
                        let skip = e.error_len().unwrap_or(rest.len() - e.valid_up_to());
                        let next = e.valid_up_to() + skip;
                        if next >= rest.len() {
                            break;
                        }
                        rest = &rest[next..];
                    }
                }
            }
            let units = out.encode_utf16().count();
            Ok((std::borrow::Cow::Owned(out.into_bytes()), units))
        }
    }
}

pub fn base64_encode_into(data: &[u8], out: &mut Vec<u8>) -> R<()> {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let need = match data.len().checked_add(2) {
        Some(v) => match (v / 3).checked_mul(4) {
            Some(v) => v,
            None => return Err(E_ALLOC),
        },
        None => return Err(E_ALLOC),
    };
    reserve(out, need)?;
    let mut i = 0;
    while i + 3 <= data.len() {
        let v = ((data[i] as u32) << 16) | ((data[i + 1] as u32) << 8) | data[i + 2] as u32;
        out.push(TABLE[(v >> 18) as usize & 63]);
        out.push(TABLE[(v >> 12) as usize & 63]);
        out.push(TABLE[(v >> 6) as usize & 63]);
        out.push(TABLE[v as usize & 63]);
        i += 3;
    }
    let rem = data.len() - i;
    if rem == 1 {
        let v = (data[i] as u32) << 16;
        out.push(TABLE[(v >> 18) as usize & 63]);
        out.push(TABLE[(v >> 12) as usize & 63]);
        out.push(b'=');
        out.push(b'=');
    } else if rem == 2 {
        let v = ((data[i] as u32) << 16) | ((data[i + 1] as u32) << 8);
        out.push(TABLE[(v >> 18) as usize & 63]);
        out.push(TABLE[(v >> 12) as usize & 63]);
        out.push(TABLE[(v >> 6) as usize & 63]);
        out.push(b'=');
    }
    Ok(())
}
