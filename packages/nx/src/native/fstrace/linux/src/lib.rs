//! Injected into traced processes through LD_PRELOAD. Wraps libc's open family, `opendir`,
//! `scandir`, `syscall`, the `stat`, `access`, `readlink` and `realpath` families and
//! `rename`, and appends one line per read-open (including one that failed), directory
//! open, path check or rename target to $FSTRACE_OUT. Children inherit the env vars, so the whole
//! process tree reports into the same file. `fstrace-linux` (src/launcher.rs) runs the tree
//! under a seccomp filter that catches what bypasses libc. macOS uses `../macos.c`.
#![cfg(target_os = "linux")]
// Seccomp tracing and the path checks it pairs with exist only on x86_64 and aarch64.
#![cfg_attr(
    not(any(target_arch = "x86_64", target_arch = "aarch64")),
    allow(dead_code, unused_imports)
)]

mod magic;

use libc::{c_char, c_int, c_void};
use std::sync::atomic::{AtomicI32, AtomicIsize, Ordering};

const BUF: usize = 4096 * 2 + 2;
const UNINIT: i32 = -1;
const DISABLED: i32 = -2;
static LOG_FD: AtomicI32 = AtomicI32::new(UNINIT);
/// `time_t` is as wide as `isize` on every target the shim builds for.
static LOG_CHECKED_AT: AtomicIsize = AtomicIsize::new(0);

/// Nx removes the log when the worker exits. A process that outlives it, such as a build
/// tool's daemon, stops logging within a second instead of appending to the removed file for
/// the rest of its life.
unsafe fn log_removed(fd: c_int) -> bool {
    let mut now: libc::timespec = std::mem::zeroed();
    libc::clock_gettime(libc::CLOCK_MONOTONIC_COARSE, &mut now);
    let second = now.tv_sec as isize;
    if LOG_CHECKED_AT.swap(second, Ordering::Relaxed) == second || still_linked(fd) {
        return false;
    }
    // Left open: another thread may be writing to it, and a reused fd would take its lines.
    LOG_FD.store(DISABLED, Ordering::Relaxed);
    true
}

/// Marked, so the seccomp filter does not report the check.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
unsafe fn still_linked(fd: c_int) -> bool {
    let mut st: libc::stat = std::mem::zeroed();
    let ok = real::syscall(
        libc::SYS_newfstatat,
        [
            fd as libc::c_long,
            c"".as_ptr() as libc::c_long,
            &mut st as *mut libc::stat as libc::c_long,
            libc::AT_EMPTY_PATH as libc::c_long,
            0,
            magic::MAGIC as libc::c_long,
        ],
    ) == 0;
    !ok || st.st_nlink > 0
}

/// Elsewhere there is no filter, and the shim does not wrap `fstat`.
#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
unsafe fn still_linked(fd: c_int) -> bool {
    let mut st: libc::stat = std::mem::zeroed();
    libc::fstat(fd, &mut st) != 0 || st.st_nlink > 0
}

unsafe fn log_fd() -> c_int {
    let fd = LOG_FD.load(Ordering::Relaxed);
    if fd != UNINIT {
        return fd;
    }
    let out = libc::getenv(c"FSTRACE_OUT".as_ptr());
    let mut new = DISABLED;
    if !out.is_null() {
        let raw = real::open(out, libc::O_WRONLY | libc::O_APPEND | libc::O_CLOEXEC, 0);
        if raw >= 0 {
            // Park it high so programs that juggle low fds are unlikely to stomp on it.
            let high = libc::fcntl(raw, libc::F_DUPFD_CLOEXEC, 1000);
            if high >= 0 {
                libc::close(raw);
                new = high;
            } else {
                new = raw;
            }
        }
    }
    match LOG_FD.compare_exchange(UNINIT, new, Ordering::Relaxed, Ordering::Relaxed) {
        Ok(_) => new,
        Err(winner) => {
            if new >= 0 {
                libc::close(new);
            }
            winner
        }
    }
}

unsafe fn dir_of_fd(fd: c_int, buf: &mut [u8]) -> usize {
    let mut link = [0u8; 40];
    libc::snprintf(
        link.as_mut_ptr().cast(),
        link.len(),
        c"/proc/self/fd/%d".as_ptr(),
        fd,
    );
    let n = raw_readlink(link.as_ptr().cast(), buf.as_mut_ptr().cast(), 4096);
    if n > 0 {
        n as usize
    } else {
        0
    }
}

/// The shim's own lookups, which the `readlink` it exports would log.
unsafe fn raw_readlink(path: *const c_char, buf: *mut c_char, size: usize) -> isize {
    real::syscall(
        libc::SYS_readlinkat,
        [
            libc::AT_FDCWD as libc::c_long,
            path as libc::c_long,
            buf as libc::c_long,
            size as libc::c_long,
            0,
            0,
        ],
    ) as isize
}

const LISTED: &[u8] = b"!list ";
const WRITTEN: &[u8] = b"!write ";
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
const PROBED: &[u8] = b"!probe ";
const FAILED: &[u8] = b"!failed ";

const UNRECORDABLE: &[u8] = b"!untraced a path the log cannot hold\n";

/// One write(2) per event: O_APPEND keeps concurrent writers from interleaving. A path that
/// cannot be written exactly on one line is reported untraced, so it is never fingerprinted
/// under the wrong name.
unsafe fn record(prefix: &[u8], dirfd: c_int, path: *const c_char) {
    let saved_errno = *errno_location();
    let fd = log_fd();
    if fd < 0 || path.is_null() {
        *errno_location() = saved_errno;
        return;
    }
    if log_removed(fd) {
        *errno_location() = saved_errno;
        return;
    }
    // The longest prefix, a 4096-byte base, `/`, a 4096-byte path and `\n`.
    let mut buf = [0u8; BUF + FAILED.len()];
    let line = assemble(&mut buf, prefix, dirfd, path).unwrap_or(UNRECORDABLE);
    libc::write(fd, line.as_ptr() as *const c_void, line.len());
    *errno_location() = saved_errno;
}

unsafe fn assemble<'a>(
    buf: &'a mut [u8],
    prefix: &[u8],
    dirfd: c_int,
    path: *const c_char,
) -> Option<&'a [u8]> {
    let plen = libc::strlen(path);
    if plen > 4096 {
        return None;
    }
    buf[..prefix.len()].copy_from_slice(prefix);
    let mut len = prefix.len();
    if *path.cast::<u8>() != b'/' {
        let base = &mut buf[len..];
        let blen = if dirfd == libc::AT_FDCWD {
            if libc::getcwd(base.as_mut_ptr().cast(), 4096).is_null() {
                0
            } else {
                libc::strlen(base.as_ptr().cast())
            }
        } else {
            dir_of_fd(dirfd, base)
        };
        if blen == 0 {
            return None;
        }
        len += blen;
        buf[len] = b'/';
        len += 1;
    }
    std::ptr::copy_nonoverlapping(path.cast::<u8>(), buf.as_mut_ptr().add(len), plen);
    len += plen;
    if buf[prefix.len()..len]
        .iter()
        .any(|&b| b == b'\n' || b == b'\r')
    {
        return None;
    }
    buf[len] = b'\n';
    Some(&buf[..len + 1])
}

unsafe fn errno_location() -> *mut c_int {
    libc::__errno_location()
}

/// Logs a readable open as a read, or as a listing when it opened a directory, since that is
/// where listing one starts. A failed readable open is logged by `record_failed_read`. Files
/// the traced tree wrote are its own output, and one it wrote and then removed was a temporary
/// file, not an input that went missing.
unsafe fn record_open(fd: c_int, dirfd: c_int, path: *const c_char, flags: c_int) {
    if flags & libc::O_PATH != 0 {
        return;
    }
    if fd < 0 {
        if flags & libc::O_ACCMODE != libc::O_WRONLY {
            record_failed_read(dirfd, path, flags & libc::O_DIRECTORY != 0);
        }
        return;
    }
    if flags & libc::O_ACCMODE != libc::O_RDONLY {
        record(WRITTEN, dirfd, path);
    }
    if flags & libc::O_ACCMODE == libc::O_WRONLY {
        return;
    }
    let listed = flags & libc::O_DIRECTORY != 0 || is_dir(fd);
    record(if listed { LISTED } else { b"" }, dirfd, path);
}

/// A readable open that failed is a read, or a listing when it opened a directory, when its
/// error is one the cache can see change: the path is missing, is not a directory, loops, is
/// too long, exists, or is not readable by its permissions. Any other failure, such as running
/// out of descriptors, is logged as `!failed`.
unsafe fn record_failed_read(dirfd: c_int, path: *const c_char, listing: bool) {
    let prefix = match *errno_location() {
        libc::ENOENT
        | libc::ENOTDIR
        | libc::ELOOP
        | libc::ENAMETOOLONG
        | libc::EEXIST
        | libc::EACCES => {
            if listing {
                LISTED
            } else {
                b"" as &[u8]
            }
        }
        _ => FAILED,
    };
    record(prefix, dirfd, path);
}

unsafe fn is_dir(fd: c_int) -> bool {
    let mut st: libc::stat = std::mem::zeroed();
    libc::fstat(fd, &mut st) == 0 && st.st_mode & libc::S_IFMT == libc::S_IFDIR
}

unsafe fn fopen_reads(mode: *const c_char) -> bool {
    !mode.is_null() && (*mode.cast::<u8>() == b'r' || !libc::strchr(mode, b'+' as c_int).is_null())
}

unsafe fn fopen_writes(mode: *const c_char) -> bool {
    !mode.is_null() && (*mode.cast::<u8>() != b'r' || !libc::strchr(mode, b'+' as c_int).is_null())
}

unsafe fn record_exe() {
    let mut buf = [0u8; 4097];
    let ok = raw_readlink(c"/proc/self/exe".as_ptr(), buf.as_mut_ptr().cast(), 4096) > 0;
    if ok {
        record(b"", libc::AT_FDCWD, buf.as_ptr().cast());
    }
}

extern "C" fn init() {
    unsafe { record_exe() }
}

#[used]
#[link_section = ".init_array"]
static INIT: extern "C" fn() = init;

/// Opens go straight to the kernel with a marker in an unused argument slot. The launcher's
/// seccomp filter lets marked opens through without a notification, so anything this shim
/// already reported costs no supervisor round trip.
mod real {
    use crate::magic::MAGIC;
    use libc::{c_char, c_int, c_long, c_uint, FILE};
    use std::sync::atomic::{AtomicUsize, Ordering};

    pub unsafe fn open(path: *const c_char, flags: c_int, mode: c_uint) -> c_int {
        openat(libc::AT_FDCWD, path, flags, mode)
    }
    pub unsafe fn openat(dirfd: c_int, path: *const c_char, flags: c_int, mode: c_uint) -> c_int {
        // Truncated on 32-bit targets, where the launcher installs no filter.
        syscall(
            libc::SYS_openat,
            [
                dirfd as c_long,
                path as c_long,
                flags as c_long,
                mode as c_long,
                0,
                MAGIC as c_long,
            ],
        ) as c_int
    }
    /// libc's, past the shim's own `syscall`.
    pub unsafe fn syscall(nr: c_long, a: [c_long; 6]) -> c_long {
        type SyscallFn = unsafe extern "C" fn(c_long, ...) -> c_long;
        static REAL: AtomicUsize = AtomicUsize::new(0);
        let mut p = REAL.load(Ordering::Relaxed);
        if p == 0 {
            p = libc::dlsym(libc::RTLD_NEXT, c"syscall".as_ptr()) as usize;
            REAL.store(p, Ordering::Relaxed);
        }
        std::mem::transmute::<usize, SyscallFn>(p)(nr, a[0], a[1], a[2], a[3], a[4], a[5])
    }
    /// The next definition of `name`, usually libc's, or 0 when there is none.
    pub unsafe fn next(cache: &AtomicUsize, name: &std::ffi::CStr) -> usize {
        let mut p = cache.load(Ordering::Relaxed);
        if p == 0 {
            p = libc::dlsym(libc::RTLD_NEXT, name.as_ptr()) as usize;
            cache.store(p, Ordering::Relaxed);
        }
        p
    }
    /// musl 1.2.4 dropped `fopen64`, and its `fopen` was always large-file capable.
    pub unsafe fn fopen(path: *const c_char, mode: *const c_char) -> *mut FILE {
        type FopenFn = unsafe extern "C" fn(*const c_char, *const c_char) -> *mut FILE;
        static REAL: AtomicUsize = AtomicUsize::new(0);
        #[cfg(target_env = "musl")]
        let p = next(&REAL, c"fopen");
        #[cfg(not(target_env = "musl"))]
        let p = next(&REAL, c"fopen64");
        std::mem::transmute::<usize, FopenFn>(p)(path, mode)
    }
}

/// libuv checks paths with `syscall(SYS_statx, ...)`, which no libc wrapper sees, and the
/// wrappers in `checks` below pass their calls through here. Path checks are logged and
/// passed on marked. Every other syscall passes through as is.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
unsafe fn traced_syscall(nr: libc::c_long, a: [libc::c_long; 6]) -> libc::c_long {
    let probe = if magic::PATH_PROBES.contains(&nr) {
        Some((libc::AT_FDCWD, a[0]))
    } else if magic::AT_PROBES.contains(&nr) {
        Some((a[0] as c_int, a[1]))
    } else {
        None
    };
    let Some((dirfd, path)) = probe else {
        return real::syscall(nr, a);
    };
    let path = path as *const c_char;
    // An empty path asks about the fd itself, as `fstat` does.
    if !path.is_null() && *path != 0 {
        record(PROBED, dirfd, path);
    }
    real::syscall(
        nr,
        [a[0], a[1], a[2], a[3], a[4], magic::MAGIC as libc::c_long],
    )
}

unsafe fn traced_open(path: *const c_char, flags: c_int, mode: libc::c_uint) -> c_int {
    let fd = real::open(path, flags, mode);
    record_open(fd, libc::AT_FDCWD, path, flags);
    fd
}

unsafe fn traced_openat(
    dirfd: c_int,
    path: *const c_char,
    flags: c_int,
    mode: libc::c_uint,
) -> c_int {
    let fd = real::openat(dirfd, path, flags, mode);
    record_open(fd, dirfd, path, flags);
    fd
}

unsafe fn traced_fopen(path: *const c_char, mode: *const c_char) -> *mut libc::FILE {
    let f = real::fopen(path, mode);
    if f.is_null() && fopen_reads(mode) {
        record_failed_read(libc::AT_FDCWD, path, false);
    }
    if !f.is_null() && fopen_writes(mode) {
        record(WRITTEN, libc::AT_FDCWD, path);
    }
    if !f.is_null() && fopen_reads(mode) {
        record(b"", libc::AT_FDCWD, path);
    }
    f
}

/// A rename's target is a file the tree wrote. Renames are not caught by the filter, so one
/// that bypasses libc goes unrecorded.
unsafe fn record_rename(result: c_int, dirfd: c_int, path: *const c_char) -> c_int {
    if result == 0 {
        record(WRITTEN, dirfd, path);
    }
    result
}

/// libc's own opendir opens the directory without going through `openat` above, which would
/// cost a supervisor round trip for every directory listed.
unsafe fn traced_opendir(path: *const c_char) -> *mut libc::DIR {
    let flags = libc::O_RDONLY | libc::O_NONBLOCK | libc::O_DIRECTORY | libc::O_CLOEXEC;
    let fd = real::open(path, flags, 0);
    if fd < 0 {
        record_failed_read(libc::AT_FDCWD, path, true);
        return std::ptr::null_mut();
    }
    record(LISTED, libc::AT_FDCWD, path);
    let dir = libc::fdopendir(fd);
    if dir.is_null() {
        let errno = *errno_location();
        libc::close(fd);
        *errno_location() = errno;
    }
    dir
}

type ScandirFilter = Option<unsafe extern "C" fn(*const libc::dirent) -> c_int>;
type ScandirCompare =
    Option<unsafe extern "C" fn(*mut *const libc::dirent, *mut *const libc::dirent) -> c_int>;

/// glibc's scandir, over `traced_opendir`. Each entry and the array are malloc'd, because
/// callers free them.
#[cfg(target_pointer_width = "64")]
unsafe fn traced_scandir(
    path: *const c_char,
    namelist: *mut *mut *mut libc::dirent,
    filter: ScandirFilter,
    compare: ScandirCompare,
) -> c_int {
    let dir = traced_opendir(path);
    if dir.is_null() {
        return -1;
    }
    let saved_errno = *errno_location();
    let mut entries: Vec<*mut libc::dirent> = Vec::new();
    let error = loop {
        *errno_location() = 0;
        let entry = libc::readdir(dir);
        if entry.is_null() {
            break *errno_location();
        }
        if filter.is_some_and(|keep| keep(entry) == 0) {
            continue;
        }
        let len = (*entry).d_reclen as usize;
        let copy = libc::malloc(len).cast::<libc::dirent>();
        if copy.is_null() {
            break libc::ENOMEM;
        }
        std::ptr::copy_nonoverlapping(entry.cast::<u8>(), copy.cast::<u8>(), len);
        entries.push(copy);
    };
    libc::closedir(dir);
    let size = std::mem::size_of::<*mut libc::dirent>();
    let list = if error == 0 {
        libc::malloc(entries.len().max(1) * size).cast::<*mut libc::dirent>()
    } else {
        std::ptr::null_mut()
    };
    if list.is_null() {
        for entry in entries {
            libc::free(entry.cast());
        }
        *errno_location() = if error == 0 { libc::ENOMEM } else { error };
        return -1;
    }
    if let Some(compare) = compare {
        libc::qsort(
            entries.as_mut_ptr().cast(),
            entries.len(),
            size,
            Some(std::mem::transmute::<
                unsafe extern "C" fn(*mut *const libc::dirent, *mut *const libc::dirent) -> c_int,
                unsafe extern "C" fn(*const c_void, *const c_void) -> c_int,
            >(compare)),
        );
    }
    std::ptr::copy_nonoverlapping(entries.as_ptr(), list, entries.len());
    *namelist = list;
    *errno_location() = saved_errno;
    entries.len() as c_int
}

/// Stable Rust cannot define C-variadic functions. On the Linux targets Nx ships (x86_64,
/// aarch64, armv7), variadic integer args travel exactly like fixed ones, so a fixed `mode`
/// matches what callers pass. Newer rustc denies redefining these with a fixed signature.
#[allow(unknown_lints, invalid_runtime_symbol_definitions)]
mod exports {
    use super::*;
    use libc::c_uint;

    #[no_mangle]
    pub unsafe extern "C" fn open(path: *const c_char, flags: c_int, mode: c_uint) -> c_int {
        traced_open(path, flags, mode)
    }
    #[no_mangle]
    pub unsafe extern "C" fn open64(path: *const c_char, flags: c_int, mode: c_uint) -> c_int {
        traced_open(path, flags, mode)
    }
    #[no_mangle]
    pub unsafe extern "C" fn __open_2(path: *const c_char, flags: c_int) -> c_int {
        traced_open(path, flags, 0)
    }
    #[no_mangle]
    pub unsafe extern "C" fn __open64_2(path: *const c_char, flags: c_int) -> c_int {
        traced_open(path, flags, 0)
    }
    #[no_mangle]
    pub unsafe extern "C" fn openat(
        d: c_int,
        path: *const c_char,
        flags: c_int,
        mode: c_uint,
    ) -> c_int {
        traced_openat(d, path, flags, mode)
    }
    #[no_mangle]
    pub unsafe extern "C" fn openat64(
        d: c_int,
        path: *const c_char,
        flags: c_int,
        mode: c_uint,
    ) -> c_int {
        traced_openat(d, path, flags, mode)
    }
    #[no_mangle]
    pub unsafe extern "C" fn __openat_2(d: c_int, path: *const c_char, flags: c_int) -> c_int {
        traced_openat(d, path, flags, 0)
    }
    #[no_mangle]
    pub unsafe extern "C" fn __openat64_2(d: c_int, path: *const c_char, flags: c_int) -> c_int {
        traced_openat(d, path, flags, 0)
    }
    #[no_mangle]
    pub unsafe extern "C" fn fopen(path: *const c_char, mode: *const c_char) -> *mut libc::FILE {
        traced_fopen(path, mode)
    }
    #[no_mangle]
    pub unsafe extern "C" fn fopen64(path: *const c_char, mode: *const c_char) -> *mut libc::FILE {
        traced_fopen(path, mode)
    }
    #[no_mangle]
    pub unsafe extern "C" fn opendir(path: *const c_char) -> *mut libc::DIR {
        traced_opendir(path)
    }
    #[cfg(target_pointer_width = "64")]
    #[no_mangle]
    pub unsafe extern "C" fn scandir(
        path: *const c_char,
        namelist: *mut *mut *mut libc::dirent,
        filter: ScandirFilter,
        compare: ScandirCompare,
    ) -> c_int {
        traced_scandir(path, namelist, filter, compare)
    }
    #[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
    #[no_mangle]
    pub unsafe extern "C" fn syscall(
        nr: libc::c_long,
        a0: libc::c_long,
        a1: libc::c_long,
        a2: libc::c_long,
        a3: libc::c_long,
        a4: libc::c_long,
        a5: libc::c_long,
    ) -> libc::c_long {
        traced_syscall(nr, [a0, a1, a2, a3, a4, a5])
    }
    #[cfg(target_pointer_width = "64")]
    #[no_mangle]
    pub unsafe extern "C" fn scandir64(
        path: *const c_char,
        namelist: *mut *mut *mut libc::dirent,
        filter: ScandirFilter,
        compare: ScandirCompare,
    ) -> c_int {
        traced_scandir(path, namelist, filter, compare)
    }
}

/// glibc and musl turn these into the syscalls the filter catches, which would cost every
/// program that is not Node a supervisor round trip per check. They go through
/// `traced_syscall`, so they are logged here and passed on marked.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
#[allow(unknown_lints, invalid_runtime_symbol_definitions)]
mod checks {
    use super::*;
    use libc::{c_long, c_uint, AT_FDCWD};

    unsafe fn at(nr: c_long, dirfd: c_int, path: *const c_char, a: [c_long; 3]) -> c_long {
        traced_syscall(nr, [dirfd as c_long, path as c_long, a[0], a[1], a[2], 0])
    }
    unsafe fn fstatat_(dirfd: c_int, path: *const c_char, buf: *mut c_void, flags: c_int) -> c_int {
        at(
            libc::SYS_newfstatat,
            dirfd,
            path,
            [buf as c_long, flags as c_long, 0],
        ) as c_int
    }
    unsafe fn fstat_(fd: c_int, buf: *mut c_void) -> c_int {
        fstatat_(fd, c"".as_ptr(), buf, libc::AT_EMPTY_PATH)
    }
    /// The filter does not catch `readlink`, so it is logged here and needs no mark.
    unsafe fn readlinkat_(dirfd: c_int, path: *const c_char, buf: *mut c_char, n: usize) -> isize {
        if !path.is_null() && *path != 0 {
            record(PROBED, dirfd, path);
        }
        let a = [
            dirfd as c_long,
            path as c_long,
            buf as c_long,
            n as c_long,
            0,
            0,
        ];
        real::syscall(libc::SYS_readlinkat, a) as isize
    }

    #[no_mangle]
    pub unsafe extern "C" fn stat(path: *const c_char, buf: *mut c_void) -> c_int {
        fstatat_(AT_FDCWD, path, buf, 0)
    }
    #[no_mangle]
    pub unsafe extern "C" fn stat64(path: *const c_char, buf: *mut c_void) -> c_int {
        fstatat_(AT_FDCWD, path, buf, 0)
    }
    #[no_mangle]
    pub unsafe extern "C" fn lstat(path: *const c_char, buf: *mut c_void) -> c_int {
        fstatat_(AT_FDCWD, path, buf, libc::AT_SYMLINK_NOFOLLOW)
    }
    #[no_mangle]
    pub unsafe extern "C" fn lstat64(path: *const c_char, buf: *mut c_void) -> c_int {
        fstatat_(AT_FDCWD, path, buf, libc::AT_SYMLINK_NOFOLLOW)
    }
    #[no_mangle]
    pub unsafe extern "C" fn fstatat(
        d: c_int,
        path: *const c_char,
        buf: *mut c_void,
        flags: c_int,
    ) -> c_int {
        fstatat_(d, path, buf, flags)
    }
    #[no_mangle]
    pub unsafe extern "C" fn fstatat64(
        d: c_int,
        path: *const c_char,
        buf: *mut c_void,
        flags: c_int,
    ) -> c_int {
        fstatat_(d, path, buf, flags)
    }
    #[no_mangle]
    pub unsafe extern "C" fn fstat(fd: c_int, buf: *mut c_void) -> c_int {
        fstat_(fd, buf)
    }
    #[no_mangle]
    pub unsafe extern "C" fn fstat64(fd: c_int, buf: *mut c_void) -> c_int {
        fstat_(fd, buf)
    }
    // What programs built against glibc before 2.33 call. 64-bit targets have one layout.
    #[no_mangle]
    pub unsafe extern "C" fn __xstat(_: c_int, path: *const c_char, buf: *mut c_void) -> c_int {
        fstatat_(AT_FDCWD, path, buf, 0)
    }
    #[no_mangle]
    pub unsafe extern "C" fn __xstat64(_: c_int, path: *const c_char, buf: *mut c_void) -> c_int {
        fstatat_(AT_FDCWD, path, buf, 0)
    }
    #[no_mangle]
    pub unsafe extern "C" fn __lxstat(_: c_int, path: *const c_char, buf: *mut c_void) -> c_int {
        fstatat_(AT_FDCWD, path, buf, libc::AT_SYMLINK_NOFOLLOW)
    }
    #[no_mangle]
    pub unsafe extern "C" fn __lxstat64(_: c_int, path: *const c_char, buf: *mut c_void) -> c_int {
        fstatat_(AT_FDCWD, path, buf, libc::AT_SYMLINK_NOFOLLOW)
    }
    #[no_mangle]
    pub unsafe extern "C" fn __fxstatat(
        _: c_int,
        d: c_int,
        path: *const c_char,
        buf: *mut c_void,
        flags: c_int,
    ) -> c_int {
        fstatat_(d, path, buf, flags)
    }
    #[no_mangle]
    pub unsafe extern "C" fn __fxstatat64(
        _: c_int,
        d: c_int,
        path: *const c_char,
        buf: *mut c_void,
        flags: c_int,
    ) -> c_int {
        fstatat_(d, path, buf, flags)
    }
    #[no_mangle]
    pub unsafe extern "C" fn __fxstat(_: c_int, fd: c_int, buf: *mut c_void) -> c_int {
        fstat_(fd, buf)
    }
    #[no_mangle]
    pub unsafe extern "C" fn __fxstat64(_: c_int, fd: c_int, buf: *mut c_void) -> c_int {
        fstat_(fd, buf)
    }
    #[no_mangle]
    pub unsafe extern "C" fn statx(
        d: c_int,
        path: *const c_char,
        flags: c_int,
        mask: c_uint,
        buf: *mut c_void,
    ) -> c_int {
        at(
            libc::SYS_statx,
            d,
            path,
            [flags as c_long, mask as c_long, buf as c_long],
        ) as c_int
    }
    #[no_mangle]
    pub unsafe extern "C" fn access(path: *const c_char, mode: c_int) -> c_int {
        at(libc::SYS_faccessat, AT_FDCWD, path, [mode as c_long, 0, 0]) as c_int
    }
    /// Flags need faccessat2, Linux 5.8. Before that libc emulates them, so it is asked.
    #[no_mangle]
    pub unsafe extern "C" fn faccessat(
        d: c_int,
        path: *const c_char,
        mode: c_int,
        flags: c_int,
    ) -> c_int {
        if flags == 0 {
            return at(libc::SYS_faccessat, d, path, [mode as c_long, 0, 0]) as c_int;
        }
        let r = at(
            libc::SYS_faccessat2,
            d,
            path,
            [mode as c_long, flags as c_long, 0],
        ) as c_int;
        if r == 0 || *errno_location() != libc::ENOSYS {
            return r;
        }
        type FaccessatFn = unsafe extern "C" fn(c_int, *const c_char, c_int, c_int) -> c_int;
        static REAL: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        match real::next(&REAL, c"faccessat") {
            0 => r,
            p => std::mem::transmute::<usize, FaccessatFn>(p)(d, path, mode, flags),
        }
    }
    #[no_mangle]
    pub unsafe extern "C" fn readlink(path: *const c_char, buf: *mut c_char, n: usize) -> isize {
        readlinkat_(AT_FDCWD, path, buf, n)
    }
    #[no_mangle]
    pub unsafe extern "C" fn readlinkat(
        d: c_int,
        path: *const c_char,
        buf: *mut c_char,
        n: usize,
    ) -> isize {
        readlinkat_(d, path, buf, n)
    }
}

/// Renames, past the shim to libc. musl before 1.2.4 has no `renameat2`.
mod renames {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    unsafe fn missing() -> c_int {
        *errno_location() = libc::ENOSYS;
        -1
    }

    #[no_mangle]
    pub unsafe extern "C" fn rename(from: *const c_char, to: *const c_char) -> c_int {
        type F = unsafe extern "C" fn(*const c_char, *const c_char) -> c_int;
        static REAL: AtomicUsize = AtomicUsize::new(0);
        let r = match real::next(&REAL, c"rename") {
            0 => missing(),
            p => std::mem::transmute::<usize, F>(p)(from, to),
        };
        record_rename(r, libc::AT_FDCWD, to)
    }
    #[no_mangle]
    pub unsafe extern "C" fn renameat(
        fd: c_int,
        from: *const c_char,
        to_fd: c_int,
        to: *const c_char,
    ) -> c_int {
        type F = unsafe extern "C" fn(c_int, *const c_char, c_int, *const c_char) -> c_int;
        static REAL: AtomicUsize = AtomicUsize::new(0);
        let r = match real::next(&REAL, c"renameat") {
            0 => missing(),
            p => std::mem::transmute::<usize, F>(p)(fd, from, to_fd, to),
        };
        record_rename(r, to_fd, to)
    }
    #[no_mangle]
    pub unsafe extern "C" fn renameat2(
        fd: c_int,
        from: *const c_char,
        to_fd: c_int,
        to: *const c_char,
        flags: libc::c_uint,
    ) -> c_int {
        type F =
            unsafe extern "C" fn(c_int, *const c_char, c_int, *const c_char, libc::c_uint) -> c_int;
        static REAL: AtomicUsize = AtomicUsize::new(0);
        let r = match real::next(&REAL, c"renameat2") {
            0 => missing(),
            p => std::mem::transmute::<usize, F>(p)(fd, from, to_fd, to, flags),
        };
        record_rename(r, to_fd, to)
    }
}

/// glibc's `realpath` reads each symlink past the shim's `readlink`. The shim repeats its walk
/// and logs every component as checked, including those of each link target it splices in, so
/// re-pointing any link along the way is a change.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
mod realpaths {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    const PATH_MAX: usize = 4096;
    /// glibc's `__eloop_threshold`.
    const MAXSYMLINKS: usize = 40;
    const UNFOLLOWED: &[u8] = b"!untraced a symlink chain realpath could not follow\n";

    /// Fills its buffer with a symlink's target and returns its length, or `None` for anything
    /// else.
    pub(crate) type Readlink<'a> = &'a mut dyn FnMut(&[u8], &mut [u8]) -> Option<usize>;

    /// Walks `path` component by component as `realpath` does, passing each NUL-terminated
    /// prefix to `probe`. Returns `false` when the walk cannot be followed to the end.
    pub(crate) fn walk(path: &[u8], readlink: Readlink, probe: &mut dyn FnMut(&[u8])) -> bool {
        if path.len() > PATH_MAX {
            return false;
        }
        let mut cur = [0u8; PATH_MAX + 1];
        cur[..path.len()].copy_from_slice(path);
        let mut len = path.len();
        let mut start = 1;
        let mut hops = 0;
        loop {
            let mut end = start.min(len);
            while end < len && !(cur[end] == b'/' && cur[end - 1] != b'/') {
                end += 1;
            }
            let kept = cur[end];
            cur[end] = 0;
            probe(&cur[..=end]);
            let mut target = [0u8; PATH_MAX];
            let link = readlink(&cur[..=end], &mut target);
            cur[end] = kept;
            match link {
                Some(n) => {
                    hops += 1;
                    if hops > MAXSYMLINKS || n == 0 || n >= PATH_MAX {
                        return false;
                    }
                    let dir = if target[0] == b'/' {
                        0
                    } else {
                        cur[..end]
                            .iter()
                            .rposition(|&b| b == b'/')
                            .map_or(0, |i| i + 1)
                    };
                    let spliced = dir + n + (len - end);
                    if spliced > PATH_MAX {
                        return false;
                    }
                    cur.copy_within(end..len, dir + n);
                    cur[dir..dir + n].copy_from_slice(&target[..n]);
                    len = spliced;
                    start = dir.max(1);
                }
                None if end >= len => return true,
                None => start = end + 1,
            }
        }
    }

    unsafe fn record_walk(path: *const c_char) {
        if path.is_null() || *path == 0 || log_fd() < 0 {
            return;
        }
        let saved_errno = *errno_location();
        let followed = walk(
            std::ffi::CStr::from_ptr(path).to_bytes(),
            &mut |p, buf| {
                let n = raw_readlink(p.as_ptr().cast(), buf.as_mut_ptr().cast(), buf.len());
                (n > 0).then_some(n as usize)
            },
            &mut |p| record(PROBED, libc::AT_FDCWD, p.as_ptr().cast()),
        );
        let fd = log_fd();
        if !followed && fd >= 0 && !log_removed(fd) {
            libc::write(fd, UNFOLLOWED.as_ptr() as *const c_void, UNFOLLOWED.len());
        }
        *errno_location() = saved_errno;
    }

    unsafe fn missing() -> *mut c_char {
        *errno_location() = libc::ENOSYS;
        std::ptr::null_mut()
    }

    #[no_mangle]
    pub unsafe extern "C" fn realpath(path: *const c_char, out: *mut c_char) -> *mut c_char {
        type F = unsafe extern "C" fn(*const c_char, *mut c_char) -> *mut c_char;
        static REAL: AtomicUsize = AtomicUsize::new(0);
        record_walk(path);
        match real::next(&REAL, c"realpath") {
            0 => missing(),
            p => std::mem::transmute::<usize, F>(p)(path, out),
        }
    }
    #[no_mangle]
    pub unsafe extern "C" fn __realpath_chk(
        path: *const c_char,
        out: *mut c_char,
        size: usize,
    ) -> *mut c_char {
        type F = unsafe extern "C" fn(*const c_char, *mut c_char, usize) -> *mut c_char;
        static REAL: AtomicUsize = AtomicUsize::new(0);
        record_walk(path);
        match real::next(&REAL, c"__realpath_chk") {
            0 => missing(),
            p => std::mem::transmute::<usize, F>(p)(path, out, size),
        }
    }
    #[no_mangle]
    pub unsafe extern "C" fn canonicalize_file_name(path: *const c_char) -> *mut c_char {
        type F = unsafe extern "C" fn(*const c_char) -> *mut c_char;
        static REAL: AtomicUsize = AtomicUsize::new(0);
        record_walk(path);
        match real::next(&REAL, c"canonicalize_file_name") {
            0 => missing(),
            p => std::mem::transmute::<usize, F>(p)(path),
        }
    }
}

#[cfg(all(test, any(target_arch = "x86_64", target_arch = "aarch64")))]
mod tests {
    use super::realpaths::walk;

    fn probes(path: &str, links: &[(&str, &str)]) -> (bool, Vec<String>) {
        let mut seen = Vec::new();
        let followed = walk(
            path.as_bytes(),
            &mut |p, buf| {
                let p = std::str::from_utf8(&p[..p.len() - 1]).unwrap();
                let (_, target) = links.iter().find(|(link, _)| *link == p)?;
                buf[..target.len()].copy_from_slice(target.as_bytes());
                Some(target.len())
            },
            &mut |p| seen.push(String::from_utf8(p[..p.len() - 1].to_vec()).unwrap()),
        );
        (followed, seen)
    }

    #[test]
    fn probes_each_prefix() {
        assert_eq!(
            probes("/a//b/", &[]),
            (true, vec!["/a".into(), "/a//b".into(), "/a//b/".into()])
        );
        assert_eq!(probes("/", &[]), (true, vec!["/".into()]));
        assert_eq!(probes("a/b", &[]), (true, vec!["a".into(), "a/b".into()]));
    }

    #[test]
    fn probes_the_components_of_each_link_target() {
        let (followed, seen) = probes(
            "/usr/bin/java",
            &[
                ("/usr/bin/java", "/etc/alternatives/java"),
                ("/etc/alternatives/java", "/usr/lib/jvm/a/bin/java"),
            ],
        );
        assert!(followed);
        assert_eq!(
            seen,
            [
                "/usr",
                "/usr/bin",
                "/usr/bin/java",
                "/etc",
                "/etc/alternatives",
                "/etc/alternatives/java",
                "/usr",
                "/usr/lib",
                "/usr/lib/jvm",
                "/usr/lib/jvm/a",
                "/usr/lib/jvm/a/bin",
                "/usr/lib/jvm/a/bin/java",
            ]
        );
    }

    #[test]
    fn splices_a_relative_target_into_the_link_directory() {
        let (followed, seen) = probes("/a/b/link/e", &[("/a/b/link", "../c")]);
        assert!(followed);
        assert_eq!(
            seen,
            [
                "/a",
                "/a/b",
                "/a/b/link",
                "/a/b/..",
                "/a/b/../c",
                "/a/b/../c/e"
            ]
        );
    }

    #[test]
    fn gives_up_on_a_symlink_loop() {
        let (followed, _) = probes("/x", &[("/x", "/y"), ("/y", "/x")]);
        assert!(!followed);
    }

    #[test]
    fn gives_up_on_a_path_too_long_to_follow() {
        let long = format!("/{}", "a".repeat(4096));
        assert!(!probes(&long, &[]).0);
    }
}
