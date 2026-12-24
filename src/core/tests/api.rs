use jserial::{BigInt, Codec, Error, Value};
use serde::de::{Error as DeError, MapAccess, Visitor};
use serde::ser::Error as SerError;
use serde::ser::{SerializeMap, SerializeStruct};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::fmt;

fn roundtrip(codec: &mut Codec, value: &Value) -> Value {
    let frame = codec.encode(value).expect("encode failed");
    codec.decode(&frame).expect("decode failed")
}

fn sample_value() -> Value {
    Value::Object(vec![
        ("null".to_string(), Value::Null),
        ("undefined".to_string(), Value::Undefined),
        ("bool".to_string(), Value::Bool(true)),
        ("number".to_string(), Value::Number(1234.5)),
        (
            "bigint".to_string(),
            Value::BigInt(BigInt::from_i64(-123456789012345)),
        ),
        (
            "string".to_string(),
            Value::String("한글 😀 text".to_string()),
        ),
        ("bytes".to_string(), Value::Bytes(vec![0, 1, 2, 255])),
        ("date".to_string(), Value::Date(1_234_567_890_123.0)),
        (
            "array".to_string(),
            Value::Array(vec![
                Value::Number(1.0),
                Value::String("two".to_string()),
                Value::Bool(false),
            ]),
        ),
        (
            "set".to_string(),
            Value::Set(vec![Value::Number(3.0), Value::String("x".to_string())]),
        ),
        (
            "nested".to_string(),
            Value::Object(vec![
                ("a".to_string(), Value::Number(1.0)),
                ("b".to_string(), Value::Array(Vec::new())),
                ("c".to_string(), Value::Object(Vec::new())),
            ]),
        ),
    ])
}

#[test]
fn roundtrip_common_types() {
    let mut codec = Codec::new();
    let value = sample_value();
    assert_eq!(roundtrip(&mut codec, &value), value);
    // A reused codec keeps working across separate calls.
    assert_eq!(roundtrip(&mut codec, &value), value);
}

#[test]
fn roundtrip_edge_values() {
    let mut codec = Codec::new();
    let cases = vec![
        Value::Null,
        Value::Undefined,
        Value::Bool(true),
        Value::Bool(false),
        Value::Number(0.0),
        Value::Number(-0.0),
        Value::Number(1.5),
        Value::Number(-123.456),
        Value::Number(f64::MAX),
        Value::Number(f64::MIN_POSITIVE),
        Value::String(String::new()),
        Value::String("plain ASCII".to_string()),
        Value::String("😀🚀".to_string()),
        Value::String("긴 한글 문자열".repeat(100)),
        Value::Bytes(Vec::new()),
        Value::Bytes((0..=255).cycle().take(70_000).collect()),
        Value::Array(Vec::new()),
        Value::Set(Vec::new()),
        Value::Object(Vec::new()),
        Value::Date(-1.0),
        Value::Date(0.0),
        Value::Date(-123_456_789_012.0),
        Value::Date(1_234_567_890_123.0),
    ];
    for value in cases {
        assert_eq!(roundtrip(&mut codec, &value), value, "value: {value:?}");
    }
}

#[test]
fn number_negative_zero_becomes_zero() {
    let mut codec = Codec::new();
    let decoded = roundtrip(&mut codec, &Value::Number(-0.0));
    match decoded {
        Value::Number(n) => assert_eq!(n.to_bits(), 0),
        other => panic!("expected number, got {other:?}"),
    }
}

#[test]
fn number_non_finite_roundtrip() {
    let mut codec = Codec::new();
    for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let decoded = roundtrip(&mut codec, &Value::Number(value));
        match decoded {
            Value::Number(n) => {
                if value.is_nan() {
                    assert!(n.is_nan());
                } else {
                    assert_eq!(n, value);
                }
            }
            other => panic!("expected number, got {other:?}"),
        }
    }
}

#[test]
fn invalid_date_is_preserved() {
    let mut codec = Codec::new();
    let decoded = roundtrip(&mut codec, &Value::Date(f64::NAN));
    match decoded {
        Value::Date(ms) => assert!(ms.is_nan()),
        other => panic!("expected date, got {other:?}"),
    }
}

#[test]
fn date_encoding_requires_js_milliseconds() {
    let mut codec = Codec::new();
    for ms in [
        f64::INFINITY,
        f64::NEG_INFINITY,
        1.5,
        -0.5,
        8_640_000_000_000_001.0,
        -8_640_000_000_000_001.0,
    ] {
        let err = codec.encode(&Value::Date(ms)).unwrap_err();
        assert_eq!(err, Error::InvalidDate, "ms: {ms}");
        assert!(err.to_string().contains("invalid date"), "{err}");
    }
    for ms in [
        -8_640_000_000_000_000.0,
        -1.0,
        -0.0,
        0.0,
        1.0,
        8_640_000_000_000_000.0,
    ] {
        let frame = codec.encode(&Value::Date(ms)).expect("valid date");
        let decoded = codec.decode(&frame).expect("decode date");
        match decoded {
            Value::Date(v) => assert_eq!(v, ms),
            other => panic!("expected date, got {other:?}"),
        }
    }
    // The codec remains usable after an invalid date error.
    let frame = codec
        .encode(&Value::Date(123.0))
        .expect("encode after error");
    assert_eq!(codec.decode(&frame).unwrap(), Value::Date(123.0));
}

#[test]
fn object_insertion_order_is_preserved() {
    let mut codec = Codec::new();
    let value = Value::Object(vec![
        ("z".to_string(), Value::Number(1.0)),
        ("a".to_string(), Value::Number(2.0)),
        ("m".to_string(), Value::Number(3.0)),
    ]);
    match roundtrip(&mut codec, &value) {
        Value::Object(entries) => {
            let keys: Vec<&str> = entries.iter().map(|(k, _)| k.as_str()).collect();
            assert_eq!(keys, ["z", "a", "m"]);
        }
        other => panic!("expected object, got {other:?}"),
    }
}

#[test]
fn duplicate_object_keys_are_rejected() {
    let mut codec = Codec::new();
    let duplicate = Value::Object(vec![
        ("x".to_string(), Value::Null),
        ("x".to_string(), Value::Bool(true)),
    ]);
    assert_eq!(
        codec.encode(&duplicate),
        Err(Error::DuplicateKey("x".to_string()))
    );
    assert!(codec
        .encode(&duplicate)
        .unwrap_err()
        .to_string()
        .contains("duplicate object key"));

    let nested = Value::Array(vec![Value::Object(vec![(
        "outer".to_string(),
        Value::Object(vec![
            ("k".to_string(), Value::Number(1.0)),
            ("k".to_string(), Value::Number(2.0)),
        ]),
    )])]);
    assert_eq!(
        codec.encode(&nested),
        Err(Error::DuplicateKey("k".to_string()))
    );
    assert_eq!(
        codec.encode_from(&DuplicateSerdeNested),
        Err(Error::DuplicateKey("dup".to_string()))
    );

    // After rejecting duplicates the codec still encodes ordinary data.
    let valid = Value::Object(vec![
        ("x".to_string(), Value::Null),
        ("__proto__".to_string(), Value::Bool(true)),
    ]);
    assert_eq!(roundtrip(&mut codec, &valid), valid);

    // Duplicate keys nested inside an otherwise repeated valid shape.
    let repeated = Value::Array(vec![
        Value::Object(vec![("ok".to_string(), Value::Number(1.0))]),
        Value::Object(vec![
            (
                "outer".to_string(),
                Value::Object(vec![
                    ("a".to_string(), Value::Number(1.0)),
                    ("b".to_string(), Value::Number(2.0)),
                ]),
            ),
            ("extra".to_string(), Value::Null),
        ]),
        Value::Object(vec![
            (
                "outer".to_string(),
                Value::Object(vec![
                    ("a".to_string(), Value::Number(1.0)),
                    ("b".to_string(), Value::Number(2.0)),
                ]),
            ),
            ("extra".to_string(), Value::Bool(true)),
        ]),
    ]);
    assert_eq!(roundtrip(&mut codec, &repeated), repeated);
}

#[test]
fn decoded_duplicate_shape_does_not_poison_later_encodes() {
    let mut codec = Codec::new();
    // A wire map with duplicate keys interns a duplicate shape while decoding.
    let frame = frame_from_mp(&[0x82, 0xa1, b'k', 0x01, 0xa1, b'k', 0x02]);
    let decoded = codec.decode(&frame).expect("decode duplicate map");
    assert_eq!(
        decoded,
        Value::Object(vec![
            ("k".to_string(), Value::Number(1.0)),
            ("k".to_string(), Value::Number(2.0)),
        ])
    );
    // Re-encoding that value rejects the duplicate keys.
    assert_eq!(
        codec.encode(&decoded),
        Err(Error::DuplicateKey("k".to_string()))
    );
    // An unrelated valid value still encodes after the duplicate shape.
    let valid = Value::Object(vec![("x".to_string(), Value::Number(3.0))]);
    assert_eq!(roundtrip(&mut codec, &valid), valid);
}

#[test]
fn integer_limits_become_bigint_on_tape_boundary() {
    let mut codec = Codec::new();
    // Safe integers are plain numbers.
    for n in [
        0.0,
        1.0,
        -1.0,
        9_007_199_254_740_991.0,
        -9_007_199_254_740_991.0,
        9_007_199_254_740_992.0,
        -9_007_199_254_740_992.0,
    ] {
        match roundtrip(&mut codec, &Value::Number(n)) {
            Value::Number(v) => assert_eq!(v, n),
            other => panic!("expected number, got {other:?}"),
        }
    }
    // BigInt values outside +-2^53 stay BigInt across the wire.
    for n in [
        9_007_199_254_740_993i128,
        -9_007_199_254_740_993,
        i128::MAX,
        i128::MIN,
    ] {
        let value = Value::BigInt(BigInt::from_i128(n));
        assert_eq!(roundtrip(&mut codec, &value), value);
    }
}

#[test]
fn bigint_conversions() {
    for v in [0i64, 1, -1, i64::MIN, i64::MAX] {
        let b = BigInt::from_i64(v);
        assert_eq!(b.to_i64(), Some(v));
        assert_eq!(b.to_decimal(), v.to_string());
    }
    for v in [0u64, 1, i64::MAX as u64, u64::MAX] {
        let b = BigInt::from_u64(v);
        assert_eq!(b.to_u64(), Some(v));
        assert_eq!(b.to_decimal(), v.to_string());
    }
    for v in [0i128, 1, -1, i128::MIN, i128::MAX] {
        let b = BigInt::from_i128(v);
        assert_eq!(b.to_i128(), Some(v));
        assert_eq!(b.to_decimal(), v.to_string());
    }
    for v in [0u128, 1, i128::MAX as u128, u128::MAX] {
        let b = BigInt::from_u128(v);
        assert_eq!(b.to_u128(), Some(v));
        assert_eq!(b.to_decimal(), v.to_string());
    }
    assert_eq!(BigInt::from_u64(u64::MAX).to_i64(), None);
    assert_eq!(BigInt::from_i64(i64::MIN).to_u64(), None);
    assert_eq!(BigInt::from_i128(i128::MIN).to_u128(), None);
    assert_eq!(BigInt::from_u128(u128::MAX).to_i128(), None);
    assert_eq!(
        BigInt::from_decimal("123456789012345678901234567890").map(|b| b.to_decimal()),
        Some("123456789012345678901234567890".to_string())
    );
    assert_eq!(
        BigInt::from_decimal("-123456789012345678901234567890").map(|b| b.to_decimal()),
        Some("-123456789012345678901234567890".to_string())
    );
    assert_eq!(BigInt::from_decimal("not a number"), None);
}

#[test]
fn bigint_boundary_frames_decode_to_value_and_json() {
    // Frames written by jserial 0.2.8 and by the new JS host for each
    // boundary value. Both sets are kept so a future encoder change stays
    // covered. Decoding them exercises the signed 8-byte and unsigned 9-byte
    // BIGINT tape nodes produced from msgpack int64/uint64 values.
    let frames_from_0_2_8: &[(&str, &str)] = &[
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
    let frames_from_new_js: &[(&str, &str)] = &[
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
    let mut codec = Codec::new();
    for frames in [frames_from_0_2_8, frames_from_new_js] {
        for &(decimal, hex) in frames {
            let frame = decode_hex(hex);
            let value = codec
                .decode(&frame)
                .unwrap_or_else(|e| panic!("{decimal} decode: {e}"));
            match &value {
                Value::BigInt(big) => assert_eq!(big.to_decimal(), decimal, "value {decimal}"),
                other => panic!("expected BigInt for {decimal}, got {other:?}"),
            }
            assert_eq!(
                value,
                Value::BigInt(BigInt::from_decimal(decimal).unwrap()),
                "value {decimal}"
            );
            let json: serde_json::Value = codec
                .decode_to(&frame)
                .unwrap_or_else(|e| panic!("{decimal} JSON: {e}"));
            let expected_json: serde_json::Value = serde_json::from_str(decimal).unwrap();
            assert_eq!(json, expected_json, "JSON {decimal}");
            let encoded = codec.encode(&value).unwrap();
            assert_eq!(codec.decode(&encoded).unwrap(), value, "encode {decimal}");
            let encoded_json: serde_json::Value = codec.decode_to(&encoded).unwrap();
            assert_eq!(encoded_json, expected_json, "encode JSON {decimal}");
        }
    }
}

#[test]
fn many_shapes_roundtrip_and_cache_stays_bounded() {
    let mut codec = Codec::new();
    for round in 0..5 {
        // 300 distinct shapes exceeds the 256-shape cache in a single frame.
        let mut items = Vec::new();
        for i in 0..300 {
            let key = format!("k{round}_{i}");
            items.push(Value::Object(vec![(key, Value::Number(i as f64))]));
        }
        let value = Value::Array(items);
        assert_eq!(roundtrip(&mut codec, &value), value);
    }
}

#[derive(Debug, PartialEq)]
struct Record {
    id: u64,
    big: u64,
    neg: i64,
    neg_big: i64,
    name: String,
    list: Vec<u32>,
    flag: bool,
    optional: Option<String>,
}

const RECORD_FIELDS: &[&str] = &[
    "id", "big", "neg", "neg_big", "name", "list", "flag", "optional",
];

impl Serialize for Record {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut st = serializer.serialize_struct("Record", RECORD_FIELDS.len())?;
        st.serialize_field("id", &self.id)?;
        st.serialize_field("big", &self.big)?;
        st.serialize_field("neg", &self.neg)?;
        st.serialize_field("neg_big", &self.neg_big)?;
        st.serialize_field("name", &self.name)?;
        st.serialize_field("list", &self.list)?;
        st.serialize_field("flag", &self.flag)?;
        st.serialize_field("optional", &self.optional)?;
        st.end()
    }
}

impl<'de> Deserialize<'de> for Record {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct RecordVisitor;

        impl<'de> Visitor<'de> for RecordVisitor {
            type Value = Record;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a Record map")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Record, A::Error> {
                let mut id = None;
                let mut big = None;
                let mut neg = None;
                let mut neg_big = None;
                let mut name = None;
                let mut list = None;
                let mut flag = None;
                let mut optional = None;
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "id" => id = Some(map.next_value()?),
                        "big" => big = Some(map.next_value()?),
                        "neg" => neg = Some(map.next_value()?),
                        "neg_big" => neg_big = Some(map.next_value()?),
                        "name" => name = Some(map.next_value()?),
                        "list" => list = Some(map.next_value()?),
                        "flag" => flag = Some(map.next_value()?),
                        "optional" => optional = Some(map.next_value()?),
                        other => return Err(A::Error::unknown_field(other, RECORD_FIELDS)),
                    }
                }
                Ok(Record {
                    id: id.ok_or_else(|| A::Error::missing_field("id"))?,
                    big: big.ok_or_else(|| A::Error::missing_field("big"))?,
                    neg: neg.ok_or_else(|| A::Error::missing_field("neg"))?,
                    neg_big: neg_big.ok_or_else(|| A::Error::missing_field("neg_big"))?,
                    name: name.ok_or_else(|| A::Error::missing_field("name"))?,
                    list: list.ok_or_else(|| A::Error::missing_field("list"))?,
                    flag: flag.ok_or_else(|| A::Error::missing_field("flag"))?,
                    optional: optional.ok_or_else(|| A::Error::missing_field("optional"))?,
                })
            }
        }

        deserializer.deserialize_struct("Record", RECORD_FIELDS, RecordVisitor)
    }
}

#[test]
fn serde_typed_roundtrip() {
    let mut codec = Codec::new();
    let record = Record {
        id: 7,
        big: 18_446_744_073_709_551_615,
        neg: -9,
        neg_big: -9_007_199_254_740_993,
        name: "typed 한글".to_string(),
        list: vec![1, 2, 3],
        flag: true,
        optional: None,
    };
    let frame = codec.encode_from(&record).expect("encode_from");
    match codec.decode(&frame).expect("decode value") {
        Value::Object(entries) => {
            let big = entries
                .iter()
                .find(|(k, _)| k == "big")
                .map(|(_, v)| v.clone());
            assert!(
                matches!(big, Some(Value::BigInt(_))),
                "big should be BigInt, got {big:?}"
            );
            let neg_big = entries
                .iter()
                .find(|(k, _)| k == "neg_big")
                .map(|(_, v)| v.clone());
            assert!(
                matches!(neg_big, Some(Value::BigInt(_))),
                "neg_big should be BigInt"
            );
        }
        other => panic!("expected object, got {other:?}"),
    }
    let decoded: Record = codec.decode_to(&frame).expect("decode_to");
    assert_eq!(decoded, record);

    // A frame built from Value with a BigInt decodes into a struct field.
    let value = Value::Object(vec![
        ("id".to_string(), Value::Number(1.0)),
        ("big".to_string(), Value::BigInt(BigInt::from_u64(u64::MAX))),
        ("neg".to_string(), Value::Number(-2.0)),
        (
            "neg_big".to_string(),
            Value::BigInt(BigInt::from_i64(-9_007_199_254_740_993)),
        ),
        ("name".to_string(), Value::String("x".to_string())),
        ("list".to_string(), Value::Array(Vec::new())),
        ("flag".to_string(), Value::Bool(false)),
        ("optional".to_string(), Value::Null),
    ]);
    let frame = codec.encode(&value).expect("encode value");
    let decoded: Record = codec.decode_to(&frame).expect("decode_to value");
    assert_eq!(decoded.big, u64::MAX);
    assert_eq!(decoded.neg_big, -9_007_199_254_740_993);
    assert_eq!(decoded.optional, None);

    // JSON error from serde itself.
    let err = codec
        .encode_from(&std::collections::HashMap::from([((1, 2), 3)]))
        .unwrap_err();
    assert!(matches!(err, Error::Json(_)), "got {err:?}");
}

struct FailingSerialize;

impl Serialize for FailingSerialize {
    fn serialize<S: Serializer>(&self, _serializer: S) -> Result<S::Ok, S::Error> {
        Err(S::Error::custom("serialize exploded"))
    }
}

impl fmt::Debug for FailingSerialize {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("FailingSerialize")
    }
}

struct DuplicateSerdeNested;

impl Serialize for DuplicateSerdeNested {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut outer = serializer.serialize_map(Some(2))?;
        outer.serialize_entry("ok", &1)?;
        outer.serialize_entry("inner", &DuplicateMap)?;
        outer.end()
    }
}

struct DuplicateMap;

impl Serialize for DuplicateMap {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(2))?;
        map.serialize_entry("dup", &1)?;
        map.serialize_entry("dup", &2)?;
        map.end()
    }
}

fn uint_bound(v: usize) -> usize {
    if v < 256 {
        1
    } else if v < 65536 {
        2
    } else if v < 16_777_216 {
        3
    } else {
        4
    }
}

fn write_be(out: &mut Vec<u8>, v: usize, len: usize) {
    for i in 0..len {
        out.push(((v >> (8 * (len - 1 - i))) & 0xff) as u8);
    }
}

fn frame_from_mp(mp: &[u8]) -> Vec<u8> {
    let mut compressed = vec![0u8; lz4_flex::block::get_maximum_output_size(mp.len())];
    let n = lz4_flex::compress_into(mp, &mut compressed).expect("compress fixture");
    compressed.truncate(n);
    let n0 = uint_bound(mp.len());
    let n1 = uint_bound(n);
    let mut frame = vec![n0 as u8, n1 as u8];
    write_be(&mut frame, mp.len(), n0);
    write_be(&mut frame, n, n1);
    frame.extend_from_slice(&compressed);
    frame
}

#[test]
fn decode_errors_are_readable_and_named() {
    let mut codec = Codec::new();

    assert_eq!(codec.decode(&[]), Err(Error::Header));
    assert_eq!(codec.decode(&[0]), Err(Error::Header));

    let good = codec
        .encode(&Value::Object(vec![("a".to_string(), Value::Number(1.0))]))
        .unwrap();
    assert_eq!(codec.decode(&good[..good.len() - 1]), Err(Error::Lz4));

    // msgpack array of 2 with one element.
    assert_eq!(
        codec.decode(&frame_from_mp(&[0x92, 0x01])),
        Err(Error::UnexpectedEof)
    );
    // A fixext1 marker with a one-byte payload is a pack/unpack custom class.
    assert_eq!(
        codec.decode(&frame_from_mp(&[0xd4, 0x01, 0x05])),
        Err(Error::UnsupportedJsType(
            "custom class (extension 0x01)".to_string()
        ))
    );
    // Raw extension bytes are a custom class.
    assert_eq!(
        codec.decode(&frame_from_mp(&[0xc7, 0x02, 0x01, 0x05, 0x06])),
        Err(Error::UnsupportedJsType(
            "custom class (extension 0x01)".to_string()
        ))
    );
    // Custom classes are rejected by type without reading a child value:
    // pack/unpack payloads of any length, write/read markers and nested values.
    let custom = Error::UnsupportedJsType("custom class (extension 0x01)".to_string());
    let custom_cases: &[&[u8]] = &[
        &[0xd4, 0x01, 0x05],
        &[0xd5, 0x01, 0x05, 0x06],
        &[0xc7, 0x03, 0x01, 0x05, 0x06, 0x07],
        &[
            0xd8, 0x01, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
        ],
        &[0xd4, 0x01, 0x00, 0xd4, 0x72, 0x40, 0x91, 0xa1, 0x61, 0x07],
        &[0x91, 0xd4, 0x01, 0x05],
        &[0xd4, 0x72, 0x40, 0x91, 0xa1, 0x6b, 0xd4, 0x01, 0x05],
    ];
    for mp in custom_cases {
        let frame = frame_from_mp(mp);
        assert_eq!(codec.decode(&frame), Err(custom.clone()));
        assert_eq!(
            codec.decode_to::<serde_json::Value>(&frame),
            Err(custom.clone())
        );
        assert!(codec.decode(&good).is_ok());
    }
    // Undefined record slot tokens decode as fixints 64..127.
    assert_eq!(
        codec.decode(&frame_from_mp(&[0x40])),
        Ok(Value::Number(64.0))
    );
    // Map with an array key.
    assert_eq!(
        codec.decode(&frame_from_mp(&[0x81, 0x91, 0x01, 0x02])),
        Err(Error::Key)
    );
    // Two roots in one frame.
    assert_eq!(
        codec.decode(&frame_from_mp(&[0x01, 0x02])),
        Err(Error::TrailingData)
    );

    // JS-only types name the type.
    let cases = [
        (
            vec![0xd4, 0x78, 0x00, 0x90],
            Error::UnsupportedJsType("RegExp".to_string()),
        ),
        (
            vec![0xd4, 0x65, 0x00, 0x90],
            Error::UnsupportedJsType("Error".to_string()),
        ),
        (
            vec![0xc7, 0x05, 0x74, 0x07, 0x00, 0x00, 0xc0, 0x3f],
            Error::UnsupportedJsType("Float32Array".to_string()),
        ),
        (
            vec![0xc7, 0x02, 0x74, 0x10, 0x00],
            Error::UnsupportedJsType("ArrayBuffer".to_string()),
        ),
        (
            vec![0xc7, 0x02, 0x74, 0x11, 0x00],
            Error::UnsupportedJsType("DataView".to_string()),
        ),
        (
            vec![0xd4, 0x07, 0x00, 0x90],
            Error::UnsupportedJsType("custom class (extension 0x07)".to_string()),
        ),
    ];
    for (mp, expected) in cases {
        let frame = frame_from_mp(&mp);
        let err = codec.decode(&frame).unwrap_err();
        assert_eq!(err, expected);
        let message = err.to_string();
        match &expected {
            Error::UnsupportedJsType(name) => assert!(message.contains(name), "{message}"),
            _ => unreachable!(),
        }
        let json_err = codec.decode_to::<serde_json::Value>(&frame).unwrap_err();
        assert_eq!(json_err, expected);
        // The codec stays usable after an unsupported-type error.
        assert!(codec.decode(&good).is_ok());
    }

    let bad_typed = frame_from_mp(&[0xc7, 0x02, 0x74, 0x63, 0x00]);
    assert_eq!(
        codec.decode(&bad_typed),
        Err(Error::UnsupportedJsType(
            "typed array (code 99)".to_string()
        ))
    );

    // Uint8Array (code 1) is bytes, and msgpack bin is bytes too.
    assert_eq!(
        codec.decode(&frame_from_mp(&[0xc7, 0x04, 0x74, 0x01, 0x01, 0x02, 0x03])),
        Ok(Value::Bytes(vec![1, 2, 3]))
    );
    assert_eq!(
        codec.decode(&frame_from_mp(&[0xc4, 0x02, 0x04, 0x05])),
        Ok(Value::Bytes(vec![4, 5]))
    );

    // decode_to reports the JS type from the JSON-text path.
    let err = codec
        .decode_to::<serde_json::Value>(&frame_from_mp(&[
            0xc7, 0x05, 0x74, 0x07, 0x00, 0x00, 0xc0, 0x3f,
        ]))
        .unwrap_err();
    assert_eq!(err, Error::UnsupportedJsType("Float32Array".to_string()));

    // encode_from serde error.
    let err = codec.encode_from(&FailingSerialize).unwrap_err();
    match err {
        Error::Json(msg) => assert!(msg.contains("serialize exploded"), "{msg}"),
        other => panic!("expected Json error, got {other:?}"),
    }

    // decode_to type mismatch is a JSON error.
    let err = codec.decode_to::<String>(&good).unwrap_err();
    assert!(matches!(err, Error::Json(_)), "got {err:?}");
}

#[test]
fn every_error_variant_is_readable() {
    let errors = vec![
        Error::Json("bad json".to_string()),
        Error::Header,
        Error::Lz4,
        Error::UnexpectedEof,
        Error::Extension,
        Error::Record,
        Error::Key,
        Error::TrailingData,
        Error::Utf8,
        Error::Tape,
        Error::NeedSharedStructures,
        Error::Dictionary,
        Error::UnsupportedJsType("RegExp".to_string()),
        Error::NestedTooDeep,
        Error::DuplicateKey("x".to_string()),
        Error::InvalidDate,
        Error::OutOfMemory,
    ];
    for err in errors {
        let message = err.to_string();
        assert!(!message.is_empty());
        assert!(
            !message.chars().next().unwrap().is_ascii_digit(),
            "message should not be a status number: {message}"
        );
        let dyn_err: &dyn std::error::Error = &err;
        assert_eq!(dyn_err.to_string(), message);
    }
}

#[test]
fn nesting_limit_is_safe_on_default_thread_stack() {
    let mut deep_mp = vec![0x91u8; 1025];
    deep_mp.push(0xc0);
    let deep_frame = frame_from_mp(&deep_mp);

    // An outer array whose first child is a complete value at the limit and
    // whose second child exceeds it exercises dropping partially assembled
    // frames.
    let mut partial_mp = vec![0x92u8];
    partial_mp.extend_from_slice(&[0x91u8; 1023]);
    partial_mp.push(0xc0);
    partial_mp.extend_from_slice(&[0x91u8; 1024]);
    partial_mp.push(0xc0);
    let partial_frame = frame_from_mp(&partial_mp);

    // Nested msgpack maps become record objects on the tape; decoding the
    // 1,025th object must fail before building deeper values.
    let mut object_mp = Vec::new();
    for _ in 0..1025 {
        object_mp.extend_from_slice(&[0x81, 0xa1, b'k']);
    }
    object_mp.push(0xc0);
    let deep_object_frame = frame_from_mp(&object_mp);

    let worker = std::thread::Builder::new()
        .name("nesting-limit".to_string())
        .stack_size(2 * 1024 * 1024)
        .spawn(move || {
            fn nested_arrays(depth: usize) -> Value {
                let mut value = Value::Null;
                for _ in 0..depth {
                    value = Value::Array(vec![value]);
                }
                value
            }
            fn nested_mixed(depth: usize) -> Value {
                let mut value = Value::Null;
                for i in 0..depth {
                    value = match i % 3 {
                        0 => Value::Array(vec![value]),
                        1 => Value::Set(vec![value]),
                        _ => Value::Object(vec![("k".to_string(), value)]),
                    };
                }
                value
            }

            let at_limit = nested_arrays(1024);
            let too_deep = nested_arrays(1025);
            let mixed_limit = nested_mixed(1024);
            let mixed_too_deep = nested_mixed(1025);
            let mut codec = Codec::new();
            let frame = codec.encode(&at_limit).expect("encode at limit");
            assert_eq!(codec.encode(&too_deep), Err(Error::NestedTooDeep));
            let decoded = codec.decode(&frame).expect("decode at limit");
            assert_eq!(decoded, at_limit);
            let cloned = decoded.clone();
            assert_eq!(cloned, decoded);
            let debug_text = format!("{cloned:?}");
            assert!(debug_text.starts_with("Array"), "{debug_text}");

            let mixed_frame = codec.encode(&mixed_limit).expect("encode mixed limit");
            assert_eq!(codec.decode(&mixed_frame).unwrap(), mixed_limit);
            assert_eq!(codec.encode(&mixed_too_deep), Err(Error::NestedTooDeep));
            assert_eq!(codec.decode(&deep_frame), Err(Error::NestedTooDeep));
            assert_eq!(codec.decode(&partial_frame), Err(Error::NestedTooDeep));
            assert_eq!(codec.decode(&deep_object_frame), Err(Error::NestedTooDeep));
            assert_eq!(
                roundtrip(&mut codec, &Value::String("ok".to_string())),
                Value::String("ok".to_string())
            );

            drop(decoded);
            drop(cloned);
            drop(at_limit);
            drop(too_deep);
            drop(mixed_limit);
            drop(mixed_too_deep);
        })
        .expect("spawn worker");
    worker.join().expect("nesting worker aborted");
}

#[test]
fn corrupt_frames_do_not_poison_codec() {
    let mut codec = Codec::new();
    let good_value = sample_value();
    let good_frame = codec.encode(&good_value).unwrap();

    // Truncations of a valid frame.
    for len in 0..good_frame.len() {
        assert!(codec.decode(&good_frame[..len]).is_err());
        assert_eq!(codec.decode(&good_frame).unwrap(), good_value);
    }

    // Single-byte corruptions.
    for i in 0..good_frame.len() {
        let mut bad = good_frame.clone();
        bad[i] ^= 0x5a;
        let _ = codec.decode(&bad);
        assert_eq!(codec.decode(&good_frame).unwrap(), good_value);
    }

    // Deterministic pseudo-random garbage and malformed msgpack frames.
    let mut state = 0x1234_5678_9abc_def0u64;
    for _ in 0..200 {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        let len = (state as usize) % 64;
        let mut bytes = vec![0u8; len];
        for b in &mut bytes {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            *b = state as u8;
        }
        let _ = codec.decode(&bytes);
        assert_eq!(codec.decode(&good_frame).unwrap(), good_value);

        let mp: Vec<u8> = (0..len).map(|i| ((i * 37 + 11) & 0xff) as u8).collect();
        if !mp.is_empty() {
            let _ = codec.decode(&frame_from_mp(&mp));
            assert_eq!(codec.decode(&good_frame).unwrap(), good_value);
        }
    }

    // A failed typed decode and then a good typed decode.
    let _ = codec.decode_to::<String>(&good_frame);
    let record = Record {
        id: 1,
        big: 2,
        neg: -1,
        neg_big: -9_007_199_254_740_993,
        name: "ok".to_string(),
        list: vec![1],
        flag: false,
        optional: Some("yes".to_string()),
    };
    let _ = codec.decode_to::<Record>(&good_frame).unwrap_err();
    let frame = codec.encode_from(&record).unwrap();
    assert_eq!(codec.decode_to::<Record>(&frame).unwrap(), record);
}
