use crate::decode::DecodeMode;
use crate::encode::EncodeMode;
use crate::shape::MAX_SHAPES;
use crate::tape::{word, Codec, F64, OBJ};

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

#[test]
fn block_reservation_failure_skips_block_and_keeps_stream() {
    let mut blocks = Vec::new();
    // A block whose output reservation will be failed by the test hook.
    blocks.extend_from_slice(&(1u32 << 20).to_le_bytes());
    blocks.extend_from_slice(&1u32.to_le_bytes());
    blocks.push(0);
    // A second valid literal block containing the msgpack integer 1.
    blocks.extend_from_slice(&1u32.to_le_bytes());
    blocks.extend_from_slice(&2u32.to_le_bytes());
    blocks.extend_from_slice(&[0x10, 0x01]);

    let mut c = Codec::default();
    c.recv = blocks.clone();
    crate::util::fail_next_reserve();
    assert_eq!(c.block_next_batch(), Err(crate::error::E_ALLOC));
    assert_eq!(c.block_next_batch(), Ok(1));
    assert_eq!(c.block_error, 0);

    let mut c = Codec::default();
    c.recv = blocks;
    crate::util::fail_next_reserve();
    assert_eq!(c.block_next_raw(), Err(crate::error::E_ALLOC));
    assert_eq!(c.block_next_raw(), Ok(crate::BLOCK_VALUE));
    assert_eq!(c.out_len, 1);
    assert_eq!(&c.out[c.out_start..c.out_start + c.out_len], &[0x01]);
}
