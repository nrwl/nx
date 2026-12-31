//! Continuous tasks: servers, readiness, handles and shared running tasks

use super::*;

mod checks;
mod handles;
mod log_checks;
mod servers;
mod shared_tasks;

/// The exits JS handles heard: `{ taskId, code, terminalOutput }`
fn handle_exits(host: &FakeHost) -> Vec<Value> {
    calls_of(host, "continuousOutput")
        .into_iter()
        .filter_map(|c| {
            let exit = c.get("exit")?;
            Some(json!({
                "taskId": c["taskId"],
                "code": exit["code"],
                "terminalOutput": exit["terminalOutput"],
            }))
        })
        .collect()
}

/// Runs `serve-ready-on-start`, needed by `app`, until the run ends or fails
fn run_ready_on_start_server(host: FakeHost) -> (Rc<FakeHost>, anyhow::Result<()>) {
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[
            ("serve-ready-on-start", NONE),
            ("app", &["~serve-ready-on-start"]),
        ],
        1,
        false,
    );
    let result = block_on(async {
        o.init().await.unwrap();
        let result = tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 1))
            .await
            .expect("the run finishes");
        match &result {
            Ok(()) => o.cleanup().await.unwrap(),
            // `run` fails without a cleanup, so the server's run must end itself
            Err(_) => {
                let runs: Vec<_> = o.continuous.runs();
                tokio::time::timeout(Duration::from_secs(3), futures::future::join_all(runs))
                    .await
                    .expect("its run ends");
            }
        }
        result
    });
    (host, result)
}

/// Runs `serve`, whose target's `readyWhen` is `ready_when`, under a
/// two-second task; then `during`, then a stop
fn run_probed_server(
    mut host: FakeHost,
    ready_when: Value,
    during: impl AsyncFnOnce(&Rc<FakeHost>, &Rc<Orchestrator>),
) -> Rc<FakeHost> {
    host.ready_whens = HashMap::from([("serve".to_string(), ready_when)]);
    run_server(host, during)
}

/// Runs `serve` under a two-second task; then `during`, then a stop
fn run_server(
    host: FakeHost,
    during: impl AsyncFnOnce(&Rc<FakeHost>, &Rc<Orchestrator>),
) -> Rc<FakeHost> {
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("serve", NONE), ("slowest", &["~serve"])],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.run_loops(1, 1).await.unwrap();
        during(&host, &o).await;
        o.request_stop();
        o.cleanup().await.unwrap();
    });
    host
}

/// `serve` printed nothing: its command never ran
fn assert_never_started(host: &FakeHost) {
    let calls = format!("{:?}", host.calls.borrow());
    assert!(!calls.contains("serving"), "{calls}");
}

/// `serve`, waited or not, whose producer may report a URL, and whose wait fails
fn waiting_on_a_url_producer(
    workspace: &std::path::Path,
    ready_when: Value,
    waited: bool,
) -> Rc<FakeHost> {
    let host = FakeHost {
        waited_producers: HashSet::from_iter(waited.then(|| "serve".to_string())),
        ready_producers: HashMap::from([("serve".to_string(), vec!["elsewhere".to_string()])]),
        ready_url_producers: HashSet::from(["elsewhere".to_string()]),
        producer_ready_whens: unread_producer("elsewhere", "The wait was reached."),
        ..planned_server(workspace, ready_when, SERVING)
    };
    run_server(host, async |_, _| {})
}

/// `serve` failed as Rust cannot run it as JS would, without asking JS
fn assert_cannot_run(host: &FakeHost, reason: &str) {
    let [printed] = calls_of(host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    assert_eq!(
        printed["terminalOutput"],
        cannot_run_message("serve", reason)
    );
}

/// `serve` alone in the graph, so it is the last task and gets a pty
fn run_server_on_pty(host: FakeHost) -> Rc<FakeHost> {
    let _real_pty = crate::native::pseudo_terminal::pseudo_terminal::lock_real_pty();
    let (host, o) = orchestrator_with(
        host,
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
        |config, _| config.pty_supported = true,
    );
    block_on(async {
        o.init().await.unwrap();
        o.run_loops(1, 1).await.unwrap();
        logged(&host, "publishReadiness serve").await;
        o.request_stop();
        o.cleanup().await.unwrap();
    });
    host
}

/// Runs `serve` alone as the initiating task, so the run lasts until it
/// exits, with `during` alongside
fn run_initiating_server(
    host: FakeHost,
    pty: bool,
    during: impl AsyncFnOnce(&Rc<FakeHost>, &Rc<Orchestrator>),
) -> Rc<FakeHost> {
    let _real_pty = pty.then(crate::native::pseudo_terminal::pseudo_terminal::lock_real_pty);
    let (host, o) = orchestrator_with(
        host,
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
        |config, _| {
            config.initiating_task_ids.insert("serve".into());
            config.pty_supported = pty;
        },
    );
    block_on(async {
        o.init().await.unwrap();
        let run = tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 1));
        let (ran, ()) = tokio::join!(run, during(&host, &o));
        ran.unwrap_or_else(|_| panic!("{:#?}", host.log.borrow()))
            .unwrap();
        o.request_stop();
        o.cleanup().await.unwrap();
    });
    host
}

/// Starts `serve` for a JS handle, as `startContinuousTask` does, runs
/// `during`, then waits until its exit is handled
fn run_handled_server(
    host: FakeHost,
    during: impl AsyncFnOnce(&Rc<FakeHost>, &Rc<Orchestrator>, TaskIdx),
) -> Rc<FakeHost> {
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        let serve = o.task_idx("serve").unwrap();
        // As `runContinuousTasks` does first
        o.processor.process_tasks(&[serve]);
        o.start_continuous_task(serve, 0, js_handle(&host, "serve"))
            .await
            .unwrap();
        during(&host, &o, serve).await;
        let exit = o.continuous_task_exit_handled(serve);
        tokio::time::timeout(Duration::from_secs(10), exit)
            .await
            .unwrap_or_else(|_| panic!("{:#?}", host.log.borrow()));
    });
    host
}

fn output_chunks(host: &FakeHost) -> Vec<(String, bool)> {
    calls_of(host, "continuousOutput")
        .iter()
        .filter(|c| c.get("exit").is_none())
        .map(|c| {
            assert_eq!(c["taskId"], "serve");
            (
                c["output"].as_str().unwrap().to_string(),
                c["isCommandHeader"] == true,
            )
        })
        .collect()
}

/// Stops on the server's logged command, which lands just before its probe
/// spawns. `in_flight` stops at the next yield instead, once the probe is
/// registered but before it first polls.
fn stop_a_server_around_its_probe(in_flight: bool) {
    let workspace = tempfile::tempdir().unwrap();
    let mut host = planned_server(workspace.path(), json!({ "port": 4999 }), SERVING);
    let id = "serve-streamed-here".to_string();
    host.run_commands_options = HashMap::from([(
        id.clone(),
        format!(r#"{{ "overrides": {{ "__overrides_unparsed__": [] }}, "options": {SERVING} }}"#),
    )]);
    let inputs = host.ready_when_inputs.remove("serve").unwrap();
    host.ready_when_inputs.insert(id.clone(), inputs);
    let stop = ChunkHook::default();
    host.chunk_hook = Some(("nx run serve-streamed-here", Rc::clone(&stop)));
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("serve-streamed-here", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        let cleanup = Rc::new(RefCell::new(None));
        let stopping = Rc::clone(&o);
        let spawned = Rc::clone(&cleanup);
        *stop.borrow_mut() = Some(Box::new(move || {
            if in_flight {
                let this = Rc::clone(&stopping);
                *spawned.borrow_mut() = Some(stopping.background.spawn(async move {
                    this.request_stop();
                    this.cleanup().await.unwrap();
                }));
            } else {
                stopping.request_stop();
            }
        }));
        let this = Rc::clone(&o);
        // As napi's `run` cleans up on a stop while the loops still run
        let loops = o
            .background
            .spawn(async move { this.run_loops(1, 1).await });
        logged(&host, "writeTaskOutput ").await;
        let spawned = cleanup.borrow_mut().take();
        match spawned {
            Some(cleanup) => cleanup.await.unwrap(),
            None => o.cleanup().await.unwrap(),
        }
        let _ = loops.await;
    });
    let log = host.log.borrow();
    assert!(!log.contains(&format!("setTaskReadiness {id}")), "{log:#?}");
}

const WAITING_ELSEWHERE: &str = "Waiting for serve in another nx process";

async fn logged_message(host: &FakeHost, message: &str) {
    let found = tokio::time::timeout(Duration::from_secs(5), async {
        while !calls_of(host, "log")
            .iter()
            .any(|c| c["message"] == message)
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    assert!(
        found.is_ok(),
        "no \"{message}\" in {:#?}",
        host.calls.borrow()
    );
}

/// Rows where another process runs `serve` while the flag is set, and how
/// many times they were read
struct ServeElsewhereWhile(Rc<Cell<bool>>, Rc<Cell<usize>>);

impl RunningTasksTable for ServeElsewhereWhile {
    fn running(&self, ids: &[String]) -> anyhow::Result<Vec<String>> {
        self.1.set(self.1.get() + 1);
        let running = self.0.get();
        Ok(ids
            .iter()
            .filter(|id| running && *id == "serve")
            .cloned()
            .collect())
    }
    fn claim(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn release(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn readiness(&self, _: &str) -> anyhow::Result<Option<TaskReadiness>> {
        Ok(Some(TaskReadiness::Ready))
    }
    fn publish(&self, _: &str, _: TaskReadiness, _: Option<&str>) -> anyhow::Result<()> {
        Ok(())
    }
    fn ready_url(&self, _: &str) -> anyhow::Result<Option<String>> {
        Ok(None)
    }
}

fn served_elsewhere(workspace: &std::path::Path, running: &Rc<Cell<bool>>) -> FakeHost {
    FakeHost {
        running_tasks: RefCell::new(Some(Box::new(ServeElsewhereWhile(
            Rc::clone(running),
            Rc::default(),
        )))),
        ..planned_server(workspace, json!({ "port": 4999 }), SERVING)
    }
}

/// Rows in which another process runs `serve` while the next read says so;
/// a read past the queue fails
struct ServeElsewhereReads(Rc<RefCell<std::collections::VecDeque<bool>>>);

impl RunningTasksTable for ServeElsewhereReads {
    fn running(&self, ids: &[String]) -> anyhow::Result<Vec<String>> {
        match self.0.borrow_mut().pop_front() {
            Some(true) => Ok(ids.iter().filter(|id| *id == "serve").cloned().collect()),
            Some(false) => Ok(vec![]),
            None => anyhow::bail!("database is locked"),
        }
    }
    fn claim(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn release(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn readiness(&self, _: &str) -> anyhow::Result<Option<TaskReadiness>> {
        Ok(Some(TaskReadiness::Ready))
    }
    fn publish(&self, _: &str, _: TaskReadiness, _: Option<&str>) -> anyhow::Result<()> {
        Ok(())
    }
    fn ready_url(&self, _: &str) -> anyhow::Result<Option<String>> {
        Ok(None)
    }
}
