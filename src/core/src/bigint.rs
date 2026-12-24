//! Arbitrary-precision integer helpers for msgpack BigInt (d3/cf/ext 0x42),
//! the tape BIGINT node and JSON integer text. No external bigint crate.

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

/// Decimal text of a canonical two's-complement value (for JSON output).
pub fn to_decimal(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return "0".to_string();
    }
    let neg = is_negative(bytes);
    let magnitude: Vec<u8> = if neg {
        // two's complement negate -> magnitude
        let mut m = vec![0u8; bytes.len()];
        let mut carry = 1u16;
        for i in (0..bytes.len()).rev() {
            let v = (!bytes[i] as u16) + carry;
            m[i] = v as u8;
            carry = v >> 8;
        }
        let mut start = 0;
        while start + 1 < m.len() && m[start] == 0 {
            start += 1;
        }
        m[start..].to_vec()
    } else {
        let mut start = 0;
        while start + 1 < bytes.len() && bytes[start] == 0 {
            start += 1;
        }
        bytes[start..].to_vec()
    };
    if magnitude.len() == 1 && magnitude[0] == 0 {
        return "0".to_string();
    }
    // Little-endian base 1e9 limbs.
    let mut limbs: Vec<u32> = Vec::new();
    for &byte in &magnitude {
        let mut carry = byte as u64;
        for limb in limbs.iter_mut() {
            let v = (*limb as u64) * 256 + carry;
            *limb = (v % 1_000_000_000) as u32;
            carry = v / 1_000_000_000;
        }
        if carry > 0 {
            limbs.push(carry as u32);
        }
    }
    let mut out = String::new();
    if neg {
        out.push('-');
    }
    if limbs.is_empty() {
        out.push('0');
        return out;
    }
    let mut i = limbs.len();
    i -= 1;
    out.push_str(&limbs[i].to_string());
    while i > 0 {
        i -= 1;
        out.push_str(&format!("{:09}", limbs[i]));
    }
    out
}

/// Parse an unsigned decimal string into little-endian base 1e9 limbs.
/// Returns None for non-digits or empty input.
fn parse_decimal_limbs(s: &str) -> Option<Vec<u32>> {
    if s.is_empty() {
        return None;
    }
    let bytes = s.as_bytes();
    // Chunk into 9-digit groups from the right.
    let mut limbs = Vec::new();
    let mut end = bytes.len();
    while end > 0 {
        let start = end.saturating_sub(9);
        let mut v: u32 = 0;
        for &b in &bytes[start..end] {
            if !b.is_ascii_digit() {
                return None;
            }
            v = v * 10 + (b - b'0') as u32;
        }
        limbs.push(v);
        end = start;
    }
    while limbs.len() > 1 && *limbs.last().unwrap() == 0 {
        limbs.pop();
    }
    Some(limbs)
}

/// Convert a decimal integer literal (optional leading '-') to canonical
/// two's-complement big-endian bytes.
pub fn from_decimal(s: &str) -> Option<Vec<u8>> {
    let (neg, digits) = match s.as_bytes().first() {
        Some(b'-') => (true, &s[1..]),
        Some(b'+') => (false, &s[1..]),
        _ => (false, s),
    };
    let limbs = parse_decimal_limbs(digits)?;
    if limbs.len() == 1 && limbs[0] == 0 {
        return Some(vec![0]);
    }
    if neg {
        let mag = limbs_to_bytes(&limbs);
        Some(twos_negate(&mag))
    } else {
        let mag = limbs_to_bytes(&limbs);
        if mag.first().map_or(false, |b| b & 0x80 != 0) {
            let mut out = Vec::with_capacity(mag.len() + 1);
            out.push(0);
            out.extend_from_slice(&mag);
            Some(out)
        } else {
            Some(mag)
        }
    }
}

fn limbs_to_bytes(limbs: &[u32]) -> Vec<u8> {
    // Divide by 256 repeatedly? Better: multiply limbs by 2^32 then add to bytes.
    // Simple long division approach: build big-endian bytes by repeatedly dividing
    // base 1e9 limbs by 256 (from most significant limb).
    let mut l = limbs.to_vec();
    while l.len() > 1 && *l.last().unwrap() == 0 {
        l.pop();
    }
    if l.is_empty() || (l.len() == 1 && l[0] == 0) {
        return vec![0];
    }
    let mut bytes_le = Vec::new();
    while !(l.len() == 1 && l[0] == 0) {
        let mut rem: u64 = 0;
        for i in (0..l.len()).rev() {
            let cur = rem * 1_000_000_000 + l[i] as u64;
            l[i] = (cur / 256) as u32;
            rem = cur % 256;
        }
        bytes_le.push(rem as u8);
        while l.len() > 1 && *l.last().unwrap() == 0 {
            l.pop();
        }
    }
    bytes_le.reverse();
    let mut start = 0;
    while start + 1 < bytes_le.len() && bytes_le[start] == 0 {
        start += 1;
    }
    bytes_le[start..].to_vec()
}

fn twos_negate(mag: &[u8]) -> Vec<u8> {
    if mag.len() == 1 && mag[0] == 0 {
        return vec![0];
    }
    let mut out = vec![0u8; mag.len()];
    let mut carry = 1u16;
    for i in (0..mag.len()).rev() {
        let v = (!mag[i] as u16) + carry;
        out[i] = v as u8;
        carry = v >> 8;
    }
    if out[0] & 0x80 == 0 {
        let mut prefixed = Vec::with_capacity(out.len() + 1);
        prefixed.push(0xff);
        prefixed.extend_from_slice(&out);
        canonicalize(&prefixed)
    } else {
        canonicalize(&out)
    }
}
