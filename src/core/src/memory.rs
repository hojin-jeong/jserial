//! How the core gets WASM memory: like `talc::wasm::WasmGrowAndExtend`, with
//! two additions, see `HOLD` and `SPARE_PART`.

use core::alloc::Layout;
use core::arch::wasm32::{memory_grow, memory_size};
use core::ptr::NonNull;
use core::sync::atomic::{AtomicBool, Ordering::Relaxed};

use talc::base::{binning::Binning, Talc};
use talc::cell::TalcSyncCell;
use talc::source::Source;
use talc::wasm::WasmBinning;

const PAGE: usize = 64 * 1024;
/// From this size on, the memory grows by more than what is asked for. Each
/// growth of a large memory can cost a full garbage collection in the JS host.
const SPARE_FROM: usize = 256;
const SPARE_PART: usize = 8;

/// While set, allocations that need more memory fail instead of growing it,
/// because growing detaches every view the JS host has handed out.
pub static HOLD: AtomicBool = AtomicBool::new(false);

#[derive(Debug)]
pub struct Memory {
    end: Option<NonNull<u8>>,
}

// Safety: does not allocate and does not use the parent allocator.
unsafe impl Source for Memory {
    fn acquire<B: Binning>(talc: &mut Talc<Self, B>, layout: Layout) -> Result<(), ()> {
        if HOLD.load(Relaxed) {
            return Err(());
        }
        // Room for the allocator's own data and the alignment.
        let mut pages = (layout.size() + layout.align() + 64).div_ceil(PAGE);
        let total = memory_size::<0>() + pages;
        let spare = if total < SPARE_FROM {
            0
        } else {
            total / SPARE_PART
        };
        let mut start = memory_grow::<0>(pages + spare);
        if start == usize::MAX {
            start = memory_grow::<0>(pages);
            if start == usize::MAX {
                return Err(());
            }
        } else {
            pages += spare;
        }
        let base = (start * PAGE) as *mut u8;
        // The last byte of a 4 GiB memory stays unused so the end does not wrap.
        let bytes = (pages * PAGE).min(usize::MAX - start * PAGE);
        // Safety: the new pages belong to the allocator alone.
        unsafe {
            talc.source.end = match talc.source.end {
                Some(end) if end.as_ptr() == base => {
                    Some(talc.extend(end, base.wrapping_add(bytes)))
                }
                _ => talc.claim(base, bytes),
            };
        }
        Ok(())
    }
}

pub const fn allocator() -> TalcSyncCell<Memory, WasmBinning> {
    TalcSyncCell::new_wasm(Memory { end: None })
}
