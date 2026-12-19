use libc::c_long;

/// Sent by the shim as an unused sixth argument to `openat` and to the path checks
/// below. The launcher's seccomp filter lets calls carrying it through without a
/// notification, because the shim already logged them.
pub const MAGIC: u64 = 0x6673_7472_6163_6521;

/// Syscalls that check a path, with `(dirfd, path)` as their first arguments. `readlinkat`
/// counts as a check: a symlink's target is part of what the path is. glibc's `realpath`
/// reads each component past the shim, so it costs a supervisor round trip per component.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
pub const AT_PROBES: [c_long; 5] = [
    libc::SYS_statx,
    libc::SYS_newfstatat,
    libc::SYS_faccessat,
    libc::SYS_faccessat2,
    libc::SYS_readlinkat,
];
#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
pub const AT_PROBES: [c_long; 0] = [];

/// The same checks taking only a path, which aarch64 never had.
#[cfg(target_arch = "x86_64")]
pub const PATH_PROBES: [c_long; 4] = [
    libc::SYS_stat,
    libc::SYS_lstat,
    libc::SYS_access,
    libc::SYS_readlink,
];
#[cfg(not(target_arch = "x86_64"))]
pub const PATH_PROBES: [c_long; 0] = [];
