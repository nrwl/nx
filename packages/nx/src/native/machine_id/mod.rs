/// Returns the system UUID via the BSD `gethostuuid(3)` syscall.
/// This is the same value `ioreg -c IOPlatformExpertDevice` prints,
/// but ~9000× faster (~10µs vs ~90ms) since it skips the subprocess.
#[cfg(target_os = "macos")]
fn macos_host_uuid() -> Option<String> {
    use std::os::raw::c_int;

    #[repr(C)]
    struct Timespec {
        tv_sec: i64,
        tv_nsec: i64,
    }

    unsafe extern "C" {
        fn gethostuuid(id: *mut u8, wait: *const Timespec) -> c_int;
    }

    let mut uuid = [0u8; 16];
    let wait = Timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    if unsafe { gethostuuid(uuid.as_mut_ptr(), &wait) } != 0 {
        return None;
    }
    Some(
        uuid::Uuid::from_bytes(uuid)
            .hyphenated()
            .to_string()
            .to_uppercase(),
    )
}

#[cfg_attr(target_arch = "wasm32", allow(dead_code))]
pub fn get_machine_id() -> String {
    #[cfg(target_os = "macos")]
    if let Some(s) = macos_host_uuid() {
        return s;
    }

    #[cfg(not(target_arch = "wasm32"))]
    return id_or_hostname(machine_uid::get().ok(), sysinfo::System::host_name);

    #[cfg(target_arch = "wasm32")]
    {
        use std::fs::read_to_string;
        use std::sync::OnceLock;

        // The lookup can start a process, so run it once.
        static MACHINE_ID: OnceLock<String> = OnceLock::new();
        MACHINE_ID
            .get_or_init(|| {
                id_or_hostname(
                    read_to_string("/var/lib/dbus/machine-id")
                        .or_else(|_| read_to_string("/etc/machine-id"))
                        .map(|id| id.trim().to_string())
                        .ok()
                        .filter(|id| !id.is_empty())
                        .or_else(machine_id_from_command),
                    || crate::native::utils::host_name().map(String::from),
                )
            })
            .clone()
    }
}

/// Falls back to the hostname rather than one shared name, so containers
/// without a machine ID each get their own database.
fn id_or_hostname(id: Option<String>, hostname: impl FnOnce() -> Option<String>) -> String {
    id.filter(|id| !id.is_empty())
        .or_else(|| hostname().filter(|name| !name.is_empty()))
        .unwrap_or_else(|| String::from("machine"))
}

/// What native nx reads with `gethostuuid` on macOS and the registry API on
/// Windows, from the commands that print it
#[cfg(target_arch = "wasm32")]
fn machine_id_from_command() -> Option<String> {
    use nx_child_process::Command;
    let stdout = |command: &mut Command| {
        let output = command
            .output()
            .inspect_err(|e| tracing::trace!("Could not run the machine id command: {e}"))
            .ok()
            .filter(|output| output.success())?;
        String::from_utf8(output.stdout).ok()
    };
    match crate::native::utils::host_platform()? {
        "darwin" => ioreg_uuid(&stdout(Command::new("ioreg").args(IOREG_ARGS))?),
        "win32" => reg_machine_guid(&stdout(Command::new("reg").args(REG_ARGS))?),
        _ => None,
    }
}

#[cfg(any(target_arch = "wasm32", all(test, target_os = "macos")))]
const IOREG_ARGS: [&str; 3] = ["-rd1", "-c", "IOPlatformExpertDevice"];

#[cfg(target_arch = "wasm32")]
const REG_ARGS: [&str; 5] = [
    "query",
    r"HKLM\SOFTWARE\Microsoft\Cryptography",
    "/v",
    "MachineGuid",
    "/reg:64",
];

#[cfg(any(target_arch = "wasm32", test))]
fn ioreg_uuid(stdout: &str) -> Option<String> {
    stdout
        .lines()
        .find(|line| line.contains("\"IOPlatformUUID\""))?
        .split('"')
        .nth(3)
        .map(String::from)
}

#[cfg(any(target_arch = "wasm32", test))]
fn reg_machine_guid(stdout: &str) -> Option<String> {
    stdout.lines().find_map(
        |line| match line.split_whitespace().collect::<Vec<_>>()[..] {
            ["MachineGuid", "REG_SZ", id] => Some(id.to_string()),
            _ => None,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_the_machine_id_when_there_is_one() {
        let id = id_or_hostname(Some("abc".into()), || panic!("read the hostname"));
        assert_eq!(id, "abc");
    }

    #[test]
    fn falls_back_to_the_hostname_without_a_machine_id() {
        assert_eq!(id_or_hostname(None, || Some("host".into())), "host");
        assert_eq!(
            id_or_hostname(Some("".into()), || Some("host".into())),
            "host"
        );
    }

    #[test]
    fn falls_back_to_machine_without_an_id_or_hostname() {
        assert_eq!(id_or_hostname(None, || None), "machine");
        assert_eq!(
            id_or_hostname(Some("".into()), || Some("".into())),
            "machine"
        );
    }

    #[test]
    fn reads_the_uuid_from_ioreg() {
        let stdout = "+-o J314sAP  <class IOPlatformExpertDevice>\n  {\n    \"IOPlatformSerialNumber\" = \"X\"\n    \"IOPlatformUUID\" = \"398DA1D5-0000-1111-2222-333344445555\"\n  }\n";
        assert_eq!(
            ioreg_uuid(stdout).as_deref(),
            Some("398DA1D5-0000-1111-2222-333344445555")
        );
    }

    #[test]
    fn reads_the_machine_guid_from_reg_query() {
        let stdout = "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    3f1c2b9a-1111-2222-3333-444455556666\r\n\r\n";
        assert_eq!(
            reg_machine_guid(stdout).as_deref(),
            Some("3f1c2b9a-1111-2222-3333-444455556666")
        );
    }

    /// Confirm that the syscall-backed `macos_host_uuid()` returns the exact
    /// same string `ioreg` does — same value, same hyphenation, same casing.
    /// If this drifts the workspace DB filename would diverge from existing
    /// caches, so this is a behavioral guarantee, not a perf claim.
    #[cfg(target_os = "macos")]
    #[test]
    fn macos_host_uuid_matches_ioreg() {
        let output = nx_child_process::Command::new("ioreg")
            .args(IOREG_ARGS)
            .output()
            .expect("ioreg invocation failed");
        assert!(output.success(), "ioreg returned non-zero");

        let stdout = String::from_utf8(output.stdout).expect("ioreg output not UTF-8");
        let from_ioreg = ioreg_uuid(&stdout).expect("IOPlatformUUID line not found");

        let from_syscall = macos_host_uuid().expect("gethostuuid failed");

        assert_eq!(
            from_syscall, from_ioreg,
            "gethostuuid drifted from ioreg's IOPlatformUUID"
        );
    }
}
