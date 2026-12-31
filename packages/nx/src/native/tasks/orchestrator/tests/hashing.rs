//! Hashing in Rust, and the tasks that fail to hash

use super::*;

#[test]
fn tasks_without_a_custom_hasher_hash_in_rust() {
    let cache = Arc::new(FakeCache::default());
    let hashing = Arc::new(FakeHashing::default());
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join(".env"), "ROOT=r").unwrap();
    std::fs::write(workspace.path().join(".env.t"), "C=$A").unwrap();
    let host = FakeHost {
        hashing: Some(Arc::clone(&hashing)),
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("A", "1"), ("ROOT", "r"), ("NX_LOAD_DOT_ENV_FILES", "true")]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::clone(&cache),
        true,
        false,
        &[("unhashed", NONE), ("custom", NONE)],
        2,
        false,
    );
    let log = host.log.borrow();
    assert!(!log.iter().any(|call| call.starts_with("taskEnvs")));
    position(&log, "setTaskHashes unhashed");
    position(&log, "hashTasks custom");

    // `createHashDetails`: the command hash folds into the planned hash
    let value = crate::native::hasher::hash_array(vec![
        Some("p-unhashed".to_string()),
        Some("cmd-unhashed".to_string()),
    ]);
    assert_eq!(
        *host.set_hashes.borrow(),
        [json!({
            "taskId": "unhashed",
            "value": value,
            "command": "cmd-unhashed",
            "details": { "node": "v" },
        })]
    );
    // As JS's `recordTaskDetails` did, for what Rust hashed
    let (project, target) = ("unhashed".to_string(), "t".to_string());
    assert_eq!(
        *hashing.details.lock().unwrap(),
        [(value.clone(), project, target)]
    );
    // The root `.env` is unloaded, then loaded again as one of the task's
    assert_eq!(
        hashing.envs.lock().unwrap()["unhashed"],
        vars(&[
            ("A", "1"),
            ("C", "1"),
            ("ROOT", "r"),
            ("NX_LOAD_DOT_ENV_FILES", "true")
        ])
    );
    let mut puts = cache.puts.lock().unwrap().clone();
    puts.sort();
    let mut expected = vec!["js-custom".to_string(), value];
    expected.sort();
    assert_eq!(puts, expected);
}

#[test]
fn a_hash_keeps_its_details_in_rust_when_nothing_reads_them() {
    let host = FakeHost {
        hashing: Some(Arc::default()),
        ..Default::default()
    };
    let (host, o) = orchestrator_with(
        host,
        Arc::default(),
        true,
        false,
        &[("unhashed", NONE)],
        1,
        false,
        |config, _| config.skip_hash_details = true,
    );
    block_on(async {
        o.init().await.unwrap();
        o.run_loops(1, 0).await.unwrap();
    });

    let value = crate::native::hasher::hash_array(vec![
        Some("p-unhashed".to_string()),
        Some("cmd-unhashed".to_string()),
    ]);
    assert_eq!(
        *host.set_hashes.borrow(),
        [json!({ "taskId": "unhashed", "value": value, "command": "cmd-unhashed" })]
    );
}

#[test]
fn a_task_whose_input_rust_cannot_read_fails_with_why() {
    let unparsed = r#"{"run":1,"overrides":{"__overrides_unparsed__":5}}"#;
    type Set = fn(&mut TaskStatic, &str);
    let cases: [(&str, Set, &str); 3] = [
        (
            "a",
            |s, _| s.run_commands_options = None,
            "JSON cannot carry its overrides",
        ),
        (
            "a",
            |s, _| s.run_commands_options = Some(r#"{ "overrides": {}, "options": 5 }"#.into()),
            "JS spreads options that are not an object",
        ),
        // The overrides it prints
        (
            "fork-streamed",
            |s, m| s.fork_message = Some(m.into()),
            super::super::launcher::UNPARSED_NOT_SPREAD,
        ),
    ];
    for (id, set, reason) in cases {
        let workspace = tempfile::tempdir().unwrap();
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            ..Default::default()
        };
        let (host, o) = orchestrator_with(
            host,
            Arc::default(),
            false,
            false,
            &[(id, NONE)],
            1,
            false,
            |_, statics| set(&mut statics[ix(0)], unparsed),
        );
        block_on(async {
            o.init().await.unwrap();
            o.run_loops(1, 0).await.unwrap();
        });
        let (result, _) = &post_run_results(&host)[id];
        assert_eq!(result["status"], "failure", "{id}");
        let output = result["terminalOutput"].as_str().unwrap();
        assert!(
            output.contains(&cannot_run_message(id, reason)),
            "{output:?}"
        );
    }
}

#[test]
fn processing_hashes_a_task_with_no_hash_then_schedules_it() {
    for failing in [false, true] {
        let host = FakeHost {
            failing_calls: if failing { vec!["hashTasks"] } else { vec![] },
            ..Default::default()
        };
        let (host, o) = orchestrator(
            host,
            Arc::default(),
            false,
            false,
            &[("custom-a", NONE), ("b", NONE)],
            1,
            false,
        );
        block_on(async {
            o.init().await.unwrap();
            o.processor.process_tasks(&[ix(0), ix(1)]);
            let a = o.processor.processed(ix(0)).await;
            o.processor.processed(ix(1)).await.unwrap();
            if failing {
                assert!(a.unwrap_err().to_string().contains("hashTasks"));
            } else {
                a.unwrap();
                assert_eq!(o.hash(ix(0)).as_deref(), Some("js-custom-a"));
            }
        });
        // `scheduleTask` hears only what processed, after its hash
        let want: &[&str] = if failing {
            &["init ", "hashTasks custom-a", "scheduleTasks b"]
        } else {
            &[
                "init ",
                "hashTasks custom-a",
                "scheduleTasks custom-a",
                "scheduleTasks b",
            ]
        };
        assert_eq!(*host.log.borrow(), want, "{failing}");
    }
}

#[test]
fn a_task_that_fails_to_hash_or_schedule_fails_only_itself() {
    let (host, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[
            ("custom-ok", NONE),
            ("custom-bad", NONE),
            ("schedule-bad", NONE),
            ("b", NONE),
        ],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.processor.process_tasks(&[ix(0), ix(1), ix(2), ix(3)]);
        o.processor.processed(ix(0)).await.unwrap();
        assert_eq!(o.hash(ix(0)).as_deref(), Some("js-custom-ok"));
        assert_eq!(
            o.processor.processed(ix(1)).await.unwrap_err().to_string(),
            "Hashing custom-bad failed"
        );
        assert_eq!(
            o.processor.processed(ix(2)).await.unwrap_err().to_string(),
            "Scheduling schedule-bad failed"
        );
        o.processor.processed(ix(3)).await.unwrap();
    });
    // One pass hashes both, with no pass for each task alone
    let log = host.log.borrow();
    position(&log, "hashTasks custom-ok,custom-bad");
    assert!(
        !log.iter()
            .any(|l| l == "hashTasks custom-ok" || l == "hashTasks custom-bad"),
        "{log:#?}"
    );
    assert!(
        !log.iter().any(|l| l == "scheduleTasks custom-bad"),
        "{log:#?}"
    );
}

#[test]
fn a_task_that_fails_to_hash_in_rust_fails_only_itself() {
    let hashing = Arc::new(FakeHashing::default());
    let host = FakeHost {
        hashing: Some(Arc::clone(&hashing)),
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        true,
        false,
        &[("unhashed-ok", NONE), ("unhashed-bad", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.processor.process_tasks(&[ix(0), ix(1)]);
        o.processor.processed(ix(0)).await.unwrap();
        assert_eq!(
            o.processor.processed(ix(1)).await.unwrap_err().to_string(),
            "Hashing unhashed-bad failed"
        );
    });
    assert_eq!(
        *hashing.batches.lock().unwrap(),
        [["unhashed-ok", "unhashed-bad"]]
    );
    assert!(
        !host
            .log
            .borrow()
            .iter()
            .any(|l| l == "scheduleTasks unhashed-bad"),
        "{:#?}",
        host.log.borrow()
    );
}

#[test]
fn a_batch_task_whose_hash_fails_after_it_ran_fails_and_is_not_cached() {
    let cache = Arc::new(FakeCache::default());
    let host = FakeHost {
        hashing: Some(Arc::default()),
        batch_worker: Some(batch_worker(
            r#"read -r line <&3; echo '{"type":2,"results":{"a":{"success":true,"terminalOutput":"a ran"},"unhashed-late":{"success":true,"terminalOutput":"late ran"}}}' >&3; cat <&3 >/dev/null"#,
        )),
        configure: Some(|c| {
            c.cache_failures = true;
            c.hashing_deferred_task_ids = HashSet::from(["unhashed-late".to_string()]);
        }),
        fork_graph_tasks: vec!["unhashed-late"],
        ..Default::default()
    };
    let (_host, o) = orchestrator(
        host,
        Arc::clone(&cache),
        true,
        false,
        &[("a", NONE), ("unhashed-late", &["a"])],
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
    let results = block_on(async {
        o.init().await.unwrap();
        o.apply_from_cache_or_run_batch(true, batch, 0)
            .await
            .unwrap()
    });
    let late = results
        .iter()
        .find(|r| r.task_id == "unhashed-late")
        .unwrap();
    assert_eq!(late.status, TaskStatus::Failure);
    assert_eq!(
        late.terminal_output.as_deref(),
        Some("late ran\nHashing unhashed-late failed")
    );
    assert_eq!(o.runs.status(ix(0)), Some(TaskStatus::Success));
    assert_eq!(*cache.puts.lock().unwrap(), ["js-a"]);
}

#[test]
fn a_run_with_a_task_that_fails_to_hash_runs_the_rest() {
    let host = FakeHost {
        hashing: Some(Arc::default()),
        ..Default::default()
    };
    let (_host, o) = orchestrator(
        host,
        Arc::default(),
        true,
        false,
        &[
            ("unhashed-ok", NONE),
            ("unhashed-bad", NONE),
            ("after", &["unhashed-bad"]),
        ],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 0))
            .await
            .expect("the run finishes")
            .unwrap();
    });
    assert_eq!(o.runs.status(ix(0)), Some(TaskStatus::Success));
    assert_eq!(o.runs.status(ix(1)), Some(TaskStatus::Failure));
    assert_eq!(o.runs.status(ix(2)), Some(TaskStatus::Skipped));
}

#[test]
fn a_task_with_outputs_that_fails_to_hash_fails_alone_under_the_daemon() {
    let host = FakeHost {
        hashing: Some(Arc::default()),
        daemon: true,
        ..Default::default()
    };
    let (_host, o) = orchestrator(
        host,
        Arc::default(),
        true,
        true,
        &[("unhashed-ok", NONE), ("unhashed-bad", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 0))
            .await
            .expect("the run finishes")
            .unwrap();
    });
    assert_eq!(o.runs.status(ix(0)), Some(TaskStatus::Success));
    assert_eq!(o.runs.status(ix(1)), Some(TaskStatus::Failure));
}

#[test]
fn a_hashed_task_hashes_in_rust_again_only_when_asked_to() {
    let host = FakeHost {
        hashing: Some(Arc::default()),
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        true,
        false,
        &[("unhashed", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.processor.hash_tasks(&[ix(0)], false).await.unwrap();
        o.processor.hash_tasks(&[ix(0)], false).await.unwrap();
        // As after a batch, once its dependencies' outputs are on disk
        o.processor.hash_tasks(&[ix(0)], true).await.unwrap();
    });
    let hashed = host
        .log
        .borrow()
        .iter()
        .filter(|c| c.starts_with("setTaskHashes"))
        .count();
    assert_eq!(hashed, 2);
    assert!(!host.log.borrow().iter().any(|c| c.starts_with("hashTasks")));
}
