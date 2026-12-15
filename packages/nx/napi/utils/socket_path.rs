use std::collections::HashMap;

use crate::native::utils::socket_path::{self, SocketKind};

/// One resolved socket location, and everything `daemon/tmp-dir.ts` needs to
/// explain it. Every user-facing sentence is rendered on the TypeScript side,
/// so this carries facts rather than prose.
#[napi(object)]
pub struct SocketDirDetails {
    /// The socket itself, which on Windows is a named pipe rather than a path.
    pub path: String,
    /// The directory holding it, for the caller that deletes it on shutdown.
    pub dir: String,
    /// Whether `path` exceeds what the platform will bind. Reported rather than
    /// thrown because which advice is correct depends on the other fields.
    pub too_long: bool,
    /// Set when `path` is a directory Nx refuses to *be* the socket directory:
    /// `shared-with-other-users`, `nx-managed`, or `os-temp-root`. The caller
    /// throws on it rather than using `path`.
    pub invalid_reason: Option<String>,
    /// The preferred root that was skipped, when a later tier was used.
    pub demoted_from: Option<String>,
    /// The default-root directory Nx tried before falling back, when there was
    /// one.
    pub attempted_dir: Option<String>,
    /// The `NX_SOCKET_DIR` that was refused, when that is why this is a
    /// fallback. Tracked apart from the other reasons so a later length error
    /// stops telling someone to shorten a directory refused for another one.
    pub refused_configured_dir: Option<String>,
    /// Why that configured directory was refused.
    pub refusal_error: Option<String>,
    /// Whether this landed in the workspace data dir, which the caller warns
    /// about once per process.
    pub used_workspace_fallback: bool,
    /// Deduplicated advice for the refusals collected along the way.
    pub remedies: Vec<String>,
    /// Every refusal as one sentence, for `--verbose`.
    pub refusal_details: Option<String>,
}

impl From<socket_path::SocketDirDetails> for SocketDirDetails {
    fn from(details: socket_path::SocketDirDetails) -> Self {
        Self {
            path: details.path,
            dir: details.dir,
            too_long: details.too_long,
            invalid_reason: details.invalid_reason,
            demoted_from: details.demoted_from,
            attempted_dir: details.attempted_dir,
            refused_configured_dir: details.refused_configured_dir,
            refusal_error: details.refusal_error,
            used_workspace_fallback: details.used_workspace_fallback,
            remedies: details.remedies,
            refusal_details: details.refusal_details,
        }
    }
}

fn details(
    kind: SocketKind,
    workspace_root: &str,
    env: Option<HashMap<String, String>>,
) -> napi::Result<SocketDirDetails> {
    socket_path::socket_dir_details(kind, workspace_root, env.as_ref())
        .map(SocketDirDetails::from)
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}

/// The daemon's own socket. Per run — the directory name hashes the pid, and
/// clients read the daemon's path back out of the process cache rather than
/// deriving it.
#[napi]
pub fn resolve_daemon_socket_path(
    workspace_root: String,
    env: Option<HashMap<String, String>>,
) -> napi::Result<SocketDirDetails> {
    details(SocketKind::Daemon, &workspace_root, env)
}

/// A forked task process's socket, in the daemon's per-run directory.
#[napi]
pub fn resolve_forked_process_socket_path(
    workspace_root: String,
    id: String,
    env: Option<HashMap<String, String>>,
) -> napi::Result<SocketDirDetails> {
    details(SocketKind::ForkedProcess(id), &workspace_root, env)
}

/// Plugin worker sockets get their own workspace-scoped directory rather than
/// sitting in the shared system temp dir, which cannot be locked down.
#[napi]
pub fn resolve_plugin_socket_path(
    workspace_root: String,
    id: String,
    env: Option<HashMap<String, String>>,
) -> napi::Result<SocketDirDetails> {
    details(SocketKind::Plugin(id), &workspace_root, env)
}

/// Where the Nx Console socket lives, for whoever binds or connects to it.
///
/// `env` is for callers that load a workspace `.env` into a copy rather than
/// into their own environment, and `workspaceRoot` for callers that do not run
/// inside the workspace — Nx Console is both, since it runs in the editor's
/// extension host.
#[napi]
pub fn resolve_nx_console_socket_path(
    workspace_root: String,
    env: Option<HashMap<String, String>>,
) -> napi::Result<SocketDirDetails> {
    details(SocketKind::NxConsole, &workspace_root, env)
}
