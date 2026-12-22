//! Finds the nx install that serves the workspace around the cwd. Same rules as
//! `src/utils/workspace-root.ts` and `src/utils/installation-directory.ts`, but
//! Yarn PnP installs are reported as unsupported.

use std::fmt;
use std::path::{Path, PathBuf};

use nx_core::utils::owned_dir::is_trusted_ancestor_entry;

/// Yarn 3 and later, then Yarn 1 and 2.
const PNP_MANIFESTS: [&str; 2] = [".pnp.cjs", ".pnp.js"];

/// Newest layout first.
const NX_BINS: [&str; 2] = ["nx/dist/bin/nx.js", "nx/bin/nx.js"];

#[derive(Debug, PartialEq, Eq)]
pub enum Missing {
    Workspace { refused: Vec<PathBuf> },
    Nx { root: PathBuf },
    PnpSupport { root: PathBuf },
    TrustedNx { entry: PathBuf, root: PathBuf },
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
                    if let Some(dir) = entry.parent() {
                        write!(f, " {}", UseAnyway(dir))?;
                    }
                }
                Ok(())
            }
            Missing::Nx { root } => write!(
                f,
                "Could not find Nx modules at \"{}\". Have you installed the workspace's dependencies?",
                root.display()
            ),
            Missing::PnpSupport { root } => write!(
                f,
                "The nx binary does not support Yarn PnP, which \"{}\" uses. Run `yarn nx` instead.",
                root.display()
            ),
            Missing::TrustedNx { entry, root } => {
                write!(
                    f,
                    "Refusing to run the installed nx because {} {REASON}. ",
                    entry.display()
                )?;
                if entry.starts_with(root) {
                    write!(f, "{}", UseAnyway(root))
                } else {
                    write!(f, "Install nx in the workspace to use it.")
                }
            }
        }
    }
}

struct UseAnyway<'a>(&'a Path);

impl fmt::Display for UseAnyway<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "Set NX_WORKSPACE_ROOT_PATH={} to use it anyway.",
            self.0.display()
        )
    }
}

/// The JS CLI to run from `cwd`. `explicit_root` is `NX_WORKSPACE_ROOT_PATH`.
pub fn find(cwd: &Path, explicit_root: Option<&Path>) -> Result<PathBuf, Missing> {
    let root = match explicit_root {
        Some(root) => root.to_path_buf(),
        None => find_workspace_root(cwd)?,
    };

    let dot_nx = root.join(".nx");
    let installation = dot_nx.join("installation");
    let mut refusal = None;
    if installation.exists() {
        match resolve_bin(&installation, &root, explicit_root) {
            Ok(bin) if bin.starts_with(&installation) => {
                return wrapper_or(bin, &dot_nx, &root, explicit_root);
            }
            Ok(bin) => return Ok(bin),
            Err(Missing::TrustedNx { entry, root }) => {
                refusal = Some(Missing::TrustedNx { entry, root });
            }
            Err(_) => {}
        }
    }

    resolve_bin(&root, &root, explicit_root).map_err(|missing| match missing {
        Missing::Nx { root } => refusal.unwrap_or_else(|| {
            if PNP_MANIFESTS.iter().any(|name| root.join(name).is_file()) {
                Missing::PnpSupport { root }
            } else {
                Missing::Nx { root }
            }
        }),
        missing => missing,
    })
}

/// `.nx/nxw.js` updates `.nx/installation` to match nx.json, then runs its nx.
fn wrapper_or(
    bin: PathBuf,
    dot_nx: &Path,
    root: &Path,
    explicit_root: Option<&Path>,
) -> Result<PathBuf, Missing> {
    let wrapper = dot_nx.join("nxw.js");
    if !wrapper.is_file() {
        return Ok(bin);
    }
    match untrusted_entry(&wrapper, root, explicit_root) {
        None => Ok(wrapper),
        Some(entry) => Err(Missing::TrustedNx {
            entry,
            root: root.to_path_buf(),
        }),
    }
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
            Some(entry) => Err(Missing::TrustedNx {
                entry,
                root: root.to_path_buf(),
            }),
        };
    }
    Err(Missing::Nx {
        root: root.to_path_buf(),
    })
}

/// The first entry from `path` up to `root` that another user could have placed.
/// Only `path` is judged when it sits above `root`. `explicit_root` vouches for
/// everything inside it.
fn untrusted_entry(path: &Path, root: &Path, explicit_root: Option<&Path>) -> Option<PathBuf> {
    let mut entry = path;
    loop {
        let (Some(dir), Some(name)) = (entry.parent(), entry.file_name()) else {
            return Some(entry.to_path_buf());
        };
        let vouched_for = explicit_root.is_some_and(|explicit| dir.starts_with(explicit));
        if !vouched_for && !is_trusted_ancestor_entry(dir, name) {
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
    fn runs_the_wrapper_that_keeps_the_nx_installation_current() {
        let temp = TempDir::new().unwrap();
        let ws = temp.path();
        write(ws, "nx.json");
        let wrapper = write(ws, ".nx/nxw.js");
        let root_bin = install_nx(ws);
        fs::create_dir_all(ws.join(".nx/installation")).unwrap();
        assert_eq!(find(ws, None), Ok(root_bin));

        install_nx(&ws.join(".nx/installation"));
        assert_eq!(find(ws, None), Ok(wrapper));
    }

    #[test]
    fn says_yarn_pnp_is_not_supported() {
        for manifest in [".pnp.cjs", ".pnp.js"] {
            let temp = TempDir::new().unwrap();
            let ws = temp.path();
            write(ws, "nx.json");
            write(ws, manifest);

            let missing = find(ws, None).unwrap_err();
            assert_eq!(
                missing,
                Missing::PnpSupport {
                    root: ws.to_path_buf()
                }
            );
            assert!(missing.to_string().contains("does not support Yarn PnP"));
        }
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

        /// Puts `.nx/installation` behind a link that cannot be trusted.
        fn untrusted_installation(temp: &TempDir) -> (PathBuf, PathBuf) {
            let ws = temp.path().join("ws");
            write(&ws, "nx.json");
            let real = temp.path().join("installation");
            install_nx(&real);
            let source = temp.path().join("link");
            std::os::unix::fs::symlink(&real, &source).unwrap();
            let dot_nx = ws.join(".nx");
            fs::create_dir_all(&dot_nx).unwrap();
            let installation = dot_nx.join("installation");
            fs::hard_link(&source, &installation).unwrap();
            chmod(&dot_nx, 0o777);
            (ws, installation)
        }

        #[test]
        fn says_why_it_refused_the_only_nx() {
            let temp = TempDir::new().unwrap();
            let (ws, installation) = untrusted_installation(&temp);

            let missing = find(&ws, None).unwrap_err();
            assert_eq!(
                missing,
                Missing::TrustedNx {
                    entry: installation.clone(),
                    root: ws.clone()
                }
            );
            let message = missing.to_string();
            assert!(message.contains(&format!("because {} is in", installation.display())));
            assert!(message.contains(&format!("NX_WORKSPACE_ROOT_PATH={} ", ws.display())));

            assert_eq!(
                find(&ws, Some(&ws)),
                Ok(installation.join("node_modules/nx/dist/bin/nx.js"))
            );
        }

        #[test]
        fn uses_the_root_install_when_it_refused_the_nx_installation() {
            let temp = TempDir::new().unwrap();
            let (ws, _) = untrusted_installation(&temp);
            let bin = install_nx(&ws);

            assert_eq!(find(&ws, None), Ok(bin));
        }

        #[test]
        fn refuses_a_wrapper_it_cannot_trust() {
            let temp = TempDir::new().unwrap();
            let ws = temp.path().join("ws");
            write(&ws, "nx.json");
            install_nx(&ws.join(".nx/installation"));
            let wrapper = ws.join(".nx/nxw.js");
            fs::hard_link(write(temp.path(), "source.js"), &wrapper).unwrap();
            chmod(&ws.join(".nx"), 0o777);

            assert_eq!(
                find(&ws, None),
                Err(Missing::TrustedNx {
                    entry: wrapper,
                    root: ws
                })
            );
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
