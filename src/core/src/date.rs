//! msgpack timestamp (ext 0xff) and ISO-8601 formatting for JSON text.

use crate::error::{E_ALLOC, R};
use crate::util::reserve;

pub const MAX_DATE_MS: f64 = 8_640_000_000_000_000.0;

/// Encode milliseconds since epoch (NaN = invalid date) as msgpackr's timestamp ext.
pub fn encode_date(ms: f64, out: &mut Vec<u8>) {
    if ms.is_nan() {
        out.extend_from_slice(&[0xd4, 0xff, 0xff]);
        return;
    }
    // Dates reach the encoder as integral milliseconds, so avoid fmod for them.
    if ms.fract() == 0.0 && ms.abs() <= MAX_DATE_MS {
        let ms_i = ms as i64;
        let sec = ms_i.div_euclid(1000);
        let millis = ms_i.rem_euclid(1000) as u64;
        if millis == 0 && sec >= 0 && sec <= u32::MAX as i64 {
            out.extend_from_slice(&[0xd6, 0xff]);
            out.extend_from_slice(&(sec as u32).to_be_bytes());
            return;
        }
        if sec > 0 && sec < 17_179_869_184 {
            // 64-bit timestamp: 30-bit nanoseconds + 34-bit seconds.
            let upper = millis * 4_000_000 + ((sec as u64) >> 32);
            let v = (upper << 32) | sec as u32 as u64;
            out.extend_from_slice(&[0xd7, 0xff]);
            out.extend_from_slice(&v.to_be_bytes());
            return;
        }
        let ns = (millis * 1_000_000) as u32;
        out.extend_from_slice(&[0xc7, 12, 0xff]);
        out.extend_from_slice(&ns.to_be_bytes());
        out.extend_from_slice(&sec.to_be_bytes());
        return;
    }
    let seconds = ms / 1000.0;
    // JS Date.getMilliseconds(): time modulo 1000 in [0, 999].
    let millis = ((ms % 1000.0) + 1000.0) % 1000.0;
    if millis == 0.0 && seconds >= 0.0 && seconds < 4_294_967_296.0 {
        out.extend_from_slice(&[0xd6, 0xff]);
        out.extend_from_slice(&(seconds as u32).to_be_bytes());
        return;
    }
    if seconds > 0.0 && seconds < 17_179_869_184.0 {
        // 64-bit timestamp: 30-bit nanoseconds + 34-bit seconds.
        let upper = millis * 4_000_000.0 + (seconds / 4_294_967_296.0).floor();
        let lower = (seconds as u64 as u32) as u32;
        let v = ((upper as u64) << 32) | lower as u64;
        out.extend_from_slice(&[0xd7, 0xff]);
        out.extend_from_slice(&v.to_be_bytes());
        return;
    }
    // 96-bit timestamp: 32-bit nanoseconds + 64-bit signed seconds.
    let ns = (millis * 1_000_000.0) as u32;
    let sec = seconds.floor() as i64;
    out.extend_from_slice(&[0xc7, 12, 0xff]);
    out.extend_from_slice(&ns.to_be_bytes());
    out.extend_from_slice(&sec.to_be_bytes());
}

/// Decode a timestamp ext payload into milliseconds since epoch (NaN when invalid).
pub fn decode_date(data: &[u8]) -> f64 {
    match data.len() {
        4 => {
            let sec = u32::from_be_bytes([data[0], data[1], data[2], data[3]]) as f64;
            sec * 1000.0
        }
        8 => {
            let mut b = [0u8; 8];
            b.copy_from_slice(data);
            let v = u64::from_be_bytes(b);
            let ns = (v >> 34) as f64;
            let sec = (v & 0x3_ffff_ffff) as f64;
            sec * 1000.0 + ns / 1_000_000.0
        }
        12 => {
            let ns = u32::from_be_bytes([data[0], data[1], data[2], data[3]]) as f64;
            let mut b = [0u8; 8];
            b.copy_from_slice(&data[4..12]);
            let sec = i64::from_be_bytes(b) as f64;
            sec * 1000.0 + ns / 1_000_000.0
        }
        _ => f64::NAN,
    }
}

/// JS ToIntegerOrInfinity/TimeClip truncation toward zero.
pub fn clip_time(ms: f64) -> Option<i64> {
    if !ms.is_finite() {
        return None;
    }
    let t = ms.trunc();
    if t.abs() > MAX_DATE_MS {
        return None;
    }
    Some(t as i64)
}

/// Format milliseconds as an ISO-8601 UTC string (`toISOString` shape).
/// Returns None for invalid / out-of-range dates.
pub fn iso_string(ms: f64) -> R<Option<String>> {
    use std::fmt::Write as _;
    let t = match clip_time(ms) {
        Some(t) => t,
        None => return Ok(None),
    };
    let days = t.div_euclid(86_400_000);
    let rem = t.rem_euclid(86_400_000);
    let hour = rem / 3_600_000;
    let minute = (rem / 60_000) % 60;
    let second = (rem / 1000) % 60;
    let milli = rem % 1000;
    let (year, month, day) = civil_from_days(days);
    let mut out = String::new();
    reserve(&mut out, 40)?;
    if (0..=9999).contains(&year) {
        write!(
            out,
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
            year, month, day, hour, minute, second, milli
        )
        .map_err(|_| E_ALLOC)?;
    } else if year < 0 {
        write!(
            out,
            "-{:06}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
            -year, month, day, hour, minute, second, milli
        )
        .map_err(|_| E_ALLOC)?;
    } else {
        write!(
            out,
            "+{:06}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
            year, month, day, hour, minute, second, milli
        )
        .map_err(|_| E_ALLOC)?;
    }
    Ok(Some(out))
}

/// Howard Hinnant's civil_from_days: days since 1970-01-01 -> (year, month 1-12, day 1-31).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32; // [1, 12]
    let year = if m <= 2 { y + 1 } else { y };
    (year, m, d)
}
