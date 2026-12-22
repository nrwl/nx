mod handoff;
mod local_nx;

use std::ffi::OsString;
use std::path::PathBuf;

use nx_core::daemon::server::{DaemonArgs, run};

const USAGE: &str = "Usage: nx daemon --workspace-root <dir> --workspace-data-directory <dir> \
--db-directory <dir> --nx-version <version> --node <path> --js-host <script> [--cache-directory <dir>] \
[--installed-nx-package-json <path>] [-- <node args>...]";

fn main() {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    if starts_daemon_server(&args) {
        let argv: Vec<String> = std::env::args().collect();
        match parse_daemon_args(&argv) {
            Ok(args) => std::process::exit(run(args)),
            Err(message) => {
                eprintln!("{message}\n{USAGE}");
                std::process::exit(1);
            }
        }
    }

    eprintln!("\n NX   {}\n", handoff::run(args));
    std::process::exit(1);
}

/// `nx daemon` is also a user command, which takes no `--workspace-root`.
fn starts_daemon_server(args: &[OsString]) -> bool {
    args.first().is_some_and(|command| command == "daemon")
        && args.iter().any(|arg| arg == "--workspace-root")
}

fn parse_daemon_args(argv: &[String]) -> Result<DaemonArgs, String> {
    let mut workspace_root = None;
    let mut workspace_data_directory = None;
    let mut db_directory = None;
    let mut cache_directory = None;
    let mut nx_version = None;
    let mut installed_nx_package_json = None;
    let mut node = None;
    let mut js_host_script = None;
    let mut node_args = Vec::new();

    let mut rest = argv.iter().skip(2);
    while let Some(flag) = rest.next() {
        if flag == "--" {
            node_args.extend(rest.by_ref().cloned());
            break;
        }
        let value = rest
            .next()
            .cloned()
            .ok_or_else(|| format!("{flag} needs a value"))?;
        match flag.as_str() {
            "--workspace-root" => workspace_root = Some(value),
            "--workspace-data-directory" => workspace_data_directory = Some(PathBuf::from(value)),
            "--db-directory" => db_directory = Some(PathBuf::from(value)),
            "--cache-directory" => cache_directory = Some(value),
            "--nx-version" => nx_version = Some(value),
            "--installed-nx-package-json" => installed_nx_package_json = Some(PathBuf::from(value)),
            "--node" => node = Some(PathBuf::from(value)),
            "--js-host" => js_host_script = Some(PathBuf::from(value)),
            other => return Err(format!("Unknown option {other}")),
        }
    }

    fn required<T>(value: Option<T>, flag: &str) -> Result<T, String> {
        value.ok_or_else(|| format!("{flag} is required"))
    }
    Ok(DaemonArgs {
        workspace_root: required(workspace_root, "--workspace-root")?,
        workspace_data_directory: required(workspace_data_directory, "--workspace-data-directory")?,
        db_directory: required(db_directory, "--db-directory")?,
        cache_directory,
        nx_version: required(nx_version, "--nx-version")?,
        installed_nx_package_json,
        node: required(node, "--node")?,
        node_args,
        js_host_script: required(js_host_script, "--js-host")?,
        relaunch: argv.to_vec(),
        graph_in_rust: std::env::var("NX_ISOLATE_PLUGINS").as_deref() != Ok("false"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(args: &[&str]) -> Vec<String> {
        ["nx", "daemon"]
            .iter()
            .chain(args)
            .map(|s| s.to_string())
            .collect()
    }

    #[test]
    fn reads_every_option_and_the_node_args() {
        let args = parse_daemon_args(&argv(&[
            "--workspace-root",
            "/ws",
            "--workspace-data-directory",
            "/ws/.nx/workspace-data",
            "--db-directory",
            "/home/.nx/ws/workspace-data",
            "--nx-version",
            "24.2.0",
            "--node",
            "/usr/bin/node",
            "--js-host",
            "/ws/node_modules/nx/src/daemon/server/js-host/start.js",
            "--",
            "--conditions",
            "development",
        ]))
        .unwrap();
        assert_eq!(args.workspace_root, "/ws");
        assert_eq!(
            args.db_directory,
            PathBuf::from("/home/.nx/ws/workspace-data")
        );
        assert_eq!(args.node_args, ["--conditions", "development"]);
        assert_eq!(args.cache_directory, None);
        assert_eq!(args.relaunch[1], "daemon");
    }

    #[test]
    fn only_the_daemon_client_starts_the_server() {
        let starts = |args: &[&str]| {
            starts_daemon_server(&args.iter().map(OsString::from).collect::<Vec<_>>())
        };

        assert!(starts(&["daemon", "--workspace-root", "/ws"]));
        assert!(!starts(&["daemon"]));
        assert!(!starts(&["daemon", "--stop"]));
        assert!(!starts(&["show", "projects"]));
    }

    #[test]
    fn a_missing_required_option_is_named() {
        let error = parse_daemon_args(&argv(&["--workspace-root", "/ws"])).unwrap_err();
        assert_eq!(error, "--workspace-data-directory is required");
    }
}
