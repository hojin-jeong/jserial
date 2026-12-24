use jserial::decode::DecodeMode;
use jserial::encode::EncodeMode;
use jserial::shape::MAX_SHAPES;
use jserial::tape::{word, Codec, F64, OBJ};

#[test]
fn frame_commit_appends_reserved_written_bytes() {
    let mut c = Codec::default();
    c.frame_recv.reserve(4);
    unsafe {
        c.frame_recv.as_mut_ptr().write_bytes(0xaa, 4);
        c.frame_commit(4).unwrap();
    }
    assert_eq!(c.frame_recv, [0xaa; 4]);
    let mut empty = Codec::default();
    assert!(unsafe { empty.frame_commit(1) }.is_err());
}

#[test]
fn seq_pack_failure_rolls_back_record_slots() {
    let mut c = Codec::default();
    let id = c.shapes.intern_keys(&["a".to_string()]).unwrap();
    c.w = vec![word(OBJ, id as usize), F64];
    c.f.clear();
    let before = c.seq_enc.slots.iter().filter(|s| s.is_some()).count();
    assert!(c.seq_pack(EncodeMode::Sequential).is_err());
    let after = c.seq_enc.slots.iter().filter(|s| s.is_some()).count();
    assert_eq!(after, before);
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
