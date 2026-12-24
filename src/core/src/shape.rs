//! Interned object shapes (key sequences) shared by encoding and decoding.

use crate::error::{E_TAPE, R};
use crate::util::{hdr, put_str};
use std::collections::HashMap;

/// Drop all shapes once either limit is exceeded between top-level calls.
pub const MAX_SHAPES: usize = 256;
pub const MAX_KEY_BYTES: usize = 131_072;

#[derive(Default)]
pub struct Shape {
    pub keys: Vec<String>,
    /// msgpack encoding of the keys array (record definition payload).
    pub enc: Vec<u8>,
    /// Last frame epoch/slot used by the normal record encoder.
    pub epoch: u32,
    pub slot: u8,
}

pub struct ShapeCache {
    pub shapes: Vec<Shape>,
    pub by_enc: HashMap<Vec<u8>, u32>,
    pub key_bytes: usize,
    /// Largest JSON encoding of any cached keys array (reserved in `aux`).
    pub max_json_keys: usize,
    pub epoch: u32,
    pub over: bool,
    /// Recently interned/looked-up shape ids for cheap repeated record definitions.
    recent: [u32; 4],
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
            recent: [u32::MAX; 4],
        }
    }
}

impl ShapeCache {
    #[inline]
    pub fn lookup(&mut self, raw: &[u8]) -> Option<u32> {
        for &id in &self.recent {
            if id == u32::MAX {
                continue;
            }
            if let Some(sh) = self.shapes.get(id as usize) {
                if sh.enc.as_slice() == raw {
                    return Some(id);
                }
            }
        }
        let id = self.by_enc.get(raw).copied()?;
        self.remember(id);
        Some(id)
    }

    #[inline]
    fn remember(&mut self, id: u32) {
        if self.recent[0] == id {
            return;
        }
        self.recent.copy_within(0..3, 1);
        self.recent[0] = id;
    }
    pub fn intern_keys(&mut self, keys: &[String]) -> R<u32> {
        if keys.len() > 0x0fff_ffff {
            return Err(E_TAPE);
        }
        let mut enc = Vec::new();
        let cap = keys.iter().map(|k| k.len() + 5).sum::<usize>();
        if enc.try_reserve(cap).is_err() {
            return Err(crate::error::E_ALLOC);
        }
        hdr(&mut enc, keys.len(), 0x90, 16, 0, 0xdc);
        for k in keys {
            put_str(&mut enc, k.as_bytes());
        }
        if let Some(&id) = self.by_enc.get(enc.as_slice()) {
            self.remember(id);
            return Ok(id);
        }
        let id = self.shapes.len() as u32;
        if self.shapes.try_reserve(1).is_err() || self.by_enc.try_reserve(1).is_err() {
            return Err(crate::error::E_ALLOC);
        }
        let mut kcopy = Vec::new();
        if kcopy.try_reserve(keys.len()).is_err() {
            return Err(crate::error::E_ALLOC);
        }
        kcopy.extend(keys.iter().cloned());
        let mut enc_key = Vec::new();
        if enc_key.try_reserve(enc.len()).is_err() {
            return Err(crate::error::E_ALLOC);
        }
        enc_key.extend_from_slice(&enc);
        self.key_bytes += enc.len();
        let json_len = crate::json::json_key_array_len(&kcopy);
        if json_len > self.max_json_keys {
            self.max_json_keys = json_len;
        }
        self.by_enc.insert(enc_key, id);
        self.shapes.push(Shape {
            keys: kcopy,
            enc,
            epoch: 0,
            slot: 0,
        });
        self.remember(id);
        Ok(id)
    }

    #[inline]
    pub fn is_over(&self) -> bool {
        self.shapes.len() > MAX_SHAPES || self.key_bytes > MAX_KEY_BYTES
    }

    pub fn mark_over(&mut self) {
        if self.is_over() {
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
        self.recent = [u32::MAX; 4];
    }
}
