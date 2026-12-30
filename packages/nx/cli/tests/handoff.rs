use std::fs;
use std::path::Path;
use std::process::{Command, Output};

use tempfile::TempDir;

fn workspace(nx_js: &str) -> TempDir {
    let temp = TempDir::new().unwrap();
    let bin = temp.path().join("node_modules/nx/dist/bin");
    fs::create_dir_all(&bin).unwrap();
    fs::write(temp.path().join("nx.json"), "{}").unwrap();
    fs::write(bin.join("nx.js"), nx_js).unwrap();
    temp
}

fn nx(cwd: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_nx"));
    command
        .current_dir(cwd)
        .env_remove("NX_WORKSPACE_ROOT_PATH")
        .env_remove("NX_NODE_BIN")
        .env_remove("NODE_OPTIONS");
    command
}

fn stdout(output: &Output) -> &str {
    std::str::from_utf8(&output.stdout).unwrap()
}

#[test]
fn passes_argv_env_and_the_exit_code_through() {
    let ws = workspace(
        "console.log(JSON.stringify([process.argv.slice(2), process.env.HANDOFF_TEST])); process.exit(42);",
    );

    let output = nx(ws.path())
        .args(["show", "projects", "--sep", "a b", "", "*"])
        .env("HANDOFF_TEST", "kept")
        .output()
        .unwrap();

    assert_eq!(
        stdout(&output).trim(),
        r#"[["show","projects","--sep","a b","","*"],"kept"]"#
    );
    assert_eq!(output.status.code(), Some(42));
}

#[test]
fn hands_over_version_and_the_daemon_command() {
    let ws = workspace("console.log(process.argv.slice(2).join(' '))");

    for args in [&["--version"][..], &["daemon", "--workspace-root", "/ws"]] {
        let output = nx(ws.path()).args(args).output().unwrap();
        assert_eq!(stdout(&output).trim(), args.join(" "));
    }
}

#[test]
fn keeps_the_daemon_server_command() {
    let ws = workspace("console.log('handed over')");

    let output = nx(ws.path()).arg("_daemon").output().unwrap();

    assert_eq!(stdout(&output), "");
    assert_eq!(output.status.code(), Some(2));
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("Usage: nx _daemon --workspace-root <DIR>"),
        "{stderr}"
    );
}

#[test]
fn says_when_node_is_missing() {
    let ws = workspace("");

    let output = nx(ws.path()).env("PATH", ws.path()).output().unwrap();

    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stderr).contains("needs Node.js"));
}

#[cfg(unix)]
#[test]
fn runs_the_node_that_nx_node_bin_names() {
    use std::os::unix::fs::PermissionsExt;

    let ws = workspace("console.log('from the PATH')");
    let node = ws.path().join("my-node");
    fs::write(&node, "#!/bin/sh\necho \"my-node $2\"\n").unwrap();
    fs::set_permissions(&node, fs::Permissions::from_mode(0o755)).unwrap();

    for (value, expected) in [
        (node.as_os_str(), "my-node show"),
        ("".as_ref(), "from the PATH"),
    ] {
        let output = nx(ws.path())
            .arg("show")
            .env("NX_NODE_BIN", value)
            .output()
            .unwrap();
        assert_eq!(stdout(&output).trim(), expected);
    }
}

#[test]
fn names_nx_node_bin_when_it_cannot_start() {
    let ws = workspace("");

    let output = nx(ws.path())
        .env("NX_NODE_BIN", ws.path().join("missing"))
        .output()
        .unwrap();

    assert_eq!(output.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("missing\", which NX_NODE_BIN names"),
        "{stderr}"
    );
}

#[cfg(unix)]
#[test]
fn a_signal_reaches_the_js_cli_once() {
    use nix::sys::signal::{Signal, killpg};
    use nix::unistd::Pid;
    use std::io::{BufRead, BufReader, Read};
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;

    let ws = workspace(
        "let n = 0;
         process.on('SIGINT', () => { n++; setTimeout(() => { console.log(String(n)); process.exit(130); }, 200); });
         setInterval(() => {}, 1000);
         console.log('ready');",
    );
    let mut child = nx(ws.path())
        .stdout(Stdio::piped())
        .process_group(0)
        .spawn()
        .unwrap();
    let mut out = BufReader::new(child.stdout.take().unwrap());
    let mut ready = String::new();
    out.read_line(&mut ready).unwrap();
    assert_eq!(ready.trim(), "ready");

    // Ctrl+C in a terminal signals the whole group.
    killpg(Pid::from_raw(child.id() as i32), Signal::SIGINT).unwrap();

    let mut count = String::new();
    out.read_to_string(&mut count).unwrap();
    assert_eq!(count.trim(), "1");
    assert_eq!(child.wait().unwrap().code(), Some(130));
}
