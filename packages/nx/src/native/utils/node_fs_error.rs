use std::io::ErrorKind;
use std::path::Path;

/// Node's message for an fs error, such as `ENOENT: no such file or directory, open 'x'`,
/// for the codes mirrored here
pub(crate) fn node_fs_message(e: &std::io::Error, syscall: &str, path: &Path) -> Option<String> {
    let (code, text) = match e.kind() {
        ErrorKind::NotFound => ("ENOENT", "no such file or directory"),
        ErrorKind::NotADirectory => ("ENOTDIR", "not a directory"),
        ErrorKind::PermissionDenied if cfg!(unix) && e.raw_os_error() == Some(13) => {
            ("EACCES", "permission denied")
        }
        _ => return None,
    };
    Some(format!("{code}: {text}, {syscall} '{}'", path.display()))
}
