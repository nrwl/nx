//! Finds the nx install that serves a workspace. Same rules as
//! `src/utils/installation-directory.ts`, but Yarn PnP installs are reported as
//! unsupported.

use std::fmt;
use std::path::{Path, PathBuf};

use nx_core::utils::workspace_root::{UNTRUSTED_REASON, UseAnyway, WorkspaceRoot};

/// Yarn 3 and later, then Yarn 1 and 2.
const PNP_MANIFESTS: [&str; 2] = [".pnp.cjs", ".pnp.js"];

/// Newest layout first.
const NX_BINS: [&str; 2] = ["nx/dist/bin/nx.js", "nx/bin/nx.js"];

#[derive(Debug, PartialEq, Eq)]
pub enum Missing {
    Nx { root: PathBuf },
    PnpSupport { root: PathBuf },
    TrustedNx { entry: PathBuf, root: PathBuf },
}

impl fmt::Display for Missing {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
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
                    "Refusing to run the installed nx because {} {UNTRUSTED_REASON}. ",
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

/// The JS CLI of the workspace at `root`.
pub fn find(root: &WorkspaceRoot) -> Result<PathBuf, Missing> {
    let dot_nx = root.path.join(".nx");
    let installation = dot_nx.join("installation");
    let mut refusal = None;
    if installation.exists() {
        match resolve_bin(&installation, root) {
            Ok(bin) if bin.starts_with(&installation) => {
                return wrapper_or(bin, &dot_nx, root);
            }
            Ok(bin) => return Ok(bin),
            Err(Missing::TrustedNx { entry, root }) => {
                refusal = Some(Missing::TrustedNx { entry, root });
            }
            Err(_) => {}
        }
    }

    resolve_bin(&root.path, root).map_err(|missing| match missing {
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
fn wrapper_or(bin: PathBuf, dot_nx: &Path, root: &WorkspaceRoot) -> Result<PathBuf, Missing> {
    let wrapper = dot_nx.join("nxw.js");
    if !wrapper.is_file() {
        return Ok(bin);
    }
    match root.untrusted_entry(&wrapper) {
        None => Ok(wrapper),
        Some(entry) => Err(Missing::TrustedNx {
            entry,
            root: root.path.clone(),
        }),
    }
}

/// Searches the `node_modules` directories Node would from `dir`.
fn resolve_bin(dir: &Path, root: &WorkspaceRoot) -> Result<PathBuf, Missing> {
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
        return match root.untrusted_entry(&node_modules) {
            None => Ok(bin),
            Some(entry) => Err(Missing::TrustedNx {
                entry,
                root: root.path.clone(),
            }),
        };
    }
    Err(Missing::Nx {
        root: root.path.clone(),
    })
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

    fn find_from(cwd: &Path, explicit_root: Option<&Path>) -> Result<PathBuf, Missing> {
        find(&WorkspaceRoot::find(cwd, explicit_root.map(Path::to_path_buf)).unwrap())
    }

    #[test]
    fn finds_the_root_install_from_a_nested_directory() {
        let temp = TempDir::new().unwrap();
        let ws = temp.path();
        write(ws, "nx.json");
        let bin = install_nx(ws);
        fs::create_dir_all(ws.join("libs/a")).unwrap();

        assert_eq!(find_from(&ws.join("libs/a"), None), Ok(bin));
    }

    #[test]
    fn prefers_the_nx_installation_directory() {
        let temp = TempDir::new().unwrap();
        let ws = temp.path();
        write(ws, "nx.json");
        install_nx(ws);
        let bin = install_nx(&ws.join(".nx/installation"));

        assert_eq!(find_from(ws, None), Ok(bin));
    }

    #[test]
    fn runs_the_wrapper_that_keeps_the_nx_installation_current() {
        let temp = TempDir::new().unwrap();
        let ws = temp.path();
        write(ws, "nx.json");
        let wrapper = write(ws, ".nx/nxw.js");
        let root_bin = install_nx(ws);
        fs::create_dir_all(ws.join(".nx/installation")).unwrap();
        assert_eq!(find_from(ws, None), Ok(root_bin));

        install_nx(&ws.join(".nx/installation"));
        assert_eq!(find_from(ws, None), Ok(wrapper));
    }

    #[test]
    fn says_yarn_pnp_is_not_supported() {
        for manifest in [".pnp.cjs", ".pnp.js"] {
            let temp = TempDir::new().unwrap();
            let ws = temp.path();
            write(ws, "nx.json");
            write(ws, manifest);

            let missing = find_from(ws, None).unwrap_err();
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

        assert_eq!(find_from(ws, None), Ok(bin));
    }

    #[test]
    fn finds_an_install_that_predates_the_dist_layout() {
        let temp = TempDir::new().unwrap();
        let ws = temp.path();
        write(ws, "nx.json");
        let bin = write(ws, "node_modules/nx/bin/nx.js");

        assert_eq!(find_from(ws, None), Ok(bin));
    }

    #[test]
    fn names_the_workspace_that_has_no_nx() {
        let temp = TempDir::new().unwrap();
        let ws = temp.path();
        write(ws, "nx.json");

        assert_eq!(
            find_from(ws, None),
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

            let missing = find_from(&ws, None).unwrap_err();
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
                find_from(&ws, Some(&ws)),
                Ok(installation.join("node_modules/nx/dist/bin/nx.js"))
            );
        }

        #[test]
        fn uses_the_root_install_when_it_refused_the_nx_installation() {
            let temp = TempDir::new().unwrap();
            let (ws, _) = untrusted_installation(&temp);
            let bin = install_nx(&ws);

            assert_eq!(find_from(&ws, None), Ok(bin));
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
                find_from(&ws, None),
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

            assert_eq!(find_from(&shared, None), Ok(bin));
        }
    }
}
