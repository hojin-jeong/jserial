use jserial::{Codec, Error, Value};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

static ARMED: AtomicBool = AtomicBool::new(false);
static REMAINING: AtomicUsize = AtomicUsize::new(0);
static TRIGGERED: AtomicBool = AtomicBool::new(false);

fn should_fail() -> bool {
    if !ARMED.load(Ordering::Acquire) {
        return false;
    }
    let rem = REMAINING.load(Ordering::Relaxed);
    if rem == 0 {
        TRIGGERED.store(true, Ordering::Relaxed);
        true
    } else {
        REMAINING.store(rem - 1, Ordering::Relaxed);
        false
    }
}

struct FailingAlloc;

unsafe impl GlobalAlloc for FailingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if should_fail() {
            return std::ptr::null_mut();
        }
        System.alloc(layout)
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        if should_fail() {
            return std::ptr::null_mut();
        }
        System.alloc_zeroed(layout)
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        if should_fail() {
            return std::ptr::null_mut();
        }
        System.realloc(ptr, layout, new_size)
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout)
    }
}

#[global_allocator]
static ALLOC: FailingAlloc = FailingAlloc;

fn literal_block(mp: &[u8]) -> Vec<u8> {
    let n = mp.len();
    let mut out = Vec::with_capacity(n + 8);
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

fn frame(mp: &[u8]) -> Vec<u8> {
    let comp = literal_block(mp);
    let mut out = Vec::with_capacity(10 + comp.len());
    out.extend_from_slice(&[4, 4]);
    out.extend_from_slice(&(mp.len() as u32).to_be_bytes());
    out.extend_from_slice(&(comp.len() as u32).to_be_bytes());
    out.extend_from_slice(&comp);
    out
}

fn sweep(name: &str, frame: &[u8], clean_frame: &[u8]) {
    let clean_value = Value::String("ok".to_string());
    let mut saw_failure = false;
    for fail_at in 1..=10_000usize {
        let mut codec = Codec::new();
        REMAINING.store(fail_at, Ordering::Relaxed);
        TRIGGERED.store(false, Ordering::Relaxed);
        ARMED.store(true, Ordering::Release);
        let res = codec.decode(frame);
        ARMED.store(false, Ordering::Release);
        let triggered = TRIGGERED.load(Ordering::Relaxed);
        if !triggered {
            assert_eq!(
                res,
                Err(Error::TrailingData),
                "{name}: fail_at={fail_at} unexpectedly returned {res:?} with no injected failure"
            );
            break;
        }
        saw_failure = true;
        assert_eq!(
            res,
            Err(Error::OutOfMemory),
            "{name}: fail_at={fail_at} returned {res:?} instead of OutOfMemory"
        );
        let clean = codec.decode(clean_frame).unwrap_or_else(|e| {
            panic!("{name}: clean decode after fail_at={fail_at} failed: {e:?}")
        });
        assert_eq!(
            clean, clean_value,
            "{name}: clean decode after fail_at={fail_at} returned {clean:?}"
        );
    }
    assert!(saw_failure, "{name}: allocator was never hit during decode");
}

#[test]
fn decode_reports_allocation_failures_without_trapping() {
    let mut encoder = Codec::new();
    let clean_frame = encoder
        .encode(&Value::String("ok".to_string()))
        .expect("clean encode failed");

    let mut key_frame = Vec::new();
    key_frame.push(0x81);
    key_frame.push(0xdb);
    key_frame.extend_from_slice(&65536u32.to_be_bytes());
    key_frame.extend(std::iter::repeat_n(b'a', 65536));
    key_frame.push(0x01);
    key_frame.push(0x00);
    sweep("large-interned-key", &frame(&key_frame), &clean_frame);

    let float_key_frame = [
        0x81, 0xcb, 0x3f, 0xf8, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00,
    ];
    sweep("float-map-key", &frame(&float_key_frame), &clean_frame);
}
