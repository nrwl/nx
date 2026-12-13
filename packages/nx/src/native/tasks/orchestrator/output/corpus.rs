//! Replays the native calls JS's terminal life cycles make, from
//! fixtures/terminal-corpus.json, and expects the bytes the JS life cycles
//! they replace write. terminal-output-corpus.spec.ts keeps the corpus true.

use std::collections::BTreeMap;

use napi::bindgen_prelude::Either3;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use super::super::napi::build_output;
use super::dynamic::DynamicOutput;
use super::static_output::TerminalOutput;
use super::test_colors;
use super::tui_summary::TuiSummary;
use crate::native::terminal::{Lines, capture};
use crate::native::tui::components::tasks_list::TaskStatus as TuiTaskStatus;

#[derive(Deserialize)]
struct Call {
    op: String,
    args: Vec<Value>,
}

#[derive(Deserialize)]
struct Case {
    calls: Vec<Call>,
    js: Vec<(String, String)>,
}

enum Renderer {
    Static(Box<TerminalOutput>),
    Dynamic(DynamicOutput),
    Tui(Box<TuiSummary>),
}

impl Call {
    fn arg<T: DeserializeOwned>(&self, i: usize) -> T {
        let value = self.args.get(i).cloned().unwrap_or(Value::Null);
        serde_json::from_value(value).unwrap_or_else(|e| panic!("{} arg {i}: {e}", self.op))
    }

    fn replay(&self, renderer: &mut Renderer) {
        let op = self.op.as_str();
        match renderer {
            Renderer::Static(r) => match op {
                "writeStart" => r.write_start(self.arg(0)),
                "writeEnd" => r.write_end(self.arg(0)),
                "endTasks" => r.end_tasks(self.arg(0)),
                "printTaskTerminalOutput" => {
                    r.print_task_terminal_output(self.arg(0), self.arg(1), self.arg(2))
                }
                "setCloudLink" => r.set_cloud_link(self.arg(0), self.arg(1)),
                "batchOutputAvailable" => r.batch_output_available(self.arg(0), self.arg(1)),
                _ => panic!("TerminalOutput.{op}"),
            },
            Renderer::Dynamic(r) => match op {
                "writeStart" => {
                    r.write_start();
                }
                "startClock" => r.start_clock(),
                "writeEnd" => r.write_end(),
                "startTasks" => r.start_tasks(self.arg(0)),
                "printTaskTerminalOutput" => {
                    r.print_task_terminal_output(self.arg(0), self.arg(1), self.arg(2))
                }
                "endTasks" => r.end_tasks(self.arg(0)),
                "setColumns" => r.set_columns(self.arg(0)),
                "stop" => r.stop(),
                "stopBySignal" => r.stop_by_signal(),
                // The ticker's 100ms, which JS's corpus fires by hand
                "tick" => {
                    r.lock().render_tick();
                }
                _ => panic!("DynamicOutput.{op}"),
            },
            Renderer::Tui(r) => match op {
                "startTasks" => r.start_tasks(self.arg(0)),
                "appendTaskOutput" => r.append_task_output(self.arg(0), self.arg(1)),
                "printTaskTerminalOutput" => {
                    r.print_task_terminal_output(self.arg(0), self.arg(1), self.arg(2))
                }
                // JS sends the napi enum's number
                "setTaskStatus" => r.set_task_status(
                    self.arg(0),
                    match self.arg::<u32>(1) {
                        2 => TuiTaskStatus::Skipped,
                        9 => TuiTaskStatus::Stopped,
                        _ => TuiTaskStatus::InProgress,
                    },
                ),
                "endTasks" => r.end_tasks(self.arg(0)),
                "batchOutputAvailable" => r.batch_output_available(self.arg(0), self.arg(1)),
                "endCommand" => r.end_command(),
                "printSummary" => r.print_summary(self.arg(0), self.arg(1)),
                _ => panic!("TuiSummary.{op}"),
            },
        }
    }
}

/// What the terminal shows for `calls`, as `(stream, text)` runs
fn written(calls: &[Call]) -> Vec<(String, String)> {
    let new = &calls[0];
    assert_eq!(new.op, "createOutput");
    let mut renderer = match build_output(new.arg(0), new.arg(1)).unwrap() {
        Either3::A(output) => Renderer::Static(Box::new(output)),
        Either3::B(output) => Renderer::Dynamic(output),
        Either3::C(output) => Renderer::Tui(Box::new(output)),
    };
    let pieces = capture::sent(|| {
        for call in &calls[1..] {
            call.replay(&mut renderer);
        }
    });
    let mut lines = Lines::default();
    let mut runs: Vec<(String, String)> = vec![];
    for (text, stderr) in pieces.into_iter().filter_map(|p| lines.resolve(p)) {
        let stream = if stderr { "err" } else { "out" };
        let text = String::from_utf8(text).unwrap();
        match runs.last_mut() {
            Some((last, run)) if last == stream => run.push_str(&text),
            _ => runs.push((stream.into(), text)),
        }
    }
    let times = regex::Regex::new(r"\((\d+(ns|μs|ms|s|m|h))?\)").unwrap();
    runs.into_iter()
        .map(|(stream, text)| (stream, times.replace_all(&text, "(T)").into_owned()))
        .collect()
}

#[test]
fn writes_what_the_js_life_cycles_write() {
    let corpus: BTreeMap<String, BTreeMap<String, Case>> =
        serde_json::from_str(include_str!("../fixtures/terminal-corpus.json")).unwrap();
    let mut failed = vec![];
    test_colors::on();
    // `colored` writes other bytes than picocolors for the same look
    let seen = |runs: &[(String, String)]| {
        runs.iter()
            .map(|(stream, text)| (stream.clone(), test_colors::strip(text)))
            .collect::<Vec<_>>()
    };
    let colored = |runs: &[(String, String)]| runs.iter().any(|(_, text)| text.contains('\x1b'));
    for (variant, cases) in &corpus {
        for (name, case) in cases {
            let rust = written(&case.calls);
            if seen(&rust) != seen(&case.js) || colored(&rust) != colored(&case.js) {
                failed.push(format!("{variant} {name}"));
            }
        }
    }
    let first = failed.first().map(|f| {
        let (variant, name) = f.split_once(' ').unwrap();
        let case = &corpus[variant][name];
        format!("\njs:   {:?}\nrust: {:?}", case.js, written(&case.calls))
    });
    assert!(
        failed.is_empty(),
        "{failed:#?}{}",
        first.unwrap_or_default()
    );
}
