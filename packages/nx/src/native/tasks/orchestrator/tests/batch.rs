//! Batch workers and their output

use super::*;
use crate::native::tasks::life_cycles::now_ms;

#[test]
fn a_batch_stopped_before_its_fork_stops_each_task_at_rust_s_stamp() {
    let host = FakeHost {
        batch_worker: Some(batch_worker(REPORTS)),
        ..Default::default()
    };
    let (host, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    o.request_stop();
    let results = block_on(o.run_batch_worker(&batch_of(&[0]))).unwrap();
    assert_eq!(results[0].status, TaskStatus::Stopped);
    assert!(o.config.live_pids.lock().unwrap().is_empty());
    assert!(calls_of(&host, "batchStart").is_empty());
    assert!(
        o.runs
            .read(ix(0), |run| run.times.1.is_some() && run.stopped_at)
    );
}

#[test]
fn a_batch_stopped_while_its_graphs_load_forks_no_worker() {
    let host = FakeHost {
        batch_worker: Some(batch_worker(REPORTS)),
        slow_calls: vec![("forkJson", Duration::from_millis(200))],
        ..Default::default()
    };
    let (host, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    let batch = batch_of(&[0]);
    let (results, _) = block_on(async {
        futures::join!(o.run_batch_worker(&batch), async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            o.request_stop();
        })
    });
    assert_eq!(results.unwrap()[0].status, TaskStatus::Stopped);
    assert!(calls_of(&host, "batchStart").is_empty());
    assert!(o.launcher.batch_pids().is_empty());
}

#[test]
fn a_batch_worker_gets_its_graphs_the_project_graph_and_its_env() {
    let dir = assert_fs::TempDir::new().unwrap();
    let sent = dir.path().join("sent");
    let script = format!(
        r#"read -r line <&3; printf '%s\n' "$line" > {0}; echo "$NX_FORKED_TASK_EXECUTOR" >> {0}; printf '%s\n' "$NX_INVOCATION_ANCESTORS" >> {0}; echo '{{"type":2,"results":{{}}}}' >&3; cat <&3 >/dev/null"#,
        sent.display()
    );
    let host = FakeHost {
        batch_worker: Some(batch_worker(&script)),
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("b", &["a"])],
        1,
        false,
    );
    let mut batch = batch_of(&[0, 1]);
    batch.dependencies[1] = vec![TaskGraphEdge {
        id: "a".into(),
        wait_for: None,
        inputs: None,
    }];
    batch.roots = vec![ix(0)];
    block_on(async {
        o.run_batch_worker(&batch).await.unwrap();
        until(|| o.launcher.batch_pids().is_empty()).await;
    });
    let sent = std::fs::read_to_string(&sent).unwrap();
    let (message, env) = sent.split_once('\n').unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(message).unwrap(),
        json!({
            "type": 0,
            "executorName": "exec",
            "projectGraph": { "p": 1 },
            "batchTaskGraph": {
                "tasks": { "a": { "id": "a", "own": 1 }, "b": { "id": "b", "own": 1 } },
                "dependencies": { "a": [], "b": [{ "id": "a" }] },
                "continuousDependencies": { "a": [], "b": [] },
                "roots": ["a"],
            },
            "fullTaskGraph": { "g": 1, "tasks": { "a": { "id": "a" }, "b": { "id": "b" } } },
        })
    );
    let (forked, ancestors) = env.split_once('\n').unwrap();
    assert_eq!(forked, "true");
    // One entry lists every task of the batch
    let ancestors: Value = serde_json::from_str(ancestors.trim_end()).unwrap();
    let [batch_entry] = ancestors.as_array().unwrap().as_slice() else {
        panic!("{ancestors}");
    };
    assert_eq!(batch_entry["tasks"], json!({ "a": "", "b": "" }));
    assert_eq!(
        calls_of(&host, "batchStart"),
        [json!({ "executor": "exec", "count": 2, "command": "" })]
    );
}

#[test]
fn a_batch_of_one_logs_its_task_s_command() {
    let host = FakeHost {
        batch_worker: Some(batch_worker(REPORTS)),
        ..Default::default()
    };
    let (host, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    block_on(async {
        o.run_batch_worker(&batch_of(&[0])).await.unwrap();
        until(|| o.launcher.batch_pids().is_empty()).await;
    });
    assert_eq!(
        calls_of(&host, "batchStart"),
        [json!({ "executor": "exec", "count": 1, "command": "run a:t" })]
    );
}

#[test]
fn a_batch_nx_did_not_ready_fails_with_why() {
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    let error = block_on(o.run_batch_worker(&batch_of(&[0]))).unwrap_err();
    assert_eq!(
        error.to_string(),
        "Nx did not ready exec 1 to run as a batch"
    );
}

#[test]
fn a_batch_task_s_report_sets_its_times_as_js_does() {
    let (host, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    o.runs
        .write(ix(0), |run| run.times = (Some(1.0), Some(2.0)));
    block_on(o.apply_batch_task_result(
        r#"{"type":1,"task":"a","result":{"success":true,"startTime":5}}"#,
    ))
    .unwrap();
    assert_eq!(o.runs.read(ix(0), |r| r.times), (Some(5.0), None));
    assert_eq!(
        calls_of(&host, "printTaskTerminalOutput"),
        [json!({ "taskId": "a", "status": "success", "terminalOutput": "" })]
    );
    assert_eq!(
        calls_of(&host, "setTaskStatuses"),
        [json!({ "statuses": [{ "taskId": "a", "status": "success", "display": null }] })]
    );
    // JS's task gets them with its `endTasks`, its missing end as now, as `endTime ??= now`
    let result = TaskResult {
        task_id: "a".into(),
        status: TaskStatus::Success,
        code: 0,
        terminal_output: Some(String::new()),
    };
    let before = now_ms();
    block_on(o.complete_tasks(vec![(result, None)], 0, false)).unwrap();
    let [ended] = calls_of(&host, "endTasks").try_into().unwrap();
    let end = o
        .runs
        .read(ix(0), |r| r.times.1)
        .expect("an end, stamped as it ended");
    assert!((before..=now_ms()).contains(&end));
    assert_eq!(
        ended["times"],
        json!([{ "taskId": "a", "startTime": 5.0, "endTime": end }])
    );
    assert!(!o.runs.read(ix(0), |r| r.reported_times));
}

#[test]
fn a_batch_task_s_report_prints_nothing_when_skipped_or_grouped() {
    let report = |configure: Option<fn(&mut OrchestratorConfig)>, result: &str| {
        let host = FakeHost {
            configure,
            ..Default::default()
        };
        let (host, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
        let message = format!(r#"{{"type":1,"task":"a","result":{result}}}"#);
        block_on(o.apply_batch_task_result(&message)).unwrap();
        let status = calls_of(&host, "setTaskStatuses")[0]["statuses"][0]["status"].clone();
        (
            status,
            !calls_of(&host, "printTaskTerminalOutput").is_empty(),
        )
    };
    let skipped = report(None, r#"{"success":false,"status":"skipped"}"#);
    assert_eq!(skipped, (json!("skipped"), false));
    let grouped = report(
        Some(|c| c.group_batch_output = true),
        r#"{"success":false,"terminalOutput":"no"}"#,
    );
    assert_eq!(grouped, (json!("failure"), false));
    // `!!result.success`
    let truthy = report(None, r#"{"success":"yes"}"#);
    assert_eq!(truthy, (json!("success"), true));
}

#[test]
fn a_batch_task_reported_with_an_unknown_status_fails() {
    let (host, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    block_on(o.apply_batch_task_result(
        r#"{"type":1,"task":"a","result":{"success":true,"status":"odd"}}"#,
    ))
    .unwrap();
    assert_eq!(
        calls_of(&host, "setTaskStatuses")[0]["statuses"][0]["status"],
        "failure"
    );
}

#[test]
fn a_batch_captures_its_workers_output_only_where_it_is_not_printed_as_it_comes() {
    let captures = |configure: Option<fn(&mut OrchestratorConfig)>| {
        let host = FakeHost {
            configure,
            ..Default::default()
        };
        let (_, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
        o.captures_batch_output()
    };
    assert!(!captures(None));
    assert!(captures(Some(|c| c.group_batch_output = true)));
    assert!(captures(Some(|c| c.tui_enabled = true)));
    assert!(captures(Some(|c| c.prints_task_output = false)));
}

#[test]
fn a_grouped_batch_folds_its_workers_log_above_its_tasks_when_one_failed() {
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("exec-1.log");
    let (host, o) = grouped_batch(&[("a", NONE), ("b", NONE)]);
    let message = r#"{"type":2,"results":{"a":{"success":true,"terminalOutput":"A"},"b":{"success":false,"terminalOutput":"B","startTime":3,"endTime":4}}}"#;
    for _ in 0..2 {
        // Past one 64 KB chunk: a fold written a chunk a call could take in
        // another task's output
        std::fs::write(&capture, "x".repeat(100 * 1024)).unwrap();
        let results =
            block_on(o.finish_batch(&batch_of(&[0, 1]), ended(Some(message), None, &capture)))
                .unwrap();
        let statuses: Vec<_> = results.iter().map(|r| (r.status, r.code)).collect();
        assert_eq!(
            statuses,
            [(TaskStatus::Success, 0), (TaskStatus::Failure, 1)]
        );
        // Printed in the fold, so not announced
        assert!(!capture.exists());
    }
    let render = |label: &str| {
        [
            json!({ "fold": {
                "label": label,
                "worst": "failure",
                "grouping": true,
                "log": "x".repeat(100 * 1024),
                "trailer": null,
                "redirects": [],
            } }),
            json!({ "print": { "taskId": "a", "status": "success", "terminalOutput": "A" } }),
            json!({ "print": { "taskId": "b", "status": "failure", "terminalOutput": "B" } }),
        ]
    };
    assert_eq!(
        renders(&host),
        [render("batch exec 1"), render("batch exec 1:2")].concat()
    );
    assert_eq!(o.runs.read(ix(1), |r| r.times), (Some(3.0), Some(4.0)));
}

#[test]
fn a_grouped_batch_that_succeeded_prints_its_tasks_without_its_log() {
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("exec-1.log");
    std::fs::write(&capture, "worker\n").unwrap();
    let (host, o) = grouped_batch(&[("a", NONE)]);
    let message = r#"{"type":2,"results":{"a":{"success":true}}}"#;
    block_on(o.finish_batch(&batch_of(&[0]), ended(Some(message), None, &capture))).unwrap();
    assert_eq!(
        renders(&host),
        [json!({ "print": { "taskId": "a", "status": "success", "terminalOutput": "" } })]
    );
    assert!(!capture.exists());
}

#[test]
fn a_crashed_batch_fails_each_task_with_the_error_folded_under_its_log() {
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("exec-1.log");
    std::fs::write(&capture, "log\n").unwrap();
    let (host, o) = grouped_batch(&[("a", NONE), ("fork-b", NONE)]);
    let results =
        block_on(o.finish_batch(&batch_of(&[0, 1]), ended(None, Some("boom"), &capture))).unwrap();
    let outcomes: Vec<_> = results
        .iter()
        .map(|r| (r.status, r.terminal_output.as_deref()))
        .collect();
    assert_eq!(
        outcomes,
        [
            (TaskStatus::Failure, Some("boom")),
            (TaskStatus::Failure, Some("boom"))
        ]
    );
    assert_eq!(
        renders(&host),
        [json!({ "fold": {
            "label": "batch exec 1",
            "worst": "failure",
            "grouping": true,
            "log": "log\n",
            "trailer": "boom",
            "redirects": [["run a:t", "failure"], ["run fork-b:t", "failure"]],
        } })]
    );
    assert!(!capture.exists());
}

#[test]
fn a_batch_stopped_mid_run_stops_each_task_without_the_exit_error() {
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("exec-1.log");
    std::fs::write(&capture, "part").unwrap();
    let (host, o) = grouped_batch(&[("a", NONE)]);
    o.request_stop();
    let results =
        block_on(o.finish_batch(&batch_of(&[0]), ended(None, Some("killed"), &capture))).unwrap();
    assert_eq!(results[0].status, TaskStatus::Stopped);
    assert_eq!(results[0].terminal_output.as_deref(), Some(""));
    assert_eq!(
        (0..o.graph.len())
            .filter(|&i| o.runs.read(ix(i), |r| r.stopped_at))
            .count(),
        1
    );
    let render = renders(&host);
    assert_eq!(render[0]["fold"]["worst"], "stopped");
    assert_eq!(render[0]["fold"]["trailer"], Value::Null);
    assert_eq!(
        render[0]["fold"]["redirects"],
        json!([["run a:t", "stopped"]])
    );
}

#[test]
fn a_grouped_batch_s_fold_takes_its_worst_status_and_shows_only_where_asked() {
    // The fold `finish_batch` hands JS, if any
    let fold = |statuses: [&str; 2], crashed: bool, configure: fn(&mut OrchestratorConfig)| {
        let dir = assert_fs::TempDir::new().unwrap();
        let capture = dir.path().join("exec-1.log");
        std::fs::write(&capture, "log\n").unwrap();
        let host = FakeHost {
            configure: Some(configure),
            ..Default::default()
        };
        let (host, o) = orchestrator(
            host,
            Arc::default(),
            false,
            false,
            &[("a", NONE), ("b", NONE)],
            1,
            false,
        );
        let results: serde_json::Map<String, Value> = ["a", "b"]
            .into_iter()
            .zip(statuses)
            .map(|(id, s)| (id.into(), json!({ "success": s == "success", "status": s })))
            .collect();
        let message = json!({ "type": 2, "results": results }).to_string();
        let end = if crashed {
            ended(None, Some("boom"), &capture)
        } else {
            ended(Some(&message), None, &capture)
        };
        block_on(o.finish_batch(&batch_of(&[0, 1]), end)).unwrap();
        calls_of(&host, "batchFold").first().cloned()
    };
    let worst = |statuses, configure| fold(statuses, false, configure).map(|f| f["worst"].clone());
    let grouped: fn(&mut OrchestratorConfig) = |c| c.group_batch_output = true;
    assert_eq!(
        worst(["stopped", "failure"], grouped),
        Some(json!("failure"))
    );
    assert_eq!(
        worst(["skipped", "stopped"], grouped),
        Some(json!("stopped"))
    );
    assert_eq!(
        worst(["success", "skipped"], grouped),
        Some(json!("skipped"))
    );
    assert_eq!(worst(["success", "success"], grouped), None);
    let full: fn(&mut OrchestratorConfig) = |c| {
        c.group_batch_output = true;
        c.prints_full_task_output = true;
    };
    assert_eq!(worst(["success", "success"], full), Some(json!("success")));
    let summary: fn(&mut OrchestratorConfig) = |c| {
        c.group_batch_output = true;
        c.prints_task_output = false;
    };
    assert_eq!(fold(["failure", "failure"], false, summary), None);
    assert_eq!(fold(["failure", "failure"], true, summary), None);
}

#[test]
fn a_batch_hands_the_life_cycle_its_log_when_a_task_failed_and_it_was_not_printed() {
    let finish = |content: &str, success: bool| {
        let dir = assert_fs::TempDir::new().unwrap();
        let capture = dir.path().join("exec-1.log");
        std::fs::write(&capture, content).unwrap();
        let host = FakeHost {
            configure: Some(|c| c.prints_task_output = false),
            ..Default::default()
        };
        let (host, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
        let message = format!(r#"{{"type":2,"results":{{"a":{{"success":{success}}}}}}}"#);
        block_on(o.finish_batch(&batch_of(&[0]), ended(Some(&message), None, &capture))).unwrap();
        assert!(calls_of(&host, "batchFold").is_empty());
        let announced = o.take_batch_logs();
        assert_eq!(capture.exists(), !announced.is_empty());
        announced
    };
    let announced = finish("log", false);
    assert_eq!(announced.len(), 1);
    assert_eq!(announced[0].0, "exec 1");
    assert!(finish("log", true).is_empty());
    // A capture that failed on its first write holds nothing to read
    assert!(finish("", false).is_empty());
}

#[test]
fn a_batch_streams_its_workers_output_where_it_is_printed_as_it_comes() {
    let dir = assert_fs::TempDir::new().unwrap();
    let host = FakeHost {
        batch_worker: Some(batch_worker(REPORTS)),
        ..Default::default()
    };
    let cache = Arc::new(FakeCache {
        directory: Some(dir.path().to_string_lossy().into()),
        ..Default::default()
    });
    let (host, o) = orchestrator(host, cache, false, false, &[("a", NONE)], 1, false);
    block_on(async {
        o.run_batch_worker(&batch_of(&[0])).await.unwrap();
        until(|| o.launcher.batch_pids().is_empty()).await;
    });
    let written: String = calls_of(&host, "writeTaskOutput")
        .iter()
        .map(|c| c["chunk"].as_str().unwrap())
        .collect();
    assert!(written.contains("out\n"), "{written}");
    assert!(!dir.path().join("batchOutputs").exists());
}

#[test]
fn a_batch_captures_its_workers_output_in_the_cache_s_batch_outputs() {
    let dir = assert_fs::TempDir::new().unwrap();
    let host = FakeHost {
        batch_worker: Some(batch_worker(
            r#"read -r line <&3; echo worker; echo '{"type":2,"results":{"a":{"success":false}}}' >&3; cat <&3 >/dev/null"#,
        )),
        configure: Some(|c| c.prints_task_output = false),
        ..Default::default()
    };
    let cache = Arc::new(FakeCache {
        directory: Some(dir.path().to_string_lossy().into()),
        ..Default::default()
    });
    let (host, o) = orchestrator(host, cache, false, false, &[("a", NONE)], 1, false);
    block_on(async {
        o.run_batch_worker(&batch_of(&[0])).await.unwrap();
        until(|| o.launcher.batch_pids().is_empty()).await;
        o.end_command().await.unwrap();
    });
    // `endCommand` brings the logs for `batchOutputAvailable`
    let [end] = calls_of(&host, "endCommand").try_into().unwrap();
    let [log] = end["batchLogs"]
        .as_array()
        .cloned()
        .unwrap()
        .try_into()
        .unwrap();
    assert_eq!(log["batchId"], "exec 1");
    let path = log["path"].as_str().unwrap().to_string();
    let name = std::path::Path::new(&path)
        .file_name()
        .unwrap()
        .to_string_lossy();
    let prefix = format!("exec-1-{}-", std::process::id());
    assert!(
        name.starts_with(&prefix) && name.ends_with(".log"),
        "{name}"
    );
    assert_eq!(
        std::path::Path::new(&path).parent().unwrap(),
        dir.path().join("batchOutputs")
    );
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "worker\n");
}

#[test]
fn a_forked_batch_resolves_to_what_its_worker_reported() {
    let host = FakeHost {
        batch_worker: Some(batch_worker(REPORTS)),
        ..Default::default()
    };
    let (host, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    let results = block_on(async {
        let results = o.run_batch_worker(&batch_of(&[0])).await;
        until(|| o.launcher.batch_pids().is_empty()).await;
        results
    })
    .unwrap();
    assert_eq!(results[0].status, TaskStatus::Success);
    assert_eq!(
        calls_of(&host, "setTaskStatuses"),
        [json!({ "statuses": [{ "taskId": "a", "status": "success", "display": null }] })]
    );
}

#[test]
fn a_batch_s_results_keep_the_worker_s_order_and_its_lone_surrogates_become_u_fffd() {
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("b", NONE)],
        1,
        false,
    );
    let message = r#"{"type":2,"results":{"b":{"success":true,"terminalOutput":"\ud83d\ude00 \ud800 \\ud800"},"a":{"success":0}}}"#;
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("exec-1.log");
    let results =
        block_on(o.finish_batch(&batch_of(&[0, 1]), ended(Some(message), None, &capture))).unwrap();
    let outcomes: Vec<_> = results
        .iter()
        .map(|r| (r.task_id.as_str(), r.status, r.terminal_output.as_deref()))
        .collect();
    assert_eq!(
        outcomes,
        [
            ("b", TaskStatus::Success, Some("\u{1f600} \u{fffd} \\ud800")),
            ("a", TaskStatus::Failure, None),
        ]
    );
}

#[test]
fn a_fold_whose_log_cannot_be_read_still_prints_its_tasks_as_copy_file_to_stream_does() {
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("gone.log");
    let (host, o) = grouped_batch(&[("a", NONE)]);
    let message = r#"{"type":2,"results":{"a":{"success":false,"terminalOutput":"A"}}}"#;
    block_on(o.finish_batch(&batch_of(&[0]), ended(Some(message), None, &capture))).unwrap();
    let render = renders(&host);
    assert_eq!(render.len(), 2, "{render:#?}");
    assert_eq!(render[0]["fold"]["log"], Value::Null);
    assert_eq!(render[1]["print"]["taskId"], "a");
    assert!(calls_of(&host, "warn").is_empty());
}

#[test]
fn a_print_that_fails_warns_and_the_batch_s_render_goes_on() {
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("exec-1.log");
    std::fs::write(&capture, "log\n").unwrap();
    let host = FakeHost {
        configure: Some(|c| c.group_batch_output = true),
        failing_calls: vec!["printTaskTerminalOutput"],
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("b", NONE)],
        1,
        false,
    );
    let message = r#"{"type":2,"results":{"a":{"success":false,"terminalOutput":"A"},"b":{"success":false,"terminalOutput":"B"}}}"#;
    block_on(o.finish_batch(&batch_of(&[0, 1]), ended(Some(message), None, &capture))).unwrap();
    let warnings = calls_of(&host, "warn");
    assert_eq!(warnings.len(), 2, "{warnings:#?}");
    assert_eq!(warnings[0]["title"], "printTaskTerminalOutput failed");
}

#[test]
fn a_batch_worker_that_sends_what_is_not_json_fails_the_batch() {
    // Ends once it is disconnected
    let script = r#"read -r line <&3; echo '{"type":1,"task":"a"' >&3; cat <&3 >/dev/null"#;
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    let end = block_on(async {
        let end = o
            .fork_batch_worker(&batch_of(&[0]), worker(script, None))
            .await;
        until(|| o.launcher.batch_pids().is_empty()).await;
        end
    });
    assert_eq!(end.message, None);
    let error = end.error.unwrap();
    assert!(
        error.starts_with(r#""exec" sent a message that is not JSON"#),
        "{error}"
    );
}

#[test]
fn a_batch_workers_output_is_written_as_it_comes_when_not_captured() {
    let (host, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    block_on(async {
        let end = o
            .fork_batch_worker(&batch_of(&[0]), worker(REPORTS, None))
            .await;
        assert_eq!(end.captured_output_path, None);
        until(|| o.launcher.batch_pids().is_empty()).await;
    });
    let mut written = calls_of(&host, "writeTaskOutput");
    written.sort_by_key(|w| w["chunk"].as_str().unwrap().to_string());
    assert_eq!(
        written,
        [
            json!({ "chunk": "after\n", "stderr": false }),
            json!({ "chunk": "err\n", "stderr": true }),
            json!({ "chunk": "out\n", "stderr": false }),
        ]
    );
}

#[test]
fn a_batch_worker_that_exits_without_results_fails_the_batch() {
    for code in [3, 0] {
        let dir = assert_fs::TempDir::new().unwrap();
        let capture = dir.path().join("exec-1.log");
        let script = format!("read -r line <&3; echo 'worker blew up' >&2; exit {code}");
        let (_, o) = orchestrator(
            FakeHost::default(),
            Arc::default(),
            false,
            false,
            &[("a", NONE)],
            1,
            false,
        );
        let end = block_on(o.fork_batch_worker(&batch_of(&[0]), worker(&script, Some(&capture))));
        assert_eq!(end.message, None);
        assert_eq!(
            end.error,
            Some(format!(r#""exec" exited unexpectedly with code: {code}"#))
        );
        assert_eq!(
            std::fs::read_to_string(&capture).unwrap(),
            "worker blew up\n"
        );
        assert!(o.launcher.batch_pids().is_empty());
    }
}

#[test]
fn a_batch_worker_that_cannot_start_fails_the_batch() {
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    let mut fork = worker("", None);
    fork.argv = vec!["/nonexistent/node".into()];
    let end = block_on(o.fork_batch_worker(&batch_of(&[0]), fork));
    assert!(end.error.unwrap().starts_with("spawn /nonexistent/node"));
}

#[test]
fn cleanup_kills_a_batch_worker_that_outlives_its_results() {
    let script = r#"read -r line <&3; echo '{"type":2,"results":{}}' >&3; exec sleep 30"#;
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    block_on(async {
        let end = o
            .fork_batch_worker(&batch_of(&[0]), worker(script, None))
            .await;
        assert_eq!(end.message.as_deref(), Some(r#"{"type":2,"results":{}}"#));
        assert_eq!(o.launcher.batch_pids().len(), 1);
        o.cleanup().await.unwrap();
        until(|| o.launcher.batch_pids().is_empty()).await;
    });
}

/// What a batch rendered: `{ fold }` or `{ print }`, in order
fn renders(host: &FakeHost) -> Vec<Value> {
    assert!(calls_of(host, "writeTaskOutput").is_empty());
    host.calls
        .borrow()
        .iter()
        .filter_map(|(kind, payload)| match kind.as_str() {
            "batchFold" => Some(json!({ "fold": payload })),
            "printTaskTerminalOutput" => Some(json!({ "print": payload })),
            _ => None,
        })
        .collect()
}

fn grouped_batch(tasks: &[(&str, &[&str])]) -> (Rc<FakeHost>, Rc<Orchestrator>) {
    let host = FakeHost {
        configure: Some(|c| c.group_batch_output = true),
        ..Default::default()
    };
    orchestrator(host, Arc::default(), false, false, tasks, 1, false)
}

const REPORTS: &str = r#"
    read -r line <&3
    case "$line" in '{"type":0'*) ;; *) exit 9 ;; esac
    echo out; echo err >&2
    echo '{"type":1,"task":"a","result":{"success":true}}' >&3
    echo '{"custom":1}' >&3
    echo '{"cmd":"NODE_HANDLE_ACK"}' >&3
    echo '{"type":2,"results":{"a":{"success":true}}}' >&3
    cat <&3 >/dev/null
    echo after
"#;

#[test]
fn a_batch_worker_reports_over_its_channel_and_its_output_is_captured() {
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("batchOutputs/exec-1.log");
    let (host, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    block_on(async {
        let end = o
            .fork_batch_worker(&batch_of(&[0]), worker(REPORTS, Some(&capture)))
            .await;
        assert_eq!(end.error, None);
        assert_eq!(
            end.message.as_deref(),
            Some(r#"{"type":2,"results":{"a":{"success":true}}}"#)
        );
        assert_eq!(end.captured_output_path.as_deref(), capture.to_str());
        // Disconnected, the worker ends, and is reaped
        until(|| o.launcher.batch_pids().is_empty()).await;
        // The watcher read its pipes to the end
        until(|| Rc::strong_count(&o) == 1).await;
    });
    let captured = std::fs::read_to_string(&capture).unwrap();
    assert!(
        captured.contains("out\n") && captured.contains("err\n"),
        "{captured}"
    );
    // Dropped once the results are in
    assert!(!captured.contains("after"), "{captured}");
    assert_eq!(
        calls_of(&host, "setTaskStatuses"),
        [json!({ "statuses": [{ "taskId": "a", "status": "success", "display": null }] })]
    );
    assert_eq!(
        calls_of(&host, "sendToParent"),
        [json!({ "message": r#"{"custom":1}"# })]
    );
    assert!(calls_of(&host, "writeTaskOutput").is_empty());
    assert!(o.config.live_pids.lock().unwrap().is_empty());
}
