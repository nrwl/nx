//! Replays the native calls JS's terminal life cycles make, from
//! fixtures/terminal-corpus.json, and expects the bytes the JS life cycles
//! they replace write. terminal-output-corpus.spec.ts keeps the corpus true.

use std::collections::BTreeMap;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use super::terminal::{Lines, capture};
use super::terminal_dynamic::NativeDynamicOutput;
use super::terminal_output::NativeTerminalOutput;
use super::terminal_tui_summary::NativeTuiSummary;

#[derive(Deserialize)]
struct Call {
    #[serde(default)]
    cls: String,
    op: String,
    args: Vec<Value>,
}

#[derive(Deserialize)]
struct Case {
    calls: Vec<Call>,
    js: Vec<(String, String)>,
}

enum Renderer {
    Static(Box<NativeTerminalOutput>),
    Dynamic(NativeDynamicOutput),
    Tui(Box<NativeTuiSummary>),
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
                "startCommand" => r.start_command(self.arg(0), self.arg(1)),
                "endCommand" => r.end_command(self.arg(0), self.arg(1)),
                "endTasks" => r.end_tasks(self.arg(0)),
                "printTaskTerminalOutput" => {
                    r.print_task_terminal_output(self.arg(0), self.arg(1), self.arg(2))
                }
                "setCloudLink" => r.set_cloud_link(self.arg(0), self.arg(1)),
                "batchOutputAvailable" => r.batch_output_available(self.arg(0), self.arg(1)),
                _ => panic!("NativeTerminalOutput.{op}"),
            },
            Renderer::Dynamic(r) => match op {
                "startCommand" => {
                    r.start_command();
                }
                "endCommand" => r.end_command(),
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
                _ => panic!("NativeDynamicOutput.{op}"),
            },
            Renderer::Tui(r) => match op {
                "startTasks" => r.start_tasks(self.arg(0)),
                "appendTaskOutput" => r.append_task_output(self.arg(0), self.arg(1)),
                "printTaskTerminalOutput" => {
                    r.print_task_terminal_output(self.arg(0), self.arg(1), self.arg(2))
                }
                "setTaskStopped" => r.set_task_stopped(self.arg(0)),
                "setTaskSkipped" => r.set_task_skipped(self.arg(0)),
                "endTasks" => r.end_tasks(self.arg(0)),
                "batchOutputAvailable" => r.batch_output_available(self.arg(0), self.arg(1)),
                "endCommand" => r.end_command(),
                "printSummary" => r.print_summary(self.arg(0), self.arg(1)),
                _ => panic!("NativeTuiSummary.{op}"),
            },
        }
    }
}

/// What the terminal shows for `calls`, as `(stream, text)` runs
fn written(calls: &[Call]) -> Vec<(String, String)> {
    let new = &calls[0];
    assert_eq!(new.op, "new");
    let mut renderer = match new.cls.as_str() {
        "NativeTerminalOutput" => {
            Renderer::Static(Box::new(NativeTerminalOutput::new(new.arg(0)).unwrap()))
        }
        "NativeDynamicOutput" => Renderer::Dynamic(NativeDynamicOutput::new(new.arg(0))),
        "NativeTuiSummary" => Renderer::Tui(Box::new(NativeTuiSummary::new(new.arg(0)))),
        cls => panic!("{cls}"),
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
        serde_json::from_str(include_str!("fixtures/terminal-corpus.json")).unwrap();
    let mut failed = vec![];
    for (variant, cases) in &corpus {
        for (name, case) in cases {
            if written(&case.calls) != case.js {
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
