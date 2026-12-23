//! Names the owner of SQLite's WASI lock. SQLite's `unix-dotfile` VFS locks a
//! database by creating `<db>.lock`, a directory that outlives a killed process.
//! This VFS wraps it to keep an empty file named by this process's pid inside
//! while the lock is held. It also gives SQLite its random bytes.

use crate::native::utils::process_id;
use rand::TryRngCore;
use rand::rngs::OsRng;
use rusqlite::ffi;
use std::ffi::{CStr, OsString, c_char, c_int};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::{fs, mem, ptr, slice};

pub(super) const VFS_NAME: &CStr = c"nx-unix-dotfile";

/// `<db>.lock`, the directory the dot-file VFS locks `db_path` with.
pub(super) fn lock_dir(db_path: &Path) -> PathBuf {
    let mut path = OsString::from(db_path);
    path.push(".lock");
    PathBuf::from(path)
}

/// Counted, not tracked by path: SQLite resolves symlinks in the path it locks.
/// Counted before a lock is named and after its name is removed.
static HELD: AtomicUsize = AtomicUsize::new(0);

/// Whether this process holds any SQLite lock.
pub(super) fn holds_a_lock() -> bool {
    HELD.load(Ordering::SeqCst) > 0
}

type Lock = unsafe extern "C" fn(*mut ffi::sqlite3_file, c_int) -> c_int;
type Close = unsafe extern "C" fn(*mut ffi::sqlite3_file) -> c_int;

struct DotFile {
    vfs: *mut ffi::sqlite3_vfs,
    /// Where `Owner` starts, after the dot-file VFS's own file struct.
    owner_offset: usize,
}

struct Methods {
    dotfile: *const ffi::sqlite3_io_methods,
    owner_offset: usize,
    lock: Lock,
    unlock: Lock,
    close: Close,
    named: ffi::sqlite3_io_methods,
}

// They point at SQLite's VFS and io methods, which live as long as the process.
unsafe impl Send for DotFile {}
unsafe impl Sync for DotFile {}
unsafe impl Send for Methods {}
unsafe impl Sync for Methods {}

static DOTFILE: OnceLock<DotFile> = OnceLock::new();
static METHODS: OnceLock<Option<Methods>> = OnceLock::new();
static REGISTERED: OnceLock<bool> = OnceLock::new();

struct Owner {
    /// `<db>.lock/<pid>`
    path: PathBuf,
    locked: bool,
}

/// Registers this VFS, once. False if this SQLite has no dot-file VFS.
pub(super) fn register(as_default: bool) -> bool {
    *REGISTERED.get_or_init(|| unsafe {
        let vfs = ffi::sqlite3_vfs_find(c"unix-dotfile".as_ptr());
        if vfs.is_null() {
            return false;
        }
        let owner_offset = ((*vfs).szOsFile as usize).next_multiple_of(mem::align_of::<Owner>());
        DOTFILE.get_or_init(|| DotFile { vfs, owner_offset });
        // The dot-file VFS's other methods ignore which VFS they are called on.
        let wrapper = Box::leak(Box::new(ffi::sqlite3_vfs {
            szOsFile: (owner_offset + mem::size_of::<Owner>()) as c_int,
            pNext: ptr::null_mut(),
            zName: VFS_NAME.as_ptr(),
            xOpen: Some(open),
            xRandomness: Some(randomness),
            ..*vfs
        }));
        ffi::sqlite3_vfs_register(wrapper, as_default.into()) == ffi::SQLITE_OK
    })
}

unsafe extern "C" fn open(
    _vfs: *mut ffi::sqlite3_vfs,
    name: ffi::sqlite3_filename,
    file: *mut ffi::sqlite3_file,
    flags: c_int,
    out_flags: *mut c_int,
) -> c_int {
    let Some(dotfile) = DOTFILE.get() else {
        return ffi::SQLITE_CANTOPEN;
    };
    let Some(dotfile_open) = (unsafe { (*dotfile.vfs).xOpen }) else {
        return ffi::SQLITE_CANTOPEN;
    };
    let rc = unsafe { dotfile_open(dotfile.vfs, name, file, flags, out_flags) };
    if rc != ffi::SQLITE_OK || flags & ffi::SQLITE_OPEN_MAIN_DB == 0 || name.is_null() {
        return rc;
    }
    let Ok(db_path) = unsafe { CStr::from_ptr(name) }.to_str() else {
        return rc;
    };
    let dotfile_methods = unsafe { (*file).pMethods };
    let Some(methods) =
        METHODS.get_or_init(|| named_methods(dotfile_methods, dotfile.owner_offset))
    else {
        return rc;
    };
    if dotfile_methods != methods.dotfile {
        return rc;
    }
    unsafe {
        methods.owner(file).write(Owner {
            path: lock_dir(Path::new(db_path)).join(process_id().to_string()),
            locked: false,
        });
        (*file).pMethods = &methods.named;
    }
    rc
}

fn named_methods(dotfile: *const ffi::sqlite3_io_methods, owner_offset: usize) -> Option<Methods> {
    let methods = unsafe { dotfile.as_ref()? };
    Some(Methods {
        dotfile,
        owner_offset,
        lock: methods.xLock?,
        unlock: methods.xUnlock?,
        close: methods.xClose?,
        named: ffi::sqlite3_io_methods {
            xLock: Some(lock),
            xUnlock: Some(unlock),
            xClose: Some(close),
            ..*methods
        },
    })
}

impl Methods {
    unsafe fn owner(&self, file: *mut ffi::sqlite3_file) -> *mut Owner {
        unsafe { file.cast::<u8>().add(self.owner_offset).cast() }
    }
}

/// Only called with files `open` wrapped, whose methods live in `METHODS`.
unsafe fn wrapped<'a>(file: *mut ffi::sqlite3_file) -> (&'static Methods, &'a mut Owner) {
    let methods = unsafe { METHODS.get().and_then(Option::as_ref).unwrap_unchecked() };
    (methods, unsafe { &mut *methods.owner(file) })
}

unsafe extern "C" fn lock(file: *mut ffi::sqlite3_file, level: c_int) -> c_int {
    let (methods, owner) = unsafe { wrapped(file) };
    let rc = unsafe { (methods.lock)(file, level) };
    if rc == ffi::SQLITE_OK && !owner.locked {
        HELD.fetch_add(1, Ordering::SeqCst);
        // An unnamed lock would be taken for a crashed one.
        if fs::write(&owner.path, []).is_err() {
            HELD.fetch_sub(1, Ordering::SeqCst);
            unsafe { (methods.unlock)(file, ffi::SQLITE_LOCK_NONE) };
            return ffi::SQLITE_IOERR_LOCK;
        }
        owner.locked = true;
    }
    rc
}

unsafe extern "C" fn unlock(file: *mut ffi::sqlite3_file, level: c_int) -> c_int {
    let (methods, owner) = unsafe { wrapped(file) };
    // SQLite removes the lock directory only once it is empty.
    if level == ffi::SQLITE_LOCK_NONE && owner.locked {
        fs::remove_file(&owner.path).ok();
        owner.locked = false;
        HELD.fetch_sub(1, Ordering::SeqCst);
    }
    unsafe { (methods.unlock)(file, level) }
}

unsafe extern "C" fn close(file: *mut ffi::sqlite3_file) -> c_int {
    let (methods, owner) = unsafe { wrapped(file) };
    if owner.locked {
        fs::remove_file(&owner.path).ok();
        HELD.fetch_sub(1, Ordering::SeqCst);
    }
    unsafe {
        ptr::drop_in_place(owner);
        (methods.close)(file)
    }
}

/// Not from `/dev/urandom` like the dot-file VFS: WebContainers' WASI throws on
/// reading it, which unwinds through SQLite and leaves its locks held.
unsafe extern "C" fn randomness(
    _vfs: *mut ffi::sqlite3_vfs,
    len: c_int,
    out: *mut c_char,
) -> c_int {
    let bytes = unsafe { slice::from_raw_parts_mut(out.cast::<u8>(), len.max(0) as usize) };
    if OsRng.try_fill_bytes(bytes).is_ok() {
        return len;
    }
    let Some(dotfile) = DOTFILE.get() else {
        return 0;
    };
    match unsafe { (*dotfile.vfs).xRandomness } {
        Some(fill) => unsafe { fill(dotfile.vfs, len, out) },
        None => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::{Connection, OpenFlags};
    use std::sync::{Mutex, MutexGuard};
    use tempfile::TempDir;

    /// `HELD` counts every test's locks.
    fn serial() -> MutexGuard<'static, ()> {
        static SERIAL: Mutex<()> = Mutex::new(());
        SERIAL.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn connect(db: &Path) -> Connection {
        assert!(register(false));
        Connection::open_with_flags_and_vfs(db, OpenFlags::default(), VFS_NAME).unwrap()
    }

    #[test]
    fn gives_sqlite_its_random_bytes() {
        assert!(register(false));
        let vfs = unsafe { &*ffi::sqlite3_vfs_find(VFS_NAME.as_ptr()) };
        assert_eq!(
            vfs.xRandomness.map(|fill| fill as usize),
            Some(randomness as usize)
        );

        let mut bytes = [0 as c_char; 32];
        assert_eq!(
            unsafe { randomness(ptr::null_mut(), 32, bytes.as_mut_ptr()) },
            32
        );
        assert!(bytes.iter().any(|&byte| byte != 0));
    }

    #[test]
    fn names_the_lock_while_it_is_held() {
        let _serial = serial();
        let dir = TempDir::new().unwrap();
        let db = dir.path().join("test.db");
        let lock = lock_dir(&db);
        let conn = connect(&db);

        conn.execute_batch("BEGIN; CREATE TABLE t(x); INSERT INTO t VALUES (1);")
            .unwrap();
        let names: Vec<_> = fs::read_dir(&lock)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        assert_eq!(names, [process_id().to_string()]);

        conn.execute_batch("COMMIT").unwrap();
        assert!(!lock.exists());
    }

    #[test]
    fn keeps_other_connections_out_while_the_lock_is_held() {
        let _serial = serial();
        let dir = TempDir::new().unwrap();
        let db = dir.path().join("test.db");
        let first = connect(&db);
        let second = connect(&db);
        second.busy_timeout(std::time::Duration::ZERO).unwrap();
        first.execute_batch("CREATE TABLE t(x)").unwrap();

        first
            .execute_batch("BEGIN; INSERT INTO t VALUES (1);")
            .unwrap();
        let busy = second
            .execute_batch("INSERT INTO t VALUES (2)")
            .unwrap_err();
        assert_eq!(
            busy.sqlite_error_code(),
            Some(rusqlite::ErrorCode::DatabaseBusy)
        );
        assert!(lock_dir(&db).join(process_id().to_string()).exists());

        first.execute_batch("COMMIT").unwrap();
        second.execute_batch("INSERT INTO t VALUES (2)").unwrap();
        assert!(!lock_dir(&db).exists());
    }

    #[test]
    fn releases_the_lock_when_a_connection_closes_mid_transaction() {
        let _serial = serial();
        let dir = TempDir::new().unwrap();
        let db = dir.path().join("test.db");
        let conn = connect(&db);

        conn.execute_batch("BEGIN; CREATE TABLE t(x);").unwrap();
        drop(conn);

        assert!(!lock_dir(&db).exists());
    }

    #[test]
    fn counts_the_locks_it_holds() {
        let _serial = serial();
        let dir = TempDir::new().unwrap();
        let conn = connect(&dir.path().join("test.db"));
        assert!(!holds_a_lock());

        conn.execute_batch("BEGIN; CREATE TABLE t(x);").unwrap();
        assert!(holds_a_lock());
        conn.execute_batch("COMMIT").unwrap();
        assert!(!holds_a_lock());

        conn.execute_batch("BEGIN; INSERT INTO t VALUES (1);")
            .unwrap();
        drop(conn);
        assert!(!holds_a_lock());
    }
}
