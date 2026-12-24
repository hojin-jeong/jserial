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

#[derive(Default)]
pub struct ShapeCache {
    pub shapes: Vec<Shape>,
    pub by_enc: HashMap<Vec<u8>, u32>,
    pub key_bytes: usize,
    pub epoch: u32,
    pub over: bool,
}

impl ShapeCache {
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
        self.by_enc.insert(enc_key, id);
        self.shapes.push(Shape {
            keys: kcopy,
            enc,
            epoch: 0,
            slot: 0,
        });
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
        self.epoch = 0;
        self.over = false;
    }
}
