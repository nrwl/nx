use libc::c_long;

/// Sent by the shim as an unused sixth argument to `openat` and to the path checks
/// below. The launcher's seccomp filter lets calls carrying it through without a
/// notification, because the shim already logged them.
pub const MAGIC: u64 = 0x6673_7472_6163_6521;

/// Syscalls that check whether a path exists, with `(dirfd, path)` as their first arguments.
/// `readlink` is left out: glibc's `realpath` makes one call per path component past the
/// shim, so catching it here would cost every JVM a supervisor round trip per component.
/// The shim repeats `realpath`'s walk instead, so only a `readlink` that bypasses libc, with
/// no check of the same path before it, goes untraced.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
pub const AT_PROBES: [c_long; 4] = [
    libc::SYS_statx,
    libc::SYS_newfstatat,
    libc::SYS_faccessat,
    libc::SYS_faccessat2,
];
#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
pub const AT_PROBES: [c_long; 0] = [];

/// The same checks taking only a path, which aarch64 never had.
#[cfg(target_arch = "x86_64")]
pub const PATH_PROBES: [c_long; 3] = [libc::SYS_stat, libc::SYS_lstat, libc::SYS_access];
#[cfg(not(target_arch = "x86_64"))]
pub const PATH_PROBES: [c_long; 0] = [];
