//! The root of the workspace around the cwd. Same rules as
//! `src/utils/workspace-root.ts`.

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use super::owned_dir::is_trusted_ancestor_entry;

/// Why an entry that fails [`WorkspaceRoot::untrusted_entry`] is refused.
pub const UNTRUSTED_REASON: &str =
    "is in a world-writable directory and may have been placed there by another user";

#[derive(Debug, PartialEq, Eq)]
pub struct WorkspaceRoot {
    pub path: PathBuf,
    /// `NX_WORKSPACE_ROOT_PATH` named it, which vouches for everything inside.
    explicit: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum NoWorkspaceRoot {
    UnreadableCwd(String),
    NotFound { refused: Vec<PathBuf> },
}

impl fmt::Display for NoWorkspaceRoot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            NoWorkspaceRoot::UnreadableCwd(error) => {
                write!(f, "Could not read the current directory: {error}")
            }
            NoWorkspaceRoot::NotFound { refused } => {
                write!(f, "The current directory isn't part of an Nx workspace.")?;
                for entry in refused {
                    write!(
                        f,
                        "\nIgnored {} because it {UNTRUSTED_REASON}.",
                        entry.display()
                    )?;
                    if let Some(dir) = entry.parent() {
                        write!(f, " {}", UseAnyway(dir))?;
                    }
                }
                Ok(())
            }
        }
    }
}

pub struct UseAnyway<'a>(pub &'a Path);

impl fmt::Display for UseAnyway<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "Set NX_WORKSPACE_ROOT_PATH={} to use it anyway.",
            self.0.display()
        )
    }
}

/// This process's workspace root, looked up once.
pub fn workspace_root() -> Result<&'static WorkspaceRoot, &'static NoWorkspaceRoot> {
    static ROOT: OnceLock<Result<WorkspaceRoot, NoWorkspaceRoot>> = OnceLock::new();
    ROOT.get_or_init(|| {
        let cwd =
            std::env::current_dir().map_err(|e| NoWorkspaceRoot::UnreadableCwd(e.to_string()))?;
        let explicit = std::env::var_os("NX_WORKSPACE_ROOT_PATH")
            .filter(|root| !root.is_empty())
            .map(PathBuf::from);
        WorkspaceRoot::find(&cwd, explicit)
    })
    .as_ref()
}

impl WorkspaceRoot {
    /// `explicit` is `NX_WORKSPACE_ROOT_PATH`.
    pub fn find(cwd: &Path, explicit: Option<PathBuf>) -> Result<Self, NoWorkspaceRoot> {
        if let Some(path) = explicit {
            return Ok(Self {
                path,
                explicit: true,
            });
        }

        let mut candidate = None;
        let mut refused = Vec::new();
        for dir in cwd.ancestors().filter(|dir| dir.parent().is_some()) {
            let root = Self {
                path: dir.to_path_buf(),
                explicit: false,
            };
            for marker in ["nx.json", "nx", "nx.bat"] {
                if !dir.join(marker).is_file() {
                    continue;
                }
                if is_trusted_ancestor_entry(dir, marker.as_ref()) {
                    return Ok(root);
                }
                refused.push(dir.join(marker));
            }

            // A project can have nx in its own node_modules, so the outermost wins.
            let node_modules = dir.join("node_modules");
            if node_modules.join("nx").join("package.json").is_file() {
                match root.untrusted_entry(&node_modules) {
                    None => candidate = Some(root),
                    Some(entry) => refused.push(entry),
                }
            }
        }
        candidate.ok_or(NoWorkspaceRoot::NotFound { refused })
    }

    /// The first entry from `path` up to the root that another user could have
    /// placed. Only `path` is judged when it sits above the root.
    pub fn untrusted_entry(&self, path: &Path) -> Option<PathBuf> {
        let mut entry = path;
        loop {
            let (Some(dir), Some(name)) = (entry.parent(), entry.file_name()) else {
                return Some(entry.to_path_buf());
            };
            let vouched_for = self.explicit && dir.starts_with(&self.path);
            if !vouched_for && !is_trusted_ancestor_entry(dir, name) {
                return Some(entry.to_path_buf());
            }
            entry = dir;
            if self.path.starts_with(entry) {
                return None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    fn write(root: &Path, file: &str) -> PathBuf {
        let path = root.join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "").unwrap();
        path
    }

    fn found(cwd: &Path, explicit: Option<&Path>) -> PathBuf {
        WorkspaceRoot::find(cwd, explicit.map(Path::to_path_buf))
            .unwrap()
            .path
    }

    #[test]
    fn finds_the_root_from_a_nested_directory() {
        let temp = TempDir::new().unwrap();
        write(temp.path(), "nx.json");
        let nested = temp.path().join("libs/a");
        fs::create_dir_all(&nested).unwrap();

        assert_eq!(found(&nested, None), temp.path());
    }

    #[test]
    fn a_project_with_its_own_nx_is_not_the_workspace() {
        let temp = TempDir::new().unwrap();
        write(temp.path(), "node_modules/nx/package.json");
        write(temp.path(), "packages/a/node_modules/nx/package.json");

        assert_eq!(found(&temp.path().join("packages/a"), None), temp.path());
    }

    #[test]
    fn the_explicit_root_wins_over_the_cwd() {
        let temp = TempDir::new().unwrap();
        write(temp.path(), "nx.json");
        let other = temp.path().join("other");

        assert_eq!(found(temp.path(), Some(&other)), other);
    }

    /// A hard link stands in for another user's file, which takes root to make.
    #[cfg(unix)]
    #[test]
    fn ignores_a_workspace_marker_it_cannot_trust() {
        use std::os::unix::fs::PermissionsExt;

        let temp = TempDir::new().unwrap();
        let shared = temp.path().join("shared");
        let source = write(temp.path(), "source.json");
        let cwd = shared.join("cwd");
        fs::create_dir_all(&cwd).unwrap();
        fs::hard_link(source, shared.join("nx.json")).unwrap();
        fs::set_permissions(&shared, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(found(&cwd, None), shared);

        fs::set_permissions(&shared, fs::Permissions::from_mode(0o1777)).unwrap();

        assert_eq!(
            WorkspaceRoot::find(&cwd, None),
            Err(NoWorkspaceRoot::NotFound {
                refused: vec![shared.join("nx.json")]
            })
        );
    }
}
