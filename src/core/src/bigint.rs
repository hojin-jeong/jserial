//! Arbitrary-precision integer helpers for msgpack BigInt (d3/cf/ext 0x42),
//! the tape BIGINT node and JSON integer text. No external bigint crate.

use crate::error::{E_ALLOC, R};

const BASE: u64 = 1_000_000_000;
const MUL_BLOCK: usize = 18;
const KARATSUBA_MIN: usize = 96;
const CONVERT_LEAF: usize = 64;

/// Borrow the canonical minimal two's-complement bytes without copying.
/// `[]` is treated as an error by callers; zero is `[0]`.
pub fn canonical(bytes: &[u8]) -> &[u8] {
    if bytes.is_empty() {
        return bytes;
    }
    let mut start = 0;
    while start + 1 < bytes.len() {
        let a = bytes[start];
        let b = bytes[start + 1];
        if (a == 0x00 && (b & 0x80) == 0) || (a == 0xff && (b & 0x80) != 0) {
            start += 1;
        } else {
            break;
        }
    }
    &bytes[start..]
}

/// Parse big-endian two's-complement bytes into a canonical minimal form.
/// `[]` is treated as an error by callers; zero is `[0]`.
pub fn canonicalize(bytes: &[u8]) -> Vec<u8> {
    if bytes.is_empty() {
        return vec![0];
    }
    canonical(bytes).to_vec()
}

/// True when canonical bytes represent a negative number.
#[inline]
pub fn is_negative(bytes: &[u8]) -> bool {
    !bytes.is_empty() && (bytes[0] & 0x80) != 0
}

fn sign_extend_i128(bytes: &[u8]) -> Option<i128> {
    if bytes.len() > 16 {
        return None;
    }
    let neg = is_negative(bytes);
    let mut buf = [if neg { 0xff } else { 0x00 }; 16];
    buf[16 - bytes.len()..].copy_from_slice(bytes);
    Some(i128::from_be_bytes(buf))
}

/// If the value fits a signed 64-bit integer, return it.
pub fn to_i64(bytes: &[u8]) -> Option<i64> {
    let v = sign_extend_i128(bytes)?;
    if v >= i64::MIN as i128 && v <= i64::MAX as i128 {
        Some(v as i64)
    } else {
        None
    }
}

/// If the value fits an unsigned 64-bit integer, return it.
pub fn to_u64(bytes: &[u8]) -> Option<u64> {
    let v = sign_extend_i128(bytes)?;
    if v >= 0 && v <= u64::MAX as i128 {
        Some(v as u64)
    } else {
        None
    }
}

/// Minimal two's-complement big-endian bytes for an i64 (8 bytes stripped).
pub fn from_i64(v: i64) -> Vec<u8> {
    canonicalize(&v.to_be_bytes())
}

/// Minimal two's-complement big-endian bytes for a non-negative u64.
pub fn from_u64(v: u64) -> Vec<u8> {
    let b = v.to_be_bytes();
    if b[0] & 0x80 != 0 {
        let mut out = Vec::with_capacity(9);
        out.push(0);
        out.extend_from_slice(&b);
        out
    } else {
        canonicalize(&b)
    }
}

/// msgpackr ext 0x42 payload: canonical two's-complement bytes padded at the
/// front with the sign byte to a multiple of 8 bytes. Matches msgpackr's
/// 64-bit chunk output for all values below 2^65536.
pub fn to_ext_payload(canonical: &[u8]) -> Vec<u8> {
    let sign = if is_negative(canonical) { 0xff } else { 0x00 };
    let rem = canonical.len() % 8;
    if rem == 0 {
        canonical.to_vec()
    } else {
        let pad = 8 - rem;
        let mut out = Vec::with_capacity(canonical.len() + pad);
        out.resize(pad, sign);
        out.extend_from_slice(canonical);
        out
    }
}

fn small_string(s: &str) -> R<String> {
    let mut out = String::new();
    if out.try_reserve(s.len()).is_err() {
        return Err(E_ALLOC);
    }
    out.push_str(s);
    Ok(out)
}

fn alloc_zero(n: usize) -> R<Vec<u32>> {
    let mut v = Vec::new();
    if v.try_reserve(n).is_err() {
        return Err(E_ALLOC);
    }
    v.resize(n, 0);
    Ok(v)
}

fn trim(v: &mut Vec<u32>) {
    while v.last() == Some(&0) {
        v.pop();
    }
}

/// Blocked schoolbook multiplication in base 1e9. Each block accumulates at
/// most `MUL_BLOCK` products per digit before normalizing, so every `u64`
/// accumulator stays below `18 * (1e9 - 1)^2 + 1e9 < u64::MAX`.
fn mul_school(a: &[u32], b: &[u32]) -> R<Vec<u32>> {
    if a.is_empty() || b.is_empty() {
        return Ok(Vec::new());
    }
    let n = a.len() + b.len() + 2;
    let mut acc: Vec<u64> = Vec::new();
    if acc.try_reserve(n).is_err() {
        return Err(E_ALLOC);
    }
    acc.resize(n, 0);
    let mut i = 0usize;
    while i < a.len() {
        let end = (i + MUL_BLOCK).min(a.len());
        for r in i..end {
            let ar = a[r] as u64;
            if ar == 0 {
                continue;
            }
            for j in 0..b.len() {
                acc[r + j] += ar * b[j] as u64;
            }
        }
        let mut carry = 0u64;
        let hi = end + b.len();
        let mut k = i;
        while k < hi {
            let cur = acc[k] + carry;
            acc[k] = cur % BASE;
            carry = cur / BASE;
            k += 1;
        }
        while carry > 0 {
            let cur = acc[k] + carry;
            acc[k] = cur % BASE;
            carry = cur / BASE;
            k += 1;
        }
        i = end;
    }
    let mut out: Vec<u32> = Vec::new();
    if out.try_reserve(n).is_err() {
        return Err(E_ALLOC);
    }
    for &v in &acc {
        if v > u32::MAX as u64 {
            return Err(E_ALLOC);
        }
        out.push(v as u32);
    }
    trim(&mut out);
    Ok(out)
}

fn add_slices(a: &[u32], b: &[u32]) -> R<Vec<u32>> {
    let n = a.len().max(b.len());
    let mut out = alloc_zero(n + 1)?;
    let mut carry = 0u64;
    for i in 0..n {
        let x = if i < a.len() { a[i] as u64 } else { 0 };
        let y = if i < b.len() { b[i] as u64 } else { 0 };
        let mut v = x + y + carry;
        if v >= BASE {
            v -= BASE;
            carry = 1;
        } else {
            carry = 0;
        }
        out[i] = v as u32;
    }
    out[n] = carry as u32;
    trim(&mut out);
    Ok(out)
}

fn sub_assign(a: &mut Vec<u32>, b: &[u32]) {
    let mut borrow = 0i64;
    for i in 0..a.len() {
        let bi = if i < b.len() { b[i] as i64 } else { 0 };
        let mut v = a[i] as i64 - bi - borrow;
        if v < 0 {
            v += BASE as i64;
            borrow = 1;
        } else {
            borrow = 0;
        }
        a[i] = v as u32;
    }
    debug_assert_eq!(borrow, 0);
    trim(a);
}

fn add_shifted(out: &mut [u32], src: &[u32], shift: usize) {
    if src.is_empty() {
        return;
    }
    let mut carry = 0u64;
    for (i, &v) in src.iter().enumerate() {
        let idx = shift + i;
        let mut cur = out[idx] as u64 + v as u64 + carry;
        if cur >= BASE {
            cur -= BASE;
            carry = 1;
        } else {
            carry = 0;
        }
        out[idx] = cur as u32;
    }
    let mut idx = shift + src.len();
    while carry > 0 {
        let cur = out[idx] as u64 + carry;
        if cur >= BASE {
            out[idx] = (cur - BASE) as u32;
            carry = 1;
        } else {
            out[idx] = cur as u32;
            carry = 0;
        }
        idx += 1;
    }
}

/// Karatsuba multiplication in base 1e9 with schoolbook leaves.
fn mul(a: &[u32], b: &[u32]) -> R<Vec<u32>> {
    if a.is_empty() || b.is_empty() {
        return Ok(Vec::new());
    }
    if a.len().min(b.len()) <= KARATSUBA_MIN {
        return mul_school(a, b);
    }
    let m = a.len().max(b.len()) / 2;
    let (a0, a1) = if a.len() > m {
        (&a[..m], &a[m..])
    } else {
        (a, &[][..])
    };
    let (b0, b1) = if b.len() > m {
        (&b[..m], &b[m..])
    } else {
        (b, &[][..])
    };
    let z0 = mul(a0, b0)?;
    let z2 = mul(a1, b1)?;
    let s1 = add_slices(a0, a1)?;
    let s2 = add_slices(b0, b1)?;
    let mut z1 = mul(&s1, &s2)?;
    sub_assign(&mut z1, &z0);
    sub_assign(&mut z1, &z2);
    let end = z0.len().max(m + z1.len()).max(2 * m + z2.len());
    let mut out = alloc_zero(end + 2)?;
    add_shifted(&mut out, &z0, 0);
    add_shifted(&mut out, &z1, m);
    add_shifted(&mut out, &z2, 2 * m);
    trim(&mut out);
    Ok(out)
}

/// Convert little-endian base-2^32 limbs into base 1e9 for a short value.
fn convert_small(a: &[u32]) -> R<Vec<u32>> {
    let mut out: Vec<u32> = Vec::new();
    if out.try_reserve(a.len() * 2 + 2).is_err() {
        return Err(E_ALLOC);
    }
    for &limb in a.iter().rev() {
        let mut carry = limb as u64;
        for o in out.iter_mut() {
            let v = (*o as u64) * 4_294_967_296 + carry;
            *o = (v % BASE) as u32;
            carry = v / BASE;
        }
        while carry > 0 {
            if out.try_reserve(1).is_err() {
                return Err(E_ALLOC);
            }
            out.push((carry % BASE) as u32);
            carry /= BASE;
        }
    }
    trim(&mut out);
    Ok(out)
}

/// Recursive split of base-2^32 limbs into base 1e9 using precomputed
/// `pows[k] = (2^32)^(2^k)`.
fn convert(a: &[u32], pows: &[Vec<u32>]) -> R<Vec<u32>> {
    if a.is_empty() {
        return Ok(Vec::new());
    }
    if a.len() <= CONVERT_LEAF {
        return convert_small(a);
    }
    let k = usize::BITS as usize - 1 - (a.len() - 1).leading_zeros() as usize;
    let m = 1usize << k;
    let lo = convert(&a[..m], pows)?;
    let hi = convert(&a[m..], pows)?;
    let mut prod = mul(&hi, &pows[k])?;
    if prod.len() < lo.len() {
        if prod.try_reserve(lo.len() - prod.len()).is_err() {
            return Err(E_ALLOC);
        }
        prod.resize(lo.len(), 0);
    }
    let mut carry = 0u64;
    for i in 0..lo.len() {
        let mut v = prod[i] as u64 + lo[i] as u64 + carry;
        if v >= BASE {
            v -= BASE;
            carry = 1;
        } else {
            carry = 0;
        }
        prod[i] = v as u32;
    }
    let mut idx = lo.len();
    while carry > 0 && idx < prod.len() {
        let v = prod[idx] as u64 + carry;
        if v >= BASE {
            prod[idx] = (v - BASE) as u32;
            carry = 1;
        } else {
            prod[idx] = v as u32;
            carry = 0;
        }
        idx += 1;
    }
    if carry > 0 {
        if prod.try_reserve(1).is_err() {
            return Err(E_ALLOC);
        }
        prod.push(carry as u32);
    }
    trim(&mut prod);
    Ok(prod)
}

/// Decimal text of a canonical two's-complement value, fallibly.
pub fn to_decimal_checked(bytes: &[u8]) -> R<String> {
    if bytes.is_empty() {
        return small_string("0");
    }
    let neg = is_negative(bytes);
    let mag_owned: Vec<u8>;
    let mag: &[u8] = if neg {
        let mut m = Vec::new();
        if m.try_reserve(bytes.len()).is_err() {
            return Err(E_ALLOC);
        }
        m.resize(bytes.len(), 0);
        let mut carry = 1u16;
        for i in (0..bytes.len()).rev() {
            let v = (!bytes[i] as u16) + carry;
            m[i] = v as u8;
            carry = v >> 8;
        }
        mag_owned = m;
        let mut s = 0;
        while s + 1 < mag_owned.len() && mag_owned[s] == 0 {
            s += 1;
        }
        &mag_owned[s..]
    } else {
        let mut s = 0;
        while s + 1 < bytes.len() && bytes[s] == 0 {
            s += 1;
        }
        &bytes[s..]
    };
    if mag.len() <= 16 {
        let mut v: u128 = 0;
        for &b in mag {
            v = (v << 8) | b as u128;
        }
        let mut out = String::new();
        if out.try_reserve(41).is_err() {
            return Err(E_ALLOC);
        }
        if neg {
            out.push('-');
        }
        if v == 0 {
            out.push('0');
            return Ok(out);
        }
        let mut buf = [0u8; 40];
        let mut i = 40;
        while v > 0 {
            i -= 1;
            buf[i] = b'0' + (v % 10) as u8;
            v /= 10;
        }
        // Only ASCII digits were written.
        out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..]) });
        return Ok(out);
    }
    let nwords = (mag.len() + 3) / 4;
    let mut bin: Vec<u32> = Vec::new();
    if bin.try_reserve(nwords).is_err() {
        return Err(E_ALLOC);
    }
    let pad = nwords * 4 - mag.len();
    let mut word: u32 = 0;
    for i in 0..nwords * 4 {
        let b = if i < pad { 0 } else { mag[i - pad] };
        word = (word << 8) | b as u32;
        if (i + 1) % 4 == 0 {
            bin.push(word);
        }
    }
    bin.reverse();
    while bin.last() == Some(&0) {
        bin.pop();
    }
    if bin.is_empty() {
        return small_string(if neg { "-0" } else { "0" });
    }
    let limbs = if bin.len() <= CONVERT_LEAF {
        convert_small(&bin)?
    } else {
        let max_k = usize::BITS as usize - 1 - (bin.len() - 1).leading_zeros() as usize;
        let mut pows: Vec<Vec<u32>> = Vec::new();
        if pows.try_reserve(max_k + 1).is_err() {
            return Err(E_ALLOC);
        }
        let mut p0: Vec<u32> = Vec::new();
        if p0.try_reserve(2).is_err() {
            return Err(E_ALLOC);
        }
        p0.extend_from_slice(&[294_967_296, 4]);
        pows.push(p0);
        for k in 0..max_k {
            let sq = mul(&pows[k], &pows[k])?;
            pows.push(sq);
        }
        convert(&bin, &pows)?
    };
    if limbs.is_empty() {
        return small_string(if neg { "-0" } else { "0" });
    }
    let cap = match limbs.len().checked_mul(9).and_then(|v| v.checked_add(1)) {
        Some(v) => v,
        None => return Err(E_ALLOC),
    };
    let mut out = String::new();
    if out.try_reserve(cap).is_err() {
        return Err(E_ALLOC);
    }
    if neg {
        out.push('-');
    }
    for idx in (0..limbs.len()).rev() {
        let v = limbs[idx];
        if idx == limbs.len() - 1 {
            let mut buf = [0u8; 9];
            let mut i = 9;
            let mut x = v;
            if x == 0 {
                i -= 1;
                buf[i] = b'0';
            } else {
                while x > 0 {
                    i -= 1;
                    buf[i] = b'0' + (x % 10) as u8;
                    x /= 10;
                }
            }
            out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..]) });
        } else {
            let mut buf = [0u8; 9];
            let mut x = v;
            for j in (0..9).rev() {
                buf[j] = b'0' + (x % 10) as u8;
                x /= 10;
            }
            out.push_str(unsafe { std::str::from_utf8_unchecked(&buf) });
        }
    }
    Ok(out)
}

/// Infallible wrapper for the native Rust API (`Display`/`Debug`).
pub fn to_decimal(bytes: &[u8]) -> String {
    to_decimal_checked(bytes).expect("BigInt decimal conversion allocation failed")
}

/// Parse an unsigned decimal string into little-endian base 1e9 limbs.
/// Returns Ok(None) for non-digits or empty input, Err(E_ALLOC) on allocation
/// failure.
fn parse_decimal_limbs(s: &str) -> R<Option<Vec<u32>>> {
    if s.is_empty() {
        return Ok(None);
    }
    let bytes = s.as_bytes();
    let n = (bytes.len() + 8) / 9;
    let mut limbs: Vec<u32> = Vec::new();
    if limbs.try_reserve(n).is_err() {
        return Err(E_ALLOC);
    }
    let mut end = bytes.len();
    while end > 0 {
        let start = end.saturating_sub(9);
        let mut v: u32 = 0;
        for &b in &bytes[start..end] {
            if !b.is_ascii_digit() {
                return Ok(None);
            }
            v = v * 10 + (b - b'0') as u32;
        }
        limbs.push(v);
        end = start;
    }
    while limbs.len() > 1 && *limbs.last().unwrap() == 0 {
        limbs.pop();
    }
    Ok(Some(limbs))
}

fn limbs_to_bytes(mut l: Vec<u32>) -> R<Vec<u8>> {
    trim(&mut l);
    if l.is_empty() {
        let mut z: Vec<u8> = Vec::new();
        if z.try_reserve(1).is_err() {
            return Err(E_ALLOC);
        }
        z.push(0);
        return Ok(z);
    }
    let cap = match l.len().checked_mul(4).and_then(|v| v.checked_add(4)) {
        Some(v) => v,
        None => return Err(E_ALLOC),
    };
    let mut bytes_le: Vec<u8> = Vec::new();
    if bytes_le.try_reserve(cap).is_err() {
        return Err(E_ALLOC);
    }
    while !(l.len() == 1 && l[0] == 0) {
        let mut rem: u64 = 0;
        for i in (0..l.len()).rev() {
            let cur = rem * BASE + l[i] as u64;
            l[i] = (cur >> 32) as u32;
            rem = cur & 0xffff_ffff;
        }
        bytes_le.extend_from_slice(&(rem as u32).to_le_bytes());
        while l.len() > 1 && *l.last().unwrap() == 0 {
            l.pop();
        }
    }
    bytes_le.reverse();
    let mut start = 0;
    while start + 1 < bytes_le.len() && bytes_le[start] == 0 {
        start += 1;
    }
    if start > 0 {
        let len = bytes_le.len() - start;
        bytes_le.copy_within(start.., 0);
        bytes_le.truncate(len);
    }
    Ok(bytes_le)
}

/// Negate a non-zero positive magnitude and return canonical two's-complement
/// bytes, fallibly.
fn twos_negate_checked(mag: Vec<u8>) -> R<Vec<u8>> {
    if mag.len() == 1 && mag[0] == 0 {
        return Ok(mag);
    }
    let n = mag.len();
    let mut out: Vec<u8> = Vec::new();
    if out.try_reserve(n + 1).is_err() {
        return Err(E_ALLOC);
    }
    out.resize(n, 0);
    let mut carry = 1u16;
    for i in (0..n).rev() {
        let v = (!mag[i] as u16) + carry;
        out[i] = v as u8;
        carry = v >> 8;
    }
    if out[0] & 0x80 == 0 {
        // Prefix 0xff when the negated magnitude's high bit is clear.
        out.push(0);
        out.copy_within(0..n, 1);
        out[0] = 0xff;
    }
    let mut start = 0;
    while start + 1 < out.len() {
        let a = out[start];
        let b = out[start + 1];
        if (a == 0x00 && (b & 0x80) == 0) || (a == 0xff && (b & 0x80) != 0) {
            start += 1;
        } else {
            break;
        }
    }
    if start > 0 {
        let len = out.len() - start;
        out.copy_within(start.., 0);
        out.truncate(len);
    }
    Ok(out)
}

/// Convert a decimal integer literal (optional leading '-' or '+') to
/// canonical two's-complement big-endian bytes, fallibly. Syntactically
/// invalid input returns Ok(None); allocation failure returns Err(E_ALLOC).
pub fn from_decimal_checked(s: &str) -> R<Option<Vec<u8>>> {
    let (neg, digits) = match s.as_bytes().first() {
        Some(b'-') => (true, &s[1..]),
        Some(b'+') => (false, &s[1..]),
        _ => (false, s),
    };
    let limbs = match parse_decimal_limbs(digits)? {
        Some(limbs) => limbs,
        None => return Ok(None),
    };
    if limbs.len() == 1 && limbs[0] == 0 {
        let mut z: Vec<u8> = Vec::new();
        if z.try_reserve(1).is_err() {
            return Err(E_ALLOC);
        }
        z.push(0);
        return Ok(Some(z));
    }
    let mag = limbs_to_bytes(limbs)?;
    if neg {
        Ok(Some(twos_negate_checked(mag)?))
    } else {
        let mut mag = mag;
        if mag[0] & 0x80 != 0 {
            let n = mag.len();
            if mag.try_reserve(1).is_err() {
                return Err(E_ALLOC);
            }
            mag.push(0);
            mag.copy_within(0..n, 1);
            mag[0] = 0;
        }
        Ok(Some(mag))
    }
}

/// Infallible wrapper for the native Rust API.
pub fn from_decimal(s: &str) -> Option<Vec<u8>> {
    from_decimal_checked(s).ok().flatten()
}

/// Decimal text of an unsigned 64-bit value without allocating its
/// two's-complement bytes.
pub fn u64_to_decimal_checked(v: u64) -> R<String> {
    let b = v.to_be_bytes();
    if b[0] & 0x80 != 0 {
        let mut buf = [0u8; 9];
        buf[1..].copy_from_slice(&b);
        to_decimal_checked(&buf)
    } else {
        to_decimal_checked(&b)
    }
}

/// Decimal text of a signed 64-bit value.
pub fn i64_to_decimal_checked(v: i64) -> R<String> {
    to_decimal_checked(&v.to_be_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dec(bytes: &[u8]) -> String {
        to_decimal_checked(bytes).unwrap()
    }

    fn bytes(s: &str) -> Vec<u8> {
        from_decimal_checked(s).unwrap().unwrap()
    }

    #[test]
    fn small_and_boundary_values() {
        assert_eq!(dec(&[]), "0");
        assert_eq!(dec(&[0]), "0");
        assert_eq!(dec(&[1]), "1");
        assert_eq!(dec(&[0x7f]), "127");
        assert_eq!(dec(&[0x80]), "-128");
        assert_eq!(dec(&[0xff]), "-1");
        assert_eq!(dec(&[0x00, 0x80]), "128");
        assert_eq!(dec(&[0xff, 0x7f]), "-129");
        assert_eq!(dec(&[0x7f, 0xff]), "32767");
        assert_eq!(dec(&[0xff, 0xff]), "-1");
        assert_eq!(dec(&[0x00, 0x00, 0x80]), "128");
        assert_eq!(
            dec(&[0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
            "340282366920938463463374607431768211456"
        );
        assert_eq!(
            dec(&[0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
            "-340282366920938463463374607431768211456"
        );
        let p1000 = "10715086071862673209484250490600018105614048117055336074437503883703510511249361224931983788156958581275946729175531468251871452856923140435984577574698574803934567774824230985421074605062371141877954182153046474983581941267398767559165543946077062914571196477686542167660429831652624386837205668069376";
        let mut v = vec![0u8; 126];
        v[0] = 1;
        assert_eq!(dec(&v), p1000);
        assert_eq!(dec(&to_ext_payload(&v)), p1000);
        assert_eq!(bytes(p1000), v);
        v[0] = 0xff;
        assert_eq!(dec(&v), format!("-{p1000}"));
        assert_eq!(bytes(&format!("-{p1000}")), v);
    }

    #[test]
    fn decimal_parsing_edges() {
        assert_eq!(from_decimal_checked("").unwrap(), None);
        assert_eq!(from_decimal_checked("-").unwrap(), None);
        assert_eq!(from_decimal_checked("+").unwrap(), None);
        assert_eq!(from_decimal_checked("12x").unwrap(), None);
        assert_eq!(from_decimal_checked("--1").unwrap(), None);
        assert_eq!(bytes("0"), vec![0]);
        assert_eq!(bytes("-0"), vec![0]);
        assert_eq!(bytes("+0"), vec![0]);
        assert_eq!(bytes("0000000000000000000000001"), vec![1]);
        assert_eq!(bytes("-0000000000000000000000001"), vec![0xff]);
        assert_eq!(bytes("127"), vec![0x7f]);
        assert_eq!(bytes("128"), vec![0, 0x80]);
        assert_eq!(bytes("-128"), vec![0x80]);
        assert_eq!(bytes("-129"), vec![0xff, 0x7f]);
        assert_eq!(bytes("255"), vec![0, 0xff]);
        assert_eq!(bytes("256"), vec![1, 0]);
        assert_eq!(bytes("-256"), vec![0xff, 0]);
        let mut pos_max = vec![0xffu8; 17];
        pos_max[0] = 0x00;
        assert_eq!(bytes("340282366920938463463374607431768211455"), pos_max);
        let mut neg_max = vec![0u8; 17];
        neg_max[0] = 0xff;
        neg_max[16] = 0x01;
        assert_eq!(bytes("-340282366920938463463374607431768211455"), neg_max);
    }

    fn rng_bytes(state: &mut u64, len: usize) -> Vec<u8> {
        let mut out = Vec::with_capacity(len);
        for _ in 0..len {
            *state ^= *state << 13;
            *state ^= *state >> 7;
            *state ^= *state << 17;
            out.push((*state & 0xff) as u8);
        }
        out
    }

    #[test]
    fn decimal_roundtrip_karatsuba() {
        let mut state: u64 = 0x1234_5678_9abc_def1;
        for len in [
            1usize, 2, 3, 4, 7, 15, 16, 17, 31, 63, 64, 65, 127, 128, 129, 257, 1025,
        ] {
            let raw = rng_bytes(&mut state, len);
            let canon = canonical(&raw).to_vec();
            let s = dec(&canon);
            let back = from_decimal_checked(&s).unwrap().unwrap();
            assert_eq!(back, canon, "roundtrip failed for len={len}");
        }
    }
}
