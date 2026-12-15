use super::process_killer::{ProcessKiller, ProcessSignal, normalize_signal};
use crate::pseudo_terminal::pseudo_terminal::{MasterArc, PtyHandles, PtyOutput};
use crate::tui::terminal_parser::TerminalParser;
use crossbeam_channel::Sender;
use crossbeam_channel::{Receiver, bounded, select};
use parking_lot::{Mutex, RwLock};
use std::io::Write;
use std::sync::Arc;
use tracing::warn;

pub enum ChildProcessMessage {
    Kill,
}

pub struct ChildProcess {
    parser: Arc<RwLock<TerminalParser>>,
    pid: i32,
    process_killer: ProcessKiller,
    pub(crate) message_receiver: Receiver<PtyOutput>,
    pub(crate) wait_receiver: Receiver<String>,
    thread_handles: Vec<Sender<()>>,
    writer_arc: Arc<Mutex<Box<dyn Write + Send>>>,
    master_arc: MasterArc,
}

impl ChildProcess {
    pub fn new(
        parser: Arc<RwLock<TerminalParser>>,
        writer_arc: Arc<Mutex<Box<dyn Write + Send>>>,
        master_arc: MasterArc,
        pid: i32,
        process_killer: ProcessKiller,
        message_receiver: Receiver<PtyOutput>,
        exit_receiver: Receiver<String>,
    ) -> Self {
        Self {
            parser,
            writer_arc,
            master_arc,
            pid,
            process_killer,
            message_receiver,
            wait_receiver: exit_receiver,
            thread_handles: vec![],
        }
    }

    /// The pty handles, pid, output and exit message, for a Rust caller
    pub(crate) fn parts(&self) -> (PtyHandles, i32, Receiver<PtyOutput>, Receiver<String>) {
        (
            self.get_pty_handles(),
            self.pid,
            self.message_receiver.clone(),
            self.wait_receiver.clone(),
        )
    }

    pub fn get_pty_handles(&self) -> PtyHandles {
        (
            self.parser.clone(),
            self.writer_arc.clone(),
            self.master_arc.clone(),
        )
    }

    pub fn get_pid(&self) -> i32 {
        self.pid
    }

    pub fn kill(&self, signal: Option<ProcessSignal>) {
        let signal_str = normalize_signal(signal.as_ref());
        self.process_killer.kill(signal_str);
    }

    pub fn on_exit(&self, callback: impl FnOnce(String) + Send + 'static) {
        let wait = self.wait_receiver.clone();

        std::thread::spawn(move || {
            // we will only get one exit_code here, so we dont need to do a while loop
            if let Ok(exit_code) = wait.recv() {
                callback(exit_code);
            }
        });
    }

    pub fn on_output(&mut self, callback: impl Fn(String, bool) + Send + 'static) {
        let rx = self.message_receiver.clone();

        let (kill_tx, kill_rx) = bounded::<()>(1);

        std::thread::spawn(move || {
            loop {
                select! {
                    recv(kill_rx) -> _ => {
                        break;
                    },
                    recv(rx) -> msg => {
                        match msg {
                            Ok(output) => {
                                let (content, is_command_header) = match output {
                                    PtyOutput::CommandHeader(content) => (content, true),
                                    PtyOutput::Process(content) => (content, false),
                                };
                                // windows will add `ESC[6n` to the beginning of the output,
                                // we dont want to store this ANSI code in cache, because replays will cause issues
                                // remove it before sending it to js
                                #[cfg(windows)]
                                let content = content.replace("\x1B[6n", "");
                                callback(content, is_command_header);
                            },
                            Err(_) => {
                                break;
                            }
                        }
                    }
                }
            }
        });

        self.thread_handles.push(kill_tx);
    }

    pub fn cleanup(&mut self) {
        let handles = std::mem::take(&mut self.thread_handles);
        for handle in handles {
            if let Err(e) = handle.send(()) {
                warn!(error = ?e, "Failed to send kill signal to thread");
            }
        }
    }
}

impl Drop for ChildProcess {
    fn drop(&mut self) {
        self.cleanup();
    }
}
