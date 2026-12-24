//! Status codes shared by the pure Rust layer and the C ABI.

pub type R<T> = Result<T, u32>;

pub const OK: u32 = 0;
pub const E_JSON: u32 = 1;
pub const E_EOF: u32 = 2;
pub const E_EXT: u32 = 3;
pub const E_REC: u32 = 4;
pub const E_UTF8: u32 = 5;
pub const E_LZ4: u32 = 6;
pub const E_HEADER: u32 = 7;
pub const E_TAPE: u32 = 8;
pub const E_KEY: u32 = 9;
pub const E_NEED_SHARED: u32 = 10;
pub const E_UNSUPPORTED: u32 = 11;
pub const E_ALLOC: u32 = 12;
pub const E_DICT: u32 = 13;
pub const E_TRAILING: u32 = 14;

/// Set (OR'd) on a successful tape encode/decode when the shape cache is over
/// its limit and should be cleared by the host before the next call.
pub const FLAG_SHAPES_OVER: u32 = 0x8000_0000;
/// Strip the status flag bits, leaving the error code (0 = success).
pub const STATUS_MASK: u32 = 0x7fff_ffff;

pub fn status(code: u32) -> u32 {
    code & STATUS_MASK
}
