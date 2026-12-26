use crate::decode::DecodeMode;
use crate::encode::EncodeMode;
use crate::error::E_TAPE;
use crate::shape::MAX_SHAPES;
use crate::tape::{
    word, Codec, ARR, BIG_ARR, BIN, BIN_ARR, BIN_LONG, BIN_REF, BIN_ROOMY, EXT, F64, FLOAT_ARR,
    LONG_STR, MAP, OBJ, SCALAR_REC, SET, STR_BYTES, TYPED, WIDE_MAP, WIDE_REC, WIDE_REC_SLOT,
    WIDE_SHAPE,
};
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

#[derive(Default)]
struct JsTapeTokens {
    typed: Vec<usize>,
    wide_obj: bool,
}

fn js_tape_node(
    words: &[u32],
    shapes: &crate::shape::ShapeCache,
    idx: &mut usize,
    tokens: &mut JsTapeTokens,
) {
    if tokens.wide_obj {
        return;
    }
    assert!(*idx < words.len(), "tape overrun");
    let w = words[*idx];
    *idx += 1;
    match w & 15 {
        TYPED => {
            let code = (w >> 4) as usize;
            if (0x200..=0x20b).contains(&code) {
                tokens.typed.push(code);
            }
            match code {
                BIN_REF | BIG_ARR | SCALAR_REC | LONG_STR | FLOAT_ARR => *idx += 2,
                STR_BYTES | BIN_ROOMY | BIN_LONG => *idx += 1,
                BIN_ARR => {
                    let n = words[*idx] as usize;
                    *idx += 1 + 2 * n;
                }
                WIDE_MAP => {
                    let n = words[*idx] as usize;
                    *idx += 1;
                    for _ in 0..2 * n {
                        js_tape_node(words, shapes, idx, tokens);
                    }
                }
                WIDE_REC | WIDE_REC_SLOT => {
                    let n = words[*idx] as usize;
                    *idx += 1;
                    if code == WIDE_REC_SLOT {
                        *idx += 1;
                    }
                    *idx += n;
                    for _ in 0..n {
                        js_tape_node(words, shapes, idx, tokens);
                    }
                }
                _ => *idx += 1,
            }
        }
        OBJ => {
            let id = (w >> 4) as usize;
            if id >= WIDE_SHAPE as usize {
                tokens.wide_obj = true;
                return;
            }
            let count = shapes
                .shapes
                .get(id)
                .map(|shape| shape.keys.len())
                .unwrap_or_else(|| panic!("unknown shape id {id} in tape"));
            for _ in 0..count {
                js_tape_node(words, shapes, idx, tokens);
            }
        }
        ARR | SET => {
            let n = (w >> 4) as usize;
            let mut done = 0usize;
            while done < n {
                let next = words[*idx];
                if (w & 15) == ARR
                    && (next & 15) == TYPED
                    && (next >> 4) as usize == FLOAT_ARR
                {
                    let cnt = words[*idx + 1] as usize;
                    tokens.typed.push(FLOAT_ARR);
                    *idx += 3;
                    done += cnt;
                } else {
                    js_tape_node(words, shapes, idx, tokens);
                    done += 1;
                }
            }
        }
        MAP => {
            let n = (w >> 4) as usize;
            for _ in 0..2 * n {
                js_tape_node(words, shapes, idx, tokens);
            }
        }
        EXT => js_tape_node(words, shapes, idx, tokens),
        _ => {}
    }
}

#[test]
fn bin_long_matches_bin_and_rejects_oversized_length() {
    let mut long = Codec::default();
    long.w = vec![word(TYPED, BIN_LONG), 3];
    long.b = vec![1, 2, 3];
    long.encode_frame(EncodeMode::Normal).unwrap();
    let long_frame = long.out[long.out_start..long.out_start + long.out_len].to_vec();

    let mut short = Codec::default();
    short.w = vec![word(BIN, 3)];
    short.b = vec![1, 2, 3];
    short.encode_frame(EncodeMode::Normal).unwrap();
    let short_frame = short.out[short.out_start..short.out_start + short.out_len].to_vec();
    assert_eq!(long_frame, short_frame);

    let mut beyond_lane = Codec::default();
    beyond_lane.w = vec![word(TYPED, BIN_LONG), 0x8000_0000];
    assert_eq!(beyond_lane.encode_frame(EncodeMode::Normal), Err(E_TAPE));

    let mut past_bytes = Codec::default();
    past_bytes.w = vec![word(TYPED, BIN_LONG), 4];
    past_bytes.b = vec![1, 2, 3];
    assert_eq!(past_bytes.encode_frame(EncodeMode::Normal), Err(E_TAPE));
}

#[test]
fn js_only_tape_tokens_are_gated_when_bin_refs_is_disabled() {
    let record_def = |keys: &[Vec<u8>], values: &[u8]| -> Vec<u8> {
        let mut out = vec![0xd4, 0x72, 0x40];
        if keys.len() <= 15 {
            out.push(0x90 | keys.len() as u8);
        } else {
            out.push(0xdc);
            out.extend_from_slice(&(keys.len() as u16).to_be_bytes());
        }
        for key in keys {
            if key.len() <= 31 {
                out.push(0xa0 | key.len() as u8);
            } else if key.len() <= 255 {
                out.push(0xd9);
                out.push(key.len() as u8);
            } else {
                out.push(0xdb);
                out.extend_from_slice(&(key.len() as u32).to_be_bytes());
            }
            out.extend_from_slice(key);
        }
        out.extend_from_slice(values);
        out
    };

    let mut triggers: Vec<(&str, Vec<u8>)> = vec![
        ("bin_ref", vec![0xc4, 0x01, 0x61]),
        ("bin_arr", vec![0x92, 0xc4, 0x01, 0x61, 0xc4, 0x01, 0x62]),
        (
            "big_arr",
            vec![
                0x92, 0xd3, 0, 0, 0, 0, 0, 0, 0, 1, 0xd3, 0, 0, 0, 0, 0, 0, 0, 2,
            ],
        ),
        (
            "long_str", {
                let mut m = vec![0xda, 0x01, 0x00];
                m.extend_from_slice(&[b'a'; 256]);
                m
            }
        ),
        ("float_arr", {
            let mut m = vec![0xdc, 0x00, 0x10];
            for i in 0..16u8 {
                m.push(0xcb);
                m.extend_from_slice(&(i as f64).to_bits().to_be_bytes());
            }
            m
        }),
        ("float_arr_int_first", {
            let mut m = vec![0xdc, 0x00, 0x11, 0x00];
            for i in 0..16u8 {
                m.push(0xcb);
                m.extend_from_slice(&((i as f64) + 0.5).to_bits().to_be_bytes());
            }
            m
        }),
        ("wide_map", {
            let mut m = vec![0xde, 0x00, 0x20];
            for i in 0..32u8 {
                m.push(i);
                m.push(i + 32);
            }
            m
        }),
        (
            "wide_rec",
            record_def(&[b"a".to_vec(), b"b".to_vec()], &[1, 2]),
        ),
        ("wide_ref", {
            let keys = vec![vec![b'a'; 70000], vec![b'b'; 70000]];
            let mut m = vec![0x92];
            m.extend_from_slice(&record_def(&keys, &[1, 2]));
            m.extend_from_slice(&[0x40, 3, 4]);
            m
        }),
        ("scalar_rec", {
            let keys: Vec<Vec<u8>> = (0..16).map(|i| format!("k{i}").into_bytes()).collect();
            let values0: Vec<u8> = (0..16).collect();
            let values1: Vec<u8> = (16..32).collect();
            let mut m = vec![0x92];
            m.extend_from_slice(&record_def(&keys, &values0));
            m.push(0x40);
            m.extend_from_slice(&values1);
            m
        }),
    ];
    triggers.sort_by_key(|(name, _)| *name);

    for mode in [DecodeMode::Normal, DecodeMode::Sequential, DecodeMode::Dict] {
        let mode_name = match mode {
            DecodeMode::Normal => "Normal",
            DecodeMode::Sequential => "Sequential",
            DecodeMode::Dict => "Dict",
        };
        for (name, mp) in &triggers {
            let frame = lz4_frame(mp);
            let mut on = Codec::default();
            if matches!(mode, DecodeMode::Sequential) && *name == "scalar_rec" {
                on.bin_refs = false;
                on.decode_frame(&frame, mode)
                    .unwrap_or_else(|e| panic!("{name} mode={mode_name} preload: {e:?}"));
            }
            on.bin_refs = true;
            on.decode_frame(&frame, mode)
                .unwrap_or_else(|e| panic!("{name} mode={mode_name} bin_refs=true: {e:?}"));
            let mut on_tokens = JsTapeTokens::default();
            let mut idx = 0;
            js_tape_node(&on.w, &on.shapes, &mut idx, &mut on_tokens);
            let expected: Vec<usize> = match (*name, matches!(mode, DecodeMode::Sequential)) {
                ("bin_ref", _) => vec![BIN_REF],
                ("bin_arr", _) => vec![BIN_ARR],
                ("big_arr", _) => vec![BIG_ARR],
                ("float_arr", _) => vec![FLOAT_ARR],
                ("float_arr_int_first", _) => vec![FLOAT_ARR],
                ("long_str", _) => vec![LONG_STR],
                ("wide_map", true) => vec![],
                ("wide_map", false) => vec![WIDE_MAP],
                ("wide_rec", true) => vec![WIDE_REC_SLOT],
                ("wide_rec", false) => vec![WIDE_REC],
                ("wide_ref", true) => vec![WIDE_REC_SLOT],
                ("wide_ref", false) => vec![WIDE_REC],
                ("scalar_rec", true) => vec![SCALAR_REC],
                ("scalar_rec", false) => vec![WIDE_REC, SCALAR_REC],
                _ => panic!("unknown trigger {name}"),
            };
            for code in expected {
                assert!(
                    on_tokens.typed.contains(&code),
                    "{name} mode={mode_name} bin_refs=true missing typed {code:#x}; got {:x?}",
                    on_tokens.typed
                );
            }
            assert_eq!(
                on_tokens.wide_obj,
                *name == "wide_ref",
                "{name} mode={mode_name} bin_refs=true wide_obj"
            );

            let mut off = Codec::default();
            assert!(!off.bin_refs);
            off.decode_frame(&frame, mode)
                .unwrap_or_else(|e| panic!("{name} mode={mode_name} bin_refs=false: {e:?}"));
            let mut off_tokens = JsTapeTokens::default();
            let mut idx = 0;
            js_tape_node(&off.w, &off.shapes, &mut idx, &mut off_tokens);
            assert_eq!(idx, off.w.len(), "{name} mode={mode_name} tape parse");
            assert!(
                off_tokens.typed.is_empty() && !off_tokens.wide_obj,
                "{name} mode={mode_name} bin_refs=false emitted JS-only tape: typed={:x?} wide={}",
                off_tokens.typed,
                off_tokens.wide_obj
            );
            for writer_only in [STR_BYTES, BIN_ROOMY, BIN_LONG] {
                assert!(
                    !on_tokens.typed.contains(&writer_only)
                        && !off_tokens.typed.contains(&writer_only),
                    "{name} mode={mode_name} decode emitted writer-only token {writer_only:#x}"
                );
            }
        }
    }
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
