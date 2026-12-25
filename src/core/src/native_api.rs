use crate::decode::DecodeMode;
use crate::encode::EncodeMode;
use crate::shape::MAX_SHAPES;
use crate::tape::{word, Codec, F64, OBJ};
use crate::{Codec as NativeCodec, Error, Value};
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

thread_local! {
    static ALLOC_ARMED: Cell<bool> = const { Cell::new(false) };
    static ALLOC_REMAINING: Cell<usize> = const { Cell::new(0) };
    static ALLOC_TRIGGERED: Cell<bool> = const { Cell::new(false) };
}

fn should_fail_alloc() -> bool {
    ALLOC_ARMED
        .try_with(|armed| {
            if !armed.get() {
                return false;
            }
            ALLOC_REMAINING
                .try_with(|remaining| {
                    let left = remaining.get();
                    if left == 0 {
                        let _ = ALLOC_TRIGGERED.try_with(|t| t.set(true));
                        true
                    } else {
                        remaining.set(left - 1);
                        false
                    }
                })
                .unwrap_or(false)
        })
        .unwrap_or(false)
}

struct FailingAlloc;

unsafe impl GlobalAlloc for FailingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if should_fail_alloc() {
            std::ptr::null_mut()
        } else {
            unsafe { System.alloc(layout) }
        }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        if should_fail_alloc() {
            std::ptr::null_mut()
        } else {
            unsafe { System.alloc_zeroed(layout) }
        }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        if should_fail_alloc() {
            std::ptr::null_mut()
        } else {
            unsafe { System.realloc(ptr, layout, new_size) }
        }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static TEST_ALLOC: FailingAlloc = FailingAlloc;

fn arm_alloc_failure(remaining: usize) {
    ALLOC_REMAINING.with(|r| r.set(remaining));
    ALLOC_TRIGGERED.with(|t| t.set(false));
    ALLOC_ARMED.with(|a| a.set(true));
}

fn disarm_alloc_failure() -> bool {
    ALLOC_ARMED.with(|a| a.set(false));
    ALLOC_TRIGGERED.with(|t| t.get())
}

#[test]
fn seq_pack_failure_rolls_back_record_slots() {
    let mut c = Codec::default();
    let id = c.shapes.intern_keys(vec!["a".to_string()]).unwrap();
    c.w = vec![word(OBJ, id as usize), F64];
    c.f.clear();
    let before = c.seq_enc.slots.iter().filter(|s| s.is_some()).count();
    assert!(c.seq_pack(EncodeMode::Sequential).is_err());
    let after = c.seq_enc.slots.iter().filter(|s| s.is_some()).count();
    assert_eq!(after, before);
}

#[test]
fn bigint_boundary_json_text_is_exact() {
    // The same frames as tests/api.rs, written by 0.2.8 and the new JS host.
    // This checks the raw JSON text for values serde_json cannot keep exact
    // when parsed into serde_json::Value (below -2^63 and above 2^64 - 1).
    let frames: &[(&str, &str)] = &[
        ("0", "0101090a90d30000000000000000"),
        ("1", "0101090a90d30000000000000001"),
        ("-1", "0101090a90d3ffffffffffffffff"),
        ("2147483648", "0101090a90d30000000080000000"),
        ("-2147483648", "0101090a90d3ffffffff80000000"),
        ("9007199254740992", "0101090a90d30020000000000000"),
        ("-9007199254740992", "0101090a90d3ffe0000000000000"),
        ("9223372036854775807", "0101090a90d37fffffffffffffff"),
        ("9223372036854775808", "0101090a90cf8000000000000000"),
        ("-9223372036854775808", "0101090a90d38000000000000000"),
        (
            "-9223372036854775809",
            "0101120f33d842ff0100807fffffffffffffff",
        ),
        ("18446744073709551615", "0101090a90cfffffffffffffffff"),
        (
            "18446744073709551616",
            "0101121032d84200010090010000000000000000",
        ),
    ];
    let decode_hex = |hex: &str| -> Vec<u8> {
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect()
    };
    for &(decimal, hex) in frames {
        let mut c = Codec::default();
        c.decode_json_frame(&decode_hex(hex)).unwrap();
        assert_eq!(std::str::from_utf8(&c.json).unwrap(), decimal);
    }
}

#[test]
fn native_decode_frame_respects_shape_budget() {
    let mut gen = Codec::default();
    let mut dec = Codec::default();
    for i in 0..400 {
        let json = format!("{{\"k{i}\":1}}");
        gen.encode_json_frame(json.as_bytes()).unwrap();
        let frame = gen.out[gen.out_start..gen.out_start + gen.out_len].to_vec();
        dec.decode_frame(&frame, DecodeMode::Normal).unwrap();
    }
    assert!(dec.shapes.shapes.len() <= MAX_SHAPES + 2);
}

fn literal_block(mp: &[u8]) -> Vec<u8> {
    let n = mp.len();
    let mut out = Vec::with_capacity(n + 16);
    if n < 15 {
        out.push((n as u8) << 4);
    } else {
        out.push(0xf0);
        let mut k = n - 15;
        while k >= 255 {
            out.push(255);
            k -= 255;
        }
        out.push(k as u8);
    }
    out.extend_from_slice(mp);
    out
}

fn lz4_frame(mp: &[u8]) -> Vec<u8> {
    let comp = literal_block(mp);
    let mut out = Vec::with_capacity(10 + comp.len());
    out.extend_from_slice(&[4, 4]);
    out.extend_from_slice(&(mp.len() as u32).to_be_bytes());
    out.extend_from_slice(&(comp.len() as u32).to_be_bytes());
    out.extend_from_slice(&comp);
    out
}

fn sweep_decode_failure(name: &str, frame: &[u8], clean_frame: &[u8], clean_value: &Value) {
    let mut saw_failure = false;
    for fail_at in 1..=10_000usize {
        let mut codec = NativeCodec::new();
        arm_alloc_failure(fail_at);
        let res = codec.decode(frame);
        let triggered = disarm_alloc_failure();
        if !triggered {
            assert_eq!(
                res,
                Err(Error::TrailingData),
                "{name}: fail_at={fail_at} unexpectedly returned {res:?}"
            );
            break;
        }
        saw_failure = true;
        assert_eq!(
            res,
            Err(Error::OutOfMemory),
            "{name}: fail_at={fail_at} returned {res:?} instead of OutOfMemory"
        );
        let clean = codec
            .decode(clean_frame)
            .unwrap_or_else(|e| panic!("{name}: clean decode after fail_at={fail_at}: {e:?}"));
        assert_eq!(clean, *clean_value, "{name}: fail_at={fail_at}");
    }
    assert!(saw_failure, "{name}: allocator was never hit during decode");
}

#[test]
fn decode_allocation_failures_are_fallible() {
    let mut encoder = NativeCodec::new();
    let clean_value = Value::String("ok".to_string());
    let clean_frame = encoder.encode(&clean_value).expect("clean encode failed");

    let mut key_frame = Vec::with_capacity(10 + 65536);
    key_frame.push(0x81);
    key_frame.push(0xdb);
    key_frame.extend_from_slice(&65536u32.to_be_bytes());
    key_frame.extend(std::iter::repeat_n(b'a', 65536));
    key_frame.push(0x01);
    key_frame.push(0x00);
    sweep_decode_failure(
        "long-interned-key",
        &lz4_frame(&key_frame),
        &clean_frame,
        &clean_value,
    );

    let float_key_frame = [
        0x81, 0xcb, 0x3f, 0xf8, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00,
    ];
    sweep_decode_failure(
        "float-map-key",
        &lz4_frame(&float_key_frame),
        &clean_frame,
        &clean_value,
    );
}

fn block_stream() -> Vec<u8> {
    let mut blocks = Vec::new();
    // A block whose output reservation is failed by the allocator.
    blocks.extend_from_slice(&(1u32 << 20).to_le_bytes());
    blocks.extend_from_slice(&1u32.to_le_bytes());
    blocks.push(0);
    // A second valid literal block containing the msgpack integer 1.
    blocks.extend_from_slice(&1u32.to_le_bytes());
    blocks.extend_from_slice(&2u32.to_le_bytes());
    blocks.extend_from_slice(&[0x10, 0x01]);
    blocks
}

#[test]
fn block_reserve_uncommitted_bytes_are_invisible() {
    let mut block = Vec::new();
    block.extend_from_slice(&1u32.to_le_bytes());
    block.extend_from_slice(&2u32.to_le_bytes());
    block.extend_from_slice(&[0x10, 0x01]);
    let mut c = Codec::default();
    let p = c.block_reserve(block.len() + 8).unwrap();
    assert_eq!(c.recv.len(), 0);
    assert_eq!(c.block_need(), 8);
    unsafe {
        std::ptr::copy_nonoverlapping(block.as_ptr(), p, block.len());
        std::ptr::write_bytes(p.add(block.len()), 0xff, 8);
    }
    assert_eq!(c.recv.len(), 0);
    assert_eq!(c.block_need(), 8);
    assert_eq!(c.block_next_batch(), Ok(0));
    assert_eq!(c.block_next_raw(), Ok(crate::BLOCK_NEED_MORE));
    unsafe { c.block_commit(block.len()) };
    assert_eq!(c.recv.len(), block.len());
    assert_eq!(
        c.block_need(),
        0,
        "len={} pos={} block_len={}",
        c.recv.len(),
        c.recv_pos,
        c.block_len
    );
    assert_eq!(c.block_next_batch(), Ok(1));
    assert_eq!(c.block_error, 0);
    assert_eq!(c.block_next_batch(), Ok(0));
    assert_eq!(c.block_need(), 8);
}

#[test]
fn block_reservation_failure_skips_block_and_keeps_stream() {
    let mut encoder = NativeCodec::new();
    let clean_value = Value::String("ok".to_string());
    let clean_frame = encoder.encode(&clean_value).expect("clean encode failed");

    let mut c = Codec::default();
    c.recv = block_stream();
    arm_alloc_failure(0);
    let first = c.block_next_batch();
    assert!(disarm_alloc_failure(), "load_block allocation was not hit");
    assert_eq!(first, Err(crate::error::E_ALLOC));
    assert_eq!(c.block_next_batch(), Ok(1));
    assert_eq!(c.block_error, 0);
    assert_eq!(c.decode_frame(&clean_frame, DecodeMode::Normal), Ok(()));

    let mut c = Codec::default();
    c.recv = block_stream();
    arm_alloc_failure(0);
    let first = c.block_next_raw();
    assert!(
        disarm_alloc_failure(),
        "block_next_raw allocation was not hit"
    );
    assert_eq!(first, Err(crate::error::E_ALLOC));
    assert_eq!(c.block_next_raw(), Ok(crate::BLOCK_VALUE));
    assert_eq!(c.out_len, 1);
    assert_eq!(&c.out[c.out_start..c.out_start + c.out_len], &[0x01]);
    assert_eq!(c.decode_frame(&clean_frame, DecodeMode::Normal), Ok(()));
}
