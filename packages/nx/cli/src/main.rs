mod command_line;
mod handoff;
mod local_nx;

use std::ffi::OsString;

fn main() {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    if command_line::handles(&args) {
        std::process::exit(command_line::run());
    }

    eprintln!("\n NX   {}\n", handoff::run(args));
    std::process::exit(1);
}
