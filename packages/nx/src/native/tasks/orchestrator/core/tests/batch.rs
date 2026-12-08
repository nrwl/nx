//! Batch workers and their output

use super::*;

#[test]
fn a_batch_js_stopped_before_its_fork_stops_each_task_at_rust_s_stamp() {
    let host = FakeHost {
        batch_start: json!({ "stopped": true }),
        ..Default::default()
    };
    let (host, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    let results = block_on(o.run_batch_worker(&batch_of(&[0]))).unwrap();
    assert_eq!(results[0].status, TaskStatus::Stopped);
    assert!(o.live_pids().lock().unwrap().is_empty());
    let [ended] = calls_of(&host, "setEndTime").try_into().unwrap();
    assert_eq!(o.st.borrow().times[&0].1, ended["endTime"].as_f64());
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
    o.st().times.insert(0, (Some(1.0), Some(2.0)));
    block_on(o.apply_batch_task_result(
        r#"{"type":1,"task":"a","result":{"success":true,"startTime":5}}"#,
    ))
    .unwrap();
    assert_eq!(o.st.borrow().times[&0], (Some(5.0), None));
    assert_eq!(
        calls_of(&host, "reportBatchTask"),
        [json!({
            "taskId": "a",
            "status": "success",
            "terminalOutput": "",
            "print": true,
            "startTime": 5.0,
            "endTime": null,
        })]
    );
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
        calls_of(&host, "reportBatchTask")[0].clone()
    };
    let skipped = report(None, r#"{"success":false,"status":"skipped"}"#);
    assert_eq!(
        (&skipped["status"], &skipped["print"]),
        (&json!("skipped"), &json!(false))
    );
    let grouped = report(
        Some(|c| c.group_batch_output = true),
        r#"{"success":false,"terminalOutput":"no"}"#,
    );
    assert_eq!(
        (&grouped["status"], &grouped["print"]),
        (&json!("failure"), &json!(false))
    );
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
    assert_eq!(calls_of(&host, "reportBatchTask")[0]["status"], "failure");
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
    let path = capture.to_string_lossy();
    let render = |label: &str| {
        json!({
            "batchId": "exec 1",
            "fold": {
                "label": label,
                "worst": "failure",
                "capturedOutputPath": path,
                "trailer": null,
                "redirects": [],
            },
            "prints": [
                { "taskId": "a", "status": "success", "terminalOutput": "A" },
                { "taskId": "b", "status": "failure", "terminalOutput": "B" },
            ],
        })
    };
    assert_eq!(
        renders(&host),
        [render("batch exec 1"), render("batch exec 1:2")]
    );
    assert_eq!(o.st.borrow().times[&1], (Some(3.0), Some(4.0)));
}

#[test]
fn a_grouped_batch_that_succeeded_prints_its_tasks_without_its_log() {
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("exec-1.log");
    std::fs::write(&capture, "worker\n").unwrap();
    let (host, o) = grouped_batch(&[("a", NONE)]);
    let message = r#"{"type":2,"results":{"a":{"success":true}}}"#;
    block_on(o.finish_batch(&batch_of(&[0]), ended(Some(message), None, &capture))).unwrap();
    let render = renders(&host);
    assert_eq!(render.len(), 1);
    assert_eq!(render[0]["fold"], Value::Null);
    assert_eq!(render[0]["prints"].as_array().unwrap().len(), 1);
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
        [json!({
            "batchId": "exec 1",
            "fold": {
                "label": "batch exec 1",
                "worst": "failure",
                "capturedOutputPath": capture.to_string_lossy(),
                "trailer": "boom",
                "redirects": [
                    { "taskId": "a", "status": "failure" },
                    { "taskId": "fork-b", "status": "failure" },
                ],
            },
            "prints": [],
        })]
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
    assert_eq!(calls_of(&host, "setEndTime").len(), 1);
    let render = renders(&host);
    assert_eq!(render[0]["fold"]["worst"], "stopped");
    assert_eq!(render[0]["fold"]["trailer"], Value::Null);
    assert_eq!(
        render[0]["fold"]["redirects"],
        json!([{ "taskId": "a", "status": "stopped" }])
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
        calls_of(&host, "renderBatch")
            .first()
            .map(|r| r["fold"].clone())
            .filter(|f| !f.is_null())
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
        let announced = calls_of(&host, "batchOutputAvailable");
        assert_eq!(capture.exists(), !announced.is_empty());
        announced
    };
    let announced = finish("log", false);
    assert_eq!(announced.len(), 1);
    assert_eq!(announced[0]["batchId"], "exec 1");
    assert!(finish("log", true).is_empty());
    // A capture that failed on its first write holds nothing to read
    assert!(finish("", false).is_empty());
}

#[test]
fn a_batch_stopped_while_it_starts_forks_no_worker() {
    let host = FakeHost {
        batch_start: json!({ "fork": worker_json(REPORTS) }),
        ..Default::default()
    };
    let (host, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    o.request_stop();
    let results = block_on(o.run_batch_worker(&batch_of(&[0]))).unwrap();
    assert_eq!(results[0].status, TaskStatus::Stopped);
    assert!(o.live_pids().lock().unwrap().is_empty());
    assert!(calls_of(&host, "batchResults").is_empty());
}

#[test]
fn a_batch_streams_its_workers_output_where_it_is_printed_as_it_comes() {
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("exec-1.log");
    let mut fork = worker_json(REPORTS);
    // JS mints a capture path for every batch
    fork["capturePath"] = json!(capture.to_string_lossy());
    let host = FakeHost {
        batch_start: json!({ "fork": fork }),
        ..Default::default()
    };
    let (host, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    block_on(async {
        o.run_batch_worker(&batch_of(&[0])).await.unwrap();
        until(|| o.batch_pids.lock().unwrap().is_empty()).await;
    });
    let written: String = calls_of(&host, "writeTaskOutput")
        .iter()
        .map(|c| c["chunk"].as_str().unwrap())
        .collect();
    assert!(written.contains("out\n"), "{written}");
    assert!(!capture.exists());
}

#[test]
fn a_forked_batch_resolves_to_what_its_worker_reported() {
    let host = FakeHost {
        batch_start: json!({ "fork": worker_json(REPORTS) }),
        ..Default::default()
    };
    let (host, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    let results = block_on(async {
        let results = o.run_batch_worker(&batch_of(&[0])).await;
        until(|| o.batch_pids.lock().unwrap().is_empty()).await;
        results
    })
    .unwrap();
    assert_eq!(results[0].status, TaskStatus::Success);
    assert_eq!(
        calls_of(&host, "batchResults"),
        [json!({ "message": r#"{"type":2,"results":{"a":{"success":true}}}"# })]
    );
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
        until(|| o.batch_pids.lock().unwrap().is_empty()).await;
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
        until(|| o.batch_pids.lock().unwrap().is_empty()).await;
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
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("exec-1.log");
    let script = "read -r line <&3; echo 'worker blew up' >&2; exit 3";
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    let end = block_on(o.fork_batch_worker(&batch_of(&[0]), worker(script, Some(&capture))));
    assert_eq!(end.message, None);
    assert_eq!(
        end.error.as_deref(),
        Some(r#""exec" exited unexpectedly with code: 3"#)
    );
    assert_eq!(
        std::fs::read_to_string(&capture).unwrap(),
        "worker blew up\n"
    );
    assert!(o.batch_pids.lock().unwrap().is_empty());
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
        assert_eq!(o.batch_pids.lock().unwrap().len(), 1);
        o.cleanup().await.unwrap();
        until(|| o.batch_pids.lock().unwrap().is_empty()).await;
    });
}
