//! Finds the nx install that serves the workspace around the cwd. Same rules as
//! `src/utils/workspace-root.ts` and `src/utils/installation-directory.ts`.

use std::fmt;
use std::path::{Path, PathBuf};

use nx_core::utils::owned_dir::is_trusted_ancestor_entry;

/// Newest layout first.
const NX_BINS: [&str; 2] = ["nx/dist/bin/nx.js", "nx/bin/nx.js"];

#[derive(Debug, PartialEq, Eq)]
pub enum Missing {
    Workspace { refused: Vec<PathBuf> },
    Nx { root: PathBuf },
    TrustedNx { entry: PathBuf },
}

impl fmt::Display for Missing {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        const REASON: &str =
            "is in a world-writable directory and may have been placed there by another user";
        match self {
            Missing::Workspace { refused } => {
                write!(f, "The current directory isn't part of an Nx workspace.")?;
                for entry in refused {
                    write!(f, "\nIgnored {} because it {REASON}.", entry.display())?;
                }
                Ok(())
            }
            Missing::Nx { root } => write!(
                f,
                "Could not find Nx modules at \"{}\". Have you installed the workspace's dependencies?",
                root.display()
            ),
            Missing::TrustedNx { entry } => write!(
                f,
                "Refusing to run the installed nx because {} {REASON}.",
                entry.display()
            ),
        }
    }
}

/// The JS CLI to run from `cwd`. `explicit_root` is `NX_WORKSPACE_ROOT_PATH`.
pub fn find(cwd: &Path, explicit_root: Option<&Path>) -> Result<PathBuf, Missing> {
    let root = match explicit_root {
        Some(root) => root.to_path_buf(),
        None => find_workspace_root(cwd)?,
    };

    let installation = root.join(".nx").join("installation");
    if installation.exists()
        && let Ok(bin) = resolve_bin(&installation, &root, explicit_root)
    {
        return Ok(bin);
    }
    resolve_bin(&root, &root, explicit_root)
}

fn find_workspace_root(cwd: &Path) -> Result<PathBuf, Missing> {
    let mut candidate = None;
    let mut refused = Vec::new();

    for dir in cwd.ancestors().filter(|dir| dir.parent().is_some()) {
        for marker in ["nx.json", "nx", "nx.bat"] {
            if !dir.join(marker).is_file() {
                continue;
            }
            if is_trusted_ancestor_entry(dir, marker.as_ref()) {
                return Ok(dir.to_path_buf());
            }
            refused.push(dir.join(marker));
        }

        // A project can have nx in its own node_modules, so the outermost wins.
        let node_modules = dir.join("node_modules");
        if node_modules.join("nx").join("package.json").is_file() {
            match untrusted_entry(&node_modules, dir, None) {
                None => candidate = Some(dir.to_path_buf()),
                Some(entry) => refused.push(entry),
            }
        }
    }

    candidate.ok_or(Missing::Workspace { refused })
}

/// Searches the `node_modules` directories Node would from `dir`.
fn resolve_bin(dir: &Path, root: &Path, explicit_root: Option<&Path>) -> Result<PathBuf, Missing> {
    for ancestor in dir.ancestors() {
        if ancestor.ends_with("node_modules") {
            continue;
        }
        let node_modules = ancestor.join("node_modules");
        let Some(bin) = NX_BINS
            .iter()
            .map(|bin| node_modules.join(bin))
            .find(|bin| bin.is_file())
        else {
            continue;
        };
        return match untrusted_entry(&node_modules, root, explicit_root) {
            None => Ok(bin),
            Some(entry) => Err(Missing::TrustedNx { entry }),
        };
    }
    Err(Missing::Nx {
        root: root.to_path_buf(),
    })
}

/// The first directory from `node_modules` up to `root` that another user could
/// have placed. Only `node_modules` is judged when it sits above `root`.
/// `explicit_root` vouches for everything inside it.
fn untrusted_entry(
    node_modules: &Path,
    root: &Path,
    explicit_root: Option<&Path>,
) -> Option<PathBuf> {
    let mut entry = node_modules;
    loop {
        let dir = entry.parent()?;
        let vouched_for = explicit_root.is_some_and(|explicit| dir.starts_with(explicit));
        if !vouched_for && !is_trusted_ancestor_entry(dir, entry.file_name()?) {
            return Some(entry.to_path_buf());
        }
        entry = dir;
        if root.starts_with(entry) {
            return None;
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

    fn install_nx(dir: &Path) -> PathBuf {
        write(dir, "node_modules/nx/package.json");
        write(dir, "node_modules/nx/dist/bin/nx.js")
    }

    #[test]
    fn finds_the_root_install_from_a_nested_directory() {
        let temp = TempDir::new().unwrap();
        let ws = temp.path();
        write(ws, "nx.json");
        let bin = install_nx(ws);
        fs::create_dir_all(ws.join("libs/a")).unwrap();

        assert_eq!(find(&ws.join("libs/a"), None), Ok(bin));
    }

    #[test]
    fn prefers_the_nx_installation_directory() {
        let temp = TempDir::new().unwrap();
        let ws = temp.path();
        write(ws, "nx.json");
        install_nx(ws);
        let bin = install_nx(&ws.join(".nx/installation"));

        assert_eq!(find(ws, None), Ok(bin));
    }

    #[test]
    fn an_empty_nx_installation_directory_falls_back_to_the_root_install() {
        let temp = TempDir::new().unwrap();
        let ws = temp.path();
        write(ws, "nx.json");
        fs::create_dir_all(ws.join(".nx/installation")).unwrap();
        let bin = install_nx(ws);

        assert_eq!(find(ws, None), Ok(bin));
    }

    #[test]
    fn finds_an_install_that_predates_the_dist_layout() {
        let temp = TempDir::new().unwrap();
        let ws = temp.path();
        write(ws, "nx.json");
        let bin = write(ws, "node_modules/nx/bin/nx.js");

        assert_eq!(find(ws, None), Ok(bin));
    }

    #[test]
    fn a_project_with_its_own_nx_is_not_the_workspace() {
        let temp = TempDir::new().unwrap();
        let ws = temp.path();
        let bin = install_nx(ws);
        install_nx(&ws.join("packages/a"));

        assert_eq!(find(&ws.join("packages/a"), None), Ok(bin));
    }

    #[test]
    fn the_explicit_root_wins_over_the_cwd() {
        let temp = TempDir::new().unwrap();
        let (cwd, other) = (temp.path().join("cwd"), temp.path().join("other"));
        write(&cwd, "nx.json");
        install_nx(&cwd);
        let bin = install_nx(&other);

        assert_eq!(find(&cwd, Some(&other)), Ok(bin));
    }

    #[test]
    fn names_the_workspace_that_has_no_nx() {
        let temp = TempDir::new().unwrap();
        let ws = temp.path();
        write(ws, "nx.json");

        assert_eq!(
            find(ws, None),
            Err(Missing::Nx {
                root: ws.to_path_buf()
            })
        );
    }

    /// A hard link stands in for another user's file, which takes root to make.
    #[cfg(unix)]
    mod world_writable {
        use super::*;
        use std::os::unix::fs::PermissionsExt;

        fn chmod(dir: &Path, mode: u32) {
            fs::set_permissions(dir, fs::Permissions::from_mode(mode)).unwrap();
        }

        #[test]
        fn ignores_a_workspace_marker_it_cannot_trust() {
            let temp = TempDir::new().unwrap();
            let shared = temp.path().join("shared");
            let source = write(temp.path(), "source.json");
            let cwd = shared.join("cwd");
            fs::create_dir_all(&cwd).unwrap();
            fs::hard_link(source, shared.join("nx.json")).unwrap();
            chmod(&shared, 0o755);
            assert_eq!(find_workspace_root(&cwd), Ok(shared.clone()));

            chmod(&shared, 0o1777);

            let Err(Missing::Workspace { refused }) = find_workspace_root(&cwd) else {
                panic!("the marker was trusted");
            };
            assert_eq!(refused, [shared.join("nx.json")]);
        }

        #[test]
        fn accepts_our_own_workspace() {
            let temp = TempDir::new().unwrap();
            let shared = temp.path().join("shared");
            write(&shared, "nx.json");
            let bin = install_nx(&shared);
            chmod(&shared, 0o1777);

            assert_eq!(find(&shared, None), Ok(bin));
        }
    }
}
