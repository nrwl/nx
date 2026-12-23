//! The log starts with `!calls: <8 digits>`, which the worker rewrites once a call's `!begin` is
//! in the log. The host credits a line to the calls open when it was written, so a process skips
//! a line it already logged only while the call count it was logged under stands.
use libc::{c_int, c_void};
use std::sync::atomic::{AtomicPtr, AtomicU64, Ordering::Relaxed};

const LABEL: &[u8; 8] = b"!calls: ";
const SLOTS: usize = 1 << 15;
const PROBES: usize = 8;

/// Null when the log has no call count, and then every line is written.
static CALLS: AtomicPtr<AtomicU64> = AtomicPtr::new(std::ptr::null_mut());
static SEEN: [AtomicU64; SLOTS] = [const { AtomicU64::new(0) }; SLOTS];

/// Maps the call count of the log open for reading at `fd`.
pub unsafe fn map(fd: c_int) {
    let mut head = [0u8; 16];
    let n = libc::pread(fd, head.as_mut_ptr().cast(), head.len(), 0);
    if n != head.len() as isize || !head.starts_with(LABEL) {
        return;
    }
    let page = libc::mmap(
        std::ptr::null_mut(),
        head.len(),
        libc::PROT_READ,
        libc::MAP_SHARED,
        fd,
        0,
    );
    if page != libc::MAP_FAILED {
        CALLS.store(page.cast::<AtomicU64>().add(1), Relaxed);
    }
}

/// Appends a complete line unless this process already logged it during the current call. One
/// write(2) per line: O_APPEND keeps concurrent writers from interleaving. The line is
/// remembered only once written, so racing threads can repeat it but not lose it.
pub unsafe fn write_once(fd: c_int, line: &[u8]) {
    let write = || libc::write(fd, line.as_ptr() as *const c_void, line.len());
    let Some(calls) = CALLS.load(Relaxed).as_ref() else {
        write();
        return;
    };
    let mut key = 0xcbf2_9ce4_8422_2325 ^ calls.load(Relaxed);
    for &b in line {
        key = (key ^ b as u64).wrapping_mul(0x100_0000_01b3);
    }
    let key = (key ^ (key >> 32)).max(1);
    let home = key as usize % SLOTS;
    let mut slot = &SEEN[home];
    for i in 0..PROBES {
        let at = &SEEN[(home + i) % SLOTS];
        match at.load(Relaxed) {
            seen if seen == key => return,
            0 => {
                slot = at;
                break;
            }
            _ => {}
        }
    }
    if write() == line.len() as isize {
        slot.store(key, Relaxed);
    }
}
