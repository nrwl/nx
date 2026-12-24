//! Servers another nx process runs, and the rows that say so

use super::*;

#[test]
fn rust_reads_the_ready_when_of_a_server_another_process_runs() {
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        running_tasks: RefCell::new(Some(Box::new(ServeElsewhere(TaskReadiness::Ready)))),
        ..planned_server(workspace.path(), json!({ "port": 4999 }), SERVING)
    };
    let host = run_server(host, async |host, _| {
        logged_message(host, WAITING_ELSEWHERE).await
    });
    assert_eq!(
        calls_of(&host, "setTaskReadiness"),
        [json!({ "taskId": "serve", "status": 1 })]
    );
}

#[test]
fn a_waited_server_another_process_runs_times_out_while_its_row_is_not_ready() {
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        running_tasks: RefCell::new(Some(Box::new(ServeElsewhere(TaskReadiness::Pending)))),
        waited_producers: HashSet::from(["serve".to_string()]),
        ..planned_server(
            workspace.path(),
            json!({ "port": 4999, "timeout": 300 }),
            SERVING,
        )
    };
    let host = run_server(host, async |_, _| {});
    let failure = ready_when::timeout_message("serve", 300, "port 4999");
    assert_eq!(errors_logged(&host), [failure.as_str()]);
    let [ended] = calls_of(&host, "endTasks").try_into().unwrap();
    assert_eq!(ended["results"][0]["terminalOutput"], failure);
}

#[test]
fn a_waited_server_another_process_runs_fails_on_an_invalid_ready_when() {
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        running_tasks: RefCell::new(Some(Box::new(ServeElsewhere(TaskReadiness::Ready)))),
        waited_producers: HashSet::from(["serve".to_string()]),
        ..planned_server(
            workspace.path(),
            json!({ "url": "{options.nope}" }),
            SERVING,
        )
    };
    let host = run_server(host, async |_, _| {});
    let [printed] = calls_of(&host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    assert_eq!(
        printed["terminalOutput"],
        "Task \"serve\" has an invalid \"readyWhen\": \"{options.nope}\" has no value."
    );
}

#[test]
fn a_server_another_process_runs_exits_once_its_row_is_gone() {
    let workspace = tempfile::tempdir().unwrap();
    let running = Rc::new(Cell::new(true));
    let (host, o) = orchestrator_with(
        served_elsewhere(workspace.path(), &running),
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
        // So the run ends only with its exit
        |config, _| {
            config.initiating_task_ids.insert("serve".into());
        },
    );
    block_on(async {
        o.init().await.unwrap();
        let gone = async {
            logged_message(&host, WAITING_ELSEWHERE).await;
            // Past a few polls that find its row
            tokio::time::sleep(Duration::from_millis(350)).await;
            assert!(!host.log.borrow().contains(&"endTasks serve".to_string()));
            running.set(false);
        };
        let run = tokio::time::timeout(Duration::from_secs(5), o.run_loops(1, 1));
        let (ran, ()) = tokio::join!(run, gone);
        ran.expect("the run never saw serve exit").unwrap();
    });
    position(&host.log.borrow(), "endTasks serve");
}

#[test]
fn a_server_another_process_runs_is_still_heard_ending_after_dispose() {
    let workspace = tempfile::tempdir().unwrap();
    let running = Rc::new(Cell::new(true));
    let (host, o) = orchestrator_with(
        served_elsewhere(workspace.path(), &running),
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
        |_, _| {},
    );
    // The thread's runtime ends once `serve_jobs` returns
    block_on(async {
        o.init().await.unwrap();
        let serve = o.task_idx("serve").unwrap();
        let start = o
            .start_continuous_task(serve, 0, js_handle(&host, "serve"))
            .await
            .unwrap();
        assert!(matches!(
            start,
            crate::native::tasks::orchestrator::StartOutcome::Shared
        ));
        let (jobs, rx) = tokio::sync::mpsc::unbounded_channel();
        // `dispose()`
        drop(jobs);
        let gone = async {
            logged_message(&host, WAITING_ELSEWHERE).await;
            running.set(false);
        };
        let served = tokio::time::timeout(
            Duration::from_secs(5),
            crate::native::tasks::orchestrator::napi::serve_jobs(Rc::clone(&o), rx),
        );
        let (served, ()) = tokio::join!(served, gone);
        served.expect("the thread outlived the watch");
    });
    position(&host.log.borrow(), "endTasks serve");
}

#[test]
fn a_watch_that_cannot_read_the_rows_warns_once_and_keeps_polling() {
    let workspace = tempfile::tempdir().unwrap();
    // Running at start, then failed reads until the row is gone
    let reads = Rc::new(RefCell::new([true].into_iter().collect()));
    let (_host, o) = orchestrator_with(
        FakeHost {
            running_tasks: RefCell::new(Some(Box::new(ServeElsewhereReads(Rc::clone(&reads))))),
            ..planned_server(workspace.path(), json!({ "port": 4999 }), SERVING)
        },
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
        |config, _| {
            config.initiating_task_ids.insert("serve".into());
        },
    );
    let traced = Traced::default();
    let _guard = traced.capture();
    let failed = || {
        traced
            .messages()
            .iter()
            .any(|e| e == "Failed to watch serve: database is locked")
    };
    block_on(async {
        o.init().await.unwrap();
        let run = tokio::time::timeout(Duration::from_secs(5), o.run_loops(1, 1));
        let recovered = async {
            let warned = async {
                while !failed() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            };
            tokio::time::timeout(Duration::from_secs(5), warned)
                .await
                .expect("the watch warned");
            tokio::time::sleep(Duration::from_millis(250)).await;
            reads.borrow_mut().push_back(false);
        };
        let (ran, ()) = tokio::join!(run, recovered);
        ran.expect("the watch stopped at the error").unwrap();
    });
    let warnings = traced
        .messages()
        .iter()
        .filter(|e| e.starts_with("Failed to watch"))
        .count();
    assert_eq!(warnings, 1);
}

#[test]
fn cleanup_detaches_from_a_server_another_process_runs() {
    let workspace = tempfile::tempdir().unwrap();
    let polls = Rc::new(Cell::new(0));
    let host = FakeHost {
        running_tasks: RefCell::new(Some(Box::new(ServeElsewhereWhile(
            Rc::new(Cell::new(true)),
            Rc::clone(&polls),
        )))),
        ..planned_server(workspace.path(), json!({ "port": 4999 }), SERVING)
    };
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
        logged_message(&host, WAITING_ELSEWHERE).await;
        o.request_stop();
        o.cleanup().await.unwrap();
        // Its rows are no longer read
        let read = polls.get();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(polls.get(), read);
    });
}

#[test]
fn a_handle_to_a_server_elsewhere_is_watched_here_until_it_detaches() {
    let workspace = tempfile::tempdir().unwrap();
    let polls = Rc::new(Cell::new(0));
    let host = FakeHost {
        running_tasks: RefCell::new(Some(Box::new(ServeElsewhereWhile(
            Rc::new(Cell::new(true)),
            Rc::clone(&polls),
        )))),
        ..planned_server(workspace.path(), json!({ "port": 4999 }), SERVING)
    };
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
        let start = o
            .start_continuous_task(serve, 0, js_handle(&host, "serve"))
            .await
            .unwrap();
        assert!(matches!(
            start,
            crate::native::tasks::orchestrator::StartOutcome::Shared
        ));
        logged_message(&host, WAITING_ELSEWHERE).await;
        o.kill_continuous_task(serve, None).await;
        let exit = o.continuous_task_exit_handled(serve);
        tokio::time::timeout(Duration::from_secs(5), exit)
            .await
            .expect("its detach was never handled");
        // Its rows are no longer read
        let read = polls.get();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(polls.get(), read);
    });
}

#[test]
fn a_server_holds_its_row_until_it_stops() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("rows.db");
    let open = || {
        RunningTasksService::new(&External::new(Arc::new(Mutex::new(
            initialize_db(&path).unwrap(),
        ))))
        .unwrap()
    };
    let elsewhere = open();
    let id = "serve-ready-on-start".to_string();
    let host = FakeHost {
        running_tasks: RefCell::new(Some(Box::new(RefCell::new(open())))),
        ..Default::default()
    };
    let (_host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[(&id, NONE), ("app", &["~serve-ready-on-start"])],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.run_loops(1, 1).await.unwrap();
        assert_eq!(
            elsewhere.get_running_tasks(vec![id.clone()]).unwrap(),
            std::slice::from_ref(&id)
        );
        assert_eq!(
            elsewhere.get_task_readiness(id.clone()).unwrap(),
            Some(TaskReadiness::Ready)
        );
        o.request_stop();
        o.cleanup().await.unwrap();
        let runs: Vec<_> = o.continuous.runs();
        futures::future::join_all(runs).await;
    });
    assert_eq!(
        elsewhere.get_running_tasks(vec![id.clone()]).unwrap(),
        Vec::<String>::new()
    );
    assert_eq!(elsewhere.get_task_readiness(id).unwrap(), None);
}

/// Pending for as many reads as it holds, then ready
struct ReadyAfter(Cell<usize>);

impl RunningTasksTable for ReadyAfter {
    fn running(&self, _: &[String]) -> anyhow::Result<Vec<String>> {
        Ok(vec![])
    }
    fn claim(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn release(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn readiness(&self, _: &str) -> anyhow::Result<Option<TaskReadiness>> {
        let left = self.0.get();
        self.0.set(left.saturating_sub(1));
        Ok(Some(if left == 0 {
            TaskReadiness::Ready
        } else {
            TaskReadiness::Pending
        }))
    }
    fn publish(&self, _: &str, _: TaskReadiness, _: Option<&str>) -> anyhow::Result<()> {
        Ok(())
    }
    fn ready_url(&self, _: &str) -> anyhow::Result<Option<String>> {
        Ok(None)
    }
}

#[test]
fn a_task_waiting_on_a_server_elsewhere_leaves_its_slot_to_others() {
    let schema: JsValue = serde_json::from_str(r#"{ "properties": {} }"#).unwrap();
    let json = json!({
        "overrides": {}, "configuration": "", "options": { "port": 4400 },
        "readyWhen": { "port": "{options.port}", "timeout": 5000 }, "runCommands": false,
        "schema": 0, "projectRoot": "", "projectName": "app", "relativeCwd": "",
    });
    let producer = ProducerReadyWhen {
        has_config: true,
        inputs: parse_inputs(&json.to_string(), &[Some(Arc::new(schema))]).map(Arc::new),
        error: None,
    };
    let host = FakeHost {
        running_tasks: RefCell::new(Some(Box::new(ReadyAfter(Cell::new(3))))),
        ready_producers: HashMap::from([("a".to_string(), vec!["app:serve".to_string()])]),
        probed_producers: HashMap::from([("a".to_string(), vec!["app:serve".to_string()])]),
        producer_ready_whens: HashMap::from([("app:serve".to_string(), producer)]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("b", NONE)],
        1,
        false,
    );
    let log = host.log.borrow();
    let started = |id: &str| {
        log.iter()
            .position(|l| *l == format!("startTasks {id}"))
            .unwrap_or_else(|| panic!("{id} never started: {log:#?}"))
    };
    // With one slot, `a` would have held it while it polled
    assert!(started("b") < started("a"), "{log:#?}");
    let results = post_run_results(&host);
    assert_eq!(results["a"].0["status"], "success");
    assert_eq!(results["b"].0["status"], "success");
}
