//! The commands this binary runs itself, one module each. The JS CLI runs the rest.

mod daemon_server;

use std::ffi::OsString;

use clap::{CommandFactory, Parser, Subcommand};
use nx_core::daemon::server::COMMAND as DAEMON_SERVER;

#[derive(Parser)]
#[command(name = "nx", bin_name = "nx")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    #[command(name = DAEMON_SERVER, hide = true)]
    DaemonServer(daemon_server::Options),
}

pub fn handles(args: &[OsString]) -> bool {
    args.first()
        .is_some_and(|command| Cli::command().find_subcommand(command).is_some())
}

/// Runs the command and returns its exit code.
pub fn run() -> i32 {
    match Cli::parse().command {
        Command::DaemonServer(options) => daemon_server::run(options),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_commands_are_valid() {
        Cli::command().debug_assert();
    }

    #[test]
    fn handles_only_its_own_commands() {
        let handles = |args: &[&str]| handles(&args.iter().map(OsString::from).collect::<Vec<_>>());

        assert!(handles(&["_daemon"]));
        for args in [
            &[][..],
            &["daemon", "--workspace-root", "/ws"],
            &["show", "_daemon"],
            &["help"],
            &["--help"],
            &["--version"],
        ] {
            assert!(!handles(args), "{args:?}");
        }
    }
}
