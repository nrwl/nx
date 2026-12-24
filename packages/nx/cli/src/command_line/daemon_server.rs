use std::path::PathBuf;

use clap::Args;
use nx_core::daemon::server::{self, DaemonArgs};

/// Runs the Nx daemon server. Nx starts it by itself, and `nx daemon` manages it.
#[derive(Args)]
pub struct Options {
    /// The workspace to serve
    #[arg(long, value_name = "DIR")]
    workspace_root: String,

    /// Where the workspace keeps its cached data
    #[arg(long, value_name = "DIR")]
    workspace_data_directory: PathBuf,

    /// Where the workspace database is
    #[arg(long, value_name = "DIR")]
    db_directory: PathBuf,

    /// Where task results are cached
    #[arg(long, value_name = "DIR")]
    cache_directory: Option<String>,

    /// The version of nx that starts the daemon
    #[arg(long, value_name = "VERSION")]
    nx_version: String,

    /// The package.json of the installed nx. The daemon stops when its version changes
    #[arg(long, value_name = "FILE")]
    installed_nx_package_json: Option<PathBuf>,

    /// The node that runs the JS host
    #[arg(long, value_name = "FILE")]
    node: PathBuf,

    /// The script the JS host runs
    #[arg(long, value_name = "FILE")]
    js_host: PathBuf,

    /// Arguments for node
    #[arg(last = true)]
    node_args: Vec<String>,
}

pub fn run(options: Options) -> i32 {
    server::run(options.into_daemon_args(std::env::args().collect()))
}

impl Options {
    fn into_daemon_args(self, relaunch: Vec<String>) -> DaemonArgs {
        DaemonArgs {
            workspace_root: self.workspace_root,
            workspace_data_directory: self.workspace_data_directory,
            db_directory: self.db_directory,
            cache_directory: self.cache_directory,
            nx_version: self.nx_version,
            installed_nx_package_json: self.installed_nx_package_json,
            node: self.node,
            node_args: self.node_args,
            js_host_script: self.js_host,
            relaunch,
            graph_in_rust: std::env::var("NX_ISOLATE_PLUGINS").as_deref() != Ok("false"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::command_line::{Cli, Command};
    use clap::Parser;

    const REQUIRED: [&str; 12] = [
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
    ];

    fn parse(args: &[&str]) -> DaemonArgs {
        let argv: Vec<String> = ["nx", server::COMMAND]
            .iter()
            .chain(args)
            .map(|s| s.to_string())
            .collect();
        let Command::DaemonServer(options) = Cli::try_parse_from(&argv).unwrap().command;
        options.into_daemon_args(argv)
    }

    #[test]
    fn reads_every_option_and_the_node_args() {
        let args = parse(
            &[
                &REQUIRED[..],
                &["--cache-directory", "/ws/.nx/cache"],
                &["--installed-nx-package-json", "/ws/nx/package.json"],
                &["--", "--conditions", "development"],
            ]
            .concat(),
        );
        assert_eq!(args.workspace_root, "/ws");
        assert_eq!(
            args.workspace_data_directory,
            PathBuf::from("/ws/.nx/workspace-data")
        );
        assert_eq!(
            args.db_directory,
            PathBuf::from("/home/.nx/ws/workspace-data")
        );
        assert_eq!(args.nx_version, "24.2.0");
        assert_eq!(args.node, PathBuf::from("/usr/bin/node"));
        assert_eq!(
            args.js_host_script,
            PathBuf::from("/ws/node_modules/nx/src/daemon/server/js-host/start.js")
        );
        assert_eq!(args.cache_directory.as_deref(), Some("/ws/.nx/cache"));
        assert_eq!(
            args.installed_nx_package_json,
            Some(PathBuf::from("/ws/nx/package.json"))
        );
        assert_eq!(args.node_args, ["--conditions", "development"]);
        assert_eq!(args.relaunch[..2], ["nx", server::COMMAND]);
        assert_eq!(args.relaunch.last().unwrap(), "development");
    }

    #[test]
    fn the_optional_options_can_be_left_out() {
        let args = parse(&[&REQUIRED[..], &["--"]].concat());
        assert_eq!(args.cache_directory, None);
        assert_eq!(args.installed_nx_package_json, None);
        assert!(args.node_args.is_empty());
    }
}
