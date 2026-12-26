//! Interned object shapes (key sequences) shared by encoding and decoding.

use crate::error::{E_ALLOC, E_TAPE, R};
use crate::util::{copy, hdr, put_str, reserve};
use std::collections::HashMap;

/// Drop all shapes once either limit is exceeded between top-level calls.
pub const MAX_SHAPES: usize = 4096;
pub const MAX_KEY_BYTES: usize = 131_072;
/// Uncached record definitions a full cache may refuse before it is dropped, so
/// it follows the data without being rebuilt for every call.
const MAX_REFUSED: u32 = 4096;

#[derive(Default)]
pub struct Shape {
    pub keys: Vec<String>,
    /// msgpack encoding of the keys array (record definition payload).
    pub enc: Vec<u8>,
    /// Last frame epoch/slot used by the normal record encoder.
    pub epoch: u32,
    pub slot: u8,
    /// Cached sequential/dictionary shared slot for this shape.
    pub seq_slot: u8,
    pub dict_slot: u8,
}

pub struct ShapeCache {
    pub shapes: Vec<Shape>,
    pub by_enc: HashMap<Vec<u8>, u32>,
    pub key_bytes: usize,
    /// Largest JSON encoding of any cached keys array (reserved in `aux`).
    pub max_json_keys: usize,
    pub epoch: u32,
    pub over: bool,
    refused: u32,
    /// Last shape id seen per `quick_hash`, to skip the hash map for repeated keys.
    recent: [u32; RECENT],
    /// Hashes of recently seen inline wide record definitions, so a key set
    /// that recurs can be promoted to a shape without caching one-shot sets.
    wide_recent: [u64; WIDE_RECENT],
    wide_next: usize,
    wide_len: usize,
}

const RECENT: usize = 64;
const WIDE_RECENT: usize = 16;

/// Cheap slot number from samples of the encoded keys; collisions only cost a
/// hash map lookup.
#[inline]
fn quick_hash(raw: &[u8]) -> usize {
    let at = |i: usize| match raw.get(i..i + 8) {
        Some(b) => u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]),
        None => 0,
    };
    let n = raw.len();
    let h = if n >= 8 {
        at(0) ^ at(n - 8).rotate_left(21) ^ at((n - 8) / 2).rotate_left(42)
    } else {
        raw.iter().fold(0, |h, &c| h << 8 | c as u64)
    };
    ((h ^ n as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15) >> 58) as usize
}

impl Default for ShapeCache {
    fn default() -> Self {
        Self {
            shapes: Vec::new(),
            by_enc: HashMap::new(),
            key_bytes: 0,
            max_json_keys: 0,
            epoch: 0,
            over: false,
            refused: 0,
            recent: [u32::MAX; RECENT],
            wide_recent: [0; WIDE_RECENT],
            wide_next: 0,
            wide_len: 0,
        }
    }
}

impl ShapeCache {
    #[inline]
    pub fn lookup(&mut self, raw: &[u8]) -> Option<u32> {
        let slot = quick_hash(raw);
        let id = self.recent[slot];
        if let Some(sh) = self.shapes.get(id as usize) {
            if sh.enc.as_slice() == raw {
                return Some(id);
            }
        }
        let id = self.by_enc.get(raw).copied()?;
        self.recent[slot] = id;
        Some(id)
    }

    pub fn intern_keys(&mut self, keys: Vec<String>) -> R<u32> {
        if keys.len() > 0x0fff_ffff {
            return Err(E_TAPE);
        }
        let mut cap = 5usize;
        for k in &keys {
            let add = k.len().checked_add(5).ok_or(E_ALLOC)?;
            cap = cap.checked_add(add).ok_or(E_ALLOC)?;
        }
        let mut enc = Vec::new();
        reserve(&mut enc, cap)?;
        hdr(&mut enc, keys.len(), 0x90, 16, 0, 0xdc);
        for k in &keys {
            put_str(&mut enc, k.as_bytes());
        }
        if let Some(&id) = self.by_enc.get(enc.as_slice()) {
            return Ok(id);
        }
        let id = self.shapes.len() as u32;
        if id >= crate::tape::WIDE_SHAPE {
            return Err(E_TAPE);
        }
        let new_key_bytes = self.key_bytes.checked_add(enc.len()).ok_or(E_ALLOC)?;
        reserve(&mut self.shapes, 1)?;
        reserve(&mut self.by_enc, 1)?;
        let enc_key: Vec<u8> = copy(enc.as_slice())?;
        let json_len = crate::json::json_key_array_len(&keys);
        self.key_bytes = new_key_bytes;
        if json_len > self.max_json_keys {
            self.max_json_keys = json_len;
        }
        self.by_enc.insert(enc_key, id);
        self.shapes.push(Shape {
            keys,
            enc,
            epoch: 0,
            slot: 0,
            seq_slot: u8::MAX,
            dict_slot: u8::MAX,
        });
        Ok(id)
    }

    /// Copy borrowed keys into a fallible owned vector and intern them.
    pub fn intern_keys_cloned(&mut self, keys: &[String]) -> R<u32> {
        let mut owned: Vec<String> = Vec::new();
        reserve(&mut owned, keys.len())?;
        for k in keys {
            owned.push(copy(k.as_str())?);
        }
        self.intern_keys(owned)
    }

    /// Record a wide record definition and report whether it was already seen.
    pub fn seen_wide_record(&mut self, raw: &[u8]) -> bool {
        let mut h = 0xcbf2_9ce4_8422_2325u64;
        for &b in raw {
            h ^= b as u64;
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
        let h = h.wrapping_mul(0x9e37_79b9_7f4a_7c15);
        if self.wide_recent[..self.wide_len].contains(&h) {
            return true;
        }
        if self.wide_len < WIDE_RECENT {
            self.wide_recent[self.wide_len] = h;
            self.wide_len += 1;
        } else {
            self.wide_recent[self.wide_next] = h;
            self.wide_next = (self.wide_next + 1) % WIDE_RECENT;
        }
        false
    }

    #[inline]
    pub fn is_over(&self) -> bool {
        self.shapes.len() > MAX_SHAPES || self.key_bytes > MAX_KEY_BYTES
    }

    /// Whether a definition of `len` bytes still fits; counts refusals.
    #[inline]
    pub fn has_room(&mut self, len: usize) -> bool {
        if self.shapes.len() < MAX_SHAPES && self.key_bytes.saturating_add(len) <= MAX_KEY_BYTES {
            return true;
        }
        self.refused = self.refused.saturating_add(1);
        false
    }

    pub fn mark_over(&mut self) {
        if self.is_over() || self.refused >= MAX_REFUSED {
            self.over = true;
        }
    }

    pub fn clear(&mut self) {
        self.shapes.clear();
        self.by_enc.clear();
        self.key_bytes = 0;
        self.max_json_keys = 0;
        self.epoch = 0;
        self.over = false;
        self.refused = 0;
        self.recent = [u32::MAX; RECENT];
        self.wide_next = 0;
        self.wide_len = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn full_cache() -> ShapeCache {
        let mut cache = ShapeCache::default();
        for i in 0..MAX_SHAPES {
            let id = cache.intern_keys(vec![format!("k{i}")]).unwrap();
            assert_eq!(id as usize, i);
        }
        cache
    }

    #[test]
    fn refused_definitions_drop_between_calls_and_refill() {
        let mut cache = full_cache();
        assert!(!cache.is_over());
        for _ in 0..MAX_REFUSED - 1 {
            assert!(!cache.has_room(16));
        }
        assert_eq!(cache.shapes.len(), MAX_SHAPES);
        assert!(!cache.over);
        cache.mark_over();
        assert!(
            !cache.over,
            "refusals below the limit must not drop the cache"
        );

        assert!(!cache.has_room(16));
        assert!(
            !cache.over,
            "has_room must not latch over in the middle of a call"
        );
        cache.mark_over();
        assert!(
            cache.over,
            "the refused definition must drop the cache between calls"
        );

        cache.clear();
        assert!(!cache.over);
        assert!(cache.has_room(16));
        let id = cache.intern_keys(vec!["k0".to_string()]).unwrap();
        assert_eq!(
            id, 0,
            "a shape repeated after the drop must start from the first use again"
        );
    }

    #[test]
    fn key_bytes_limit_refuses_and_marks_over() {
        let mut cache = ShapeCache::default();
        cache.intern_keys(vec!["x".repeat(MAX_KEY_BYTES)]).unwrap();
        assert!(cache.key_bytes > MAX_KEY_BYTES);
        assert!(!cache.has_room(1));
        cache.mark_over();
        assert!(cache.over);
        cache.clear();
        assert!(!cache.is_over());
        assert!(cache.has_room(1));
    }
}
