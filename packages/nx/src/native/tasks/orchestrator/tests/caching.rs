//! Local, HTTP and host caches

use super::*;

#[test]
fn local_cache_hits_are_replayed_without_a_host_lookup() {
    let cache = Arc::new(FakeCache {
        hits: HashMap::from([("h-a".to_string(), (0, "cached a".to_string()))]),
        ..Default::default()
    });
    let host = run_on(
        FakeHost::default(),
        Arc::clone(&cache),
        true,
        false,
        &[("a", NONE), ("b", NONE)],
        1,
        false,
    );
    let log = host.log.borrow();
    assert!(
        !log.iter().any(|l| l.starts_with("remoteCacheRetrieve")),
        "{log:#?}"
    );

    let results = post_run_results(&host);
    let (a, replayed) = &results["a"];
    assert!(replayed);
    assert_eq!(a["status"], "local-cache-kept-existing");
    assert_eq!(a["terminalOutput"], "cached a");
    // b missed, ran, and was written back from here
    assert_eq!(results["b"].0["status"], "success");
    assert_eq!(*cache.puts.lock().unwrap(), ["h-b"]);
    // The hit's file is the cache's, and the write left b's
    assert!(cache.kept.lock().unwrap().is_empty());
    // Its outputs notice
    let log = host.log.borrow();
    assert!(log.iter().any(|l| l == "taskOutputs b"), "{log:#?}");
}

#[test]
fn only_local_misses_go_to_the_remote_cache() {
    let cache = Arc::new(FakeCache {
        hits: HashMap::from([("h-a".to_string(), (0, "cached a".to_string()))]),
        ..Default::default()
    });
    let host = FakeHost {
        remote_hits: Some(HashMap::from([(
            "h-b".to_string(),
            (0, "remote b".to_string()),
        )])),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::clone(&cache),
        true,
        false,
        &[("a", NONE), ("b", NONE), ("c", NONE)],
        3,
        false,
    );
    let mut retrieved = host.remote_calls.borrow().clone();
    retrieved.retain(|c| c.starts_with("retrieve"));
    retrieved.sort();
    assert_eq!(retrieved, ["retrieve h-b", "retrieve h-c"]);

    let results = post_run_results(&host);
    assert_eq!(results["b"].0["status"], "remote-cache");
    assert_eq!(results["b"].0["terminalOutput"], "remote b");
    assert_eq!(results["c"].0["status"], "success");
    assert_eq!(*cache.puts.lock().unwrap(), ["h-c"]);
}

#[test]
fn rust_finishes_each_cache_write_and_uploads_what_has_no_link() {
    let host = FakeHost {
        remote_hits: Some(HashMap::new()),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        true,
        false,
        &[("b", NONE), ("symlinked", NONE), ("stored", NONE)],
        2,
        false,
    );
    let log = host.log.borrow();
    position(&log, "taskOutputs b");
    position(&log, "taskOutputs symlinked");
    let outputs = host
        .calls
        .borrow()
        .iter()
        .find(|(k, p)| k == "taskOutputs" && p["taskId"] == "symlinked")
        .unwrap()
        .1
        .clone();
    assert_eq!(outputs["outputs"], json!(["dist/out"]));
    assert_eq!(*host.warnings.borrow(), ["Not caching symlinked"]);
    // The notice, then the warning, both before `postRunSteps`, as in `cache.put`
    let calls = host.calls.borrow();
    let at = |kind: &str, check: &dyn Fn(&Value) -> bool| {
        calls
            .iter()
            .position(|(k, p)| k == kind && check(p))
            .unwrap()
    };
    let notice = at("taskOutputs", &|p| p["taskId"] == "symlinked");
    let warning = at("warn", &|p| p["title"] == "Not caching symlinked");
    let post_run = at("postRunSteps", &|p| {
        p["results"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["taskId"] == "symlinked")
    });
    assert!(
        notice < warning && warning < post_run,
        "{notice} {warning} {post_run}"
    );
    let stored: Vec<_> = host
        .remote_calls
        .borrow()
        .iter()
        .filter(|c| c.starts_with("store"))
        .cloned()
        .collect();
    assert_eq!(stored, ["store h-b"]);
}

#[test]
fn js_remote_cache_read_failures_warn_and_run_the_task() {
    let host = FakeHost {
        remote_hits: Some(HashMap::new()),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        true,
        false,
        &[("err", NONE)],
        1,
        false,
    );
    assert_eq!(post_run_results(&host)["err"].0["status"], "success");
    assert_eq!(
        *host.warnings.borrow(),
        ["Failed to read from the remote cache for err"]
    );
}

#[test]
fn a_js_remote_cache_throw_stops_the_run() {
    let host = FakeHost {
        remote_hits: Some(HashMap::new()),
        failing_calls: vec!["remoteCacheRetrieve"],
        ..Default::default()
    };
    let (_host, o) = orchestrator(host, Arc::default(), true, false, &[("a", NONE)], 1, false);
    let Err(err) = block_on(o.run()) else {
        panic!("the run went on");
    };
    assert!(
        format!("{err:#}").contains("remoteCacheRetrieve failed"),
        "{err:#}"
    );
}

#[test]
fn a_planned_task_prints_before_its_cache_write_finishes() {
    let events = Arc::new(Mutex::new(vec![]));
    let cache = Arc::new(FakeCache {
        put_delay: Duration::from_millis(200),
        events: Some(Arc::clone(&events)),
        ..Default::default()
    });
    let host = FakeHost {
        events: Some(Arc::clone(&events)),
        ..Default::default()
    };
    run_on(host, cache, true, false, &[("a", NONE)], 1, false);
    let events = events.lock().unwrap();
    assert!(
        position(&events, "printTaskTerminalOutput a") < position(&events, "put h-a"),
        "{events:#?}"
    );
}

#[test]
fn hits_are_restored_unless_the_daemon_has_their_outputs() {
    let cache = Arc::new(FakeCache {
        hits: HashMap::from([
            ("h-copied".to_string(), (0, "c".to_string())),
            ("h-kept".to_string(), (0, "k".to_string())),
        ]),
        ..Default::default()
    });
    let host = FakeHost {
        daemon: true,
        ..Default::default()
    };
    let host = run_on(
        host,
        cache,
        true,
        true,
        &[("copied", NONE), ("kept", NONE)],
        2,
        false,
    );
    let results = post_run_results(&host);
    assert_eq!(results["copied"].0["status"], "local-cache");
    assert_eq!(results["kept"].0["status"], "local-cache-kept-existing");
    // Only restored outputs are recorded, with the files the restore wrote
    let recorded = serde_json::to_value(&*host.recorded.borrow()).unwrap();
    assert_eq!(
        recorded,
        json!([{
            "outputs": ["{projectRoot}/dist"],
            "hash": "h-copied",
            "files": [{ "path": "out", "stamp": "1:1" }],
        }])
    );
    // Before `endTasks`, as `postRunSteps` records them
    let log = host.log.borrow();
    assert!(
        position(&log, "daemonRecord h-copied") < position(&log, "postRunSteps copied,kept"),
        "{log:#?}"
    );
}

#[test]
fn a_hit_that_cannot_be_restored_fails_alone_and_leaves_its_entry_as_it_was() {
    let cache = Arc::new(FakeCache {
        hits: HashMap::from([
            ("h-unrestorable".to_string(), (0, "u".to_string())),
            ("h-copied".to_string(), (0, "c".to_string())),
        ]),
        ..Default::default()
    });
    let host = FakeHost {
        daemon: true,
        ..Default::default()
    };
    let host = run_on(
        host,
        cache.clone(),
        true,
        true,
        &[("unrestorable", NONE), ("copied", NONE)],
        2,
        false,
    );
    let results = post_run_results(&host);
    assert_eq!(results["unrestorable"].0["status"], "failure");
    assert_eq!(results["copied"].0["status"], "local-cache");
    // Its cached log is not replaced by the error, nor its outputs recorded
    assert_eq!(cache.kept.lock().unwrap().get("h-unrestorable"), None);
    let recorded: Vec<String> = host
        .recorded
        .borrow()
        .iter()
        .map(|r| r.hash.clone())
        .collect();
    assert_eq!(recorded, ["h-copied"]);
}

#[test]
fn a_planned_task_prints_before_the_daemon_records_its_outputs() {
    let host = FakeHost {
        daemon: true,
        ..Default::default()
    };
    let host = run_on(host, Arc::default(), false, true, &[("a", NONE)], 1, false);
    let log = host.log.borrow();
    let (printed, recorded, ended) = (
        position(&log, "printTaskTerminalOutput a"),
        position(&log, "daemonRecord h-a"),
        position(&log, "postRunSteps a"),
    );
    assert!(printed < recorded && recorded < ended, "{log:#?}");
    assert_eq!(host.recorded.borrow()[0].files, None);
}

#[test]
fn a_cache_entry_stays_pinned_until_its_upload_ends() {
    let events = Arc::new(Mutex::new(vec![]));
    let cache = Arc::new(FakeCache {
        events: Some(Arc::clone(&events)),
        ..Default::default()
    });
    let remote = Rc::new(FakeRemote {
        events: Some(Arc::clone(&events)),
        ..Default::default()
    });
    let host = FakeHost {
        http: Some(remote),
        ..Default::default()
    };
    run_on(host, cache, true, false, &[("a", NONE)], 1, false);
    let events = events.lock().unwrap();
    assert_eq!(
        *events,
        ["pin h-a", "put h-a", "store h-a", "unpin h-a"],
        "{events:#?}"
    );
}

#[test]
fn http_cache_misses_are_fetched_and_stored_without_the_host() {
    let cache = Arc::new(FakeCache {
        hits: HashMap::from([("h-a".to_string(), (0, "cached a".to_string()))]),
        ..Default::default()
    });
    let remote = Rc::new(FakeRemote {
        hits: HashMap::from([
            ("h-b".to_string(), (0, "remote b".to_string())),
            ("h-linked".to_string(), (0, "remote linked".to_string())),
        ]),
        ..Default::default()
    });
    let host = FakeHost {
        http: Some(Rc::clone(&remote)),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::clone(&cache),
        true,
        false,
        &[("a", NONE), ("b", NONE), ("linked", NONE), ("c", NONE)],
        4,
        false,
    );
    assert!(
        !host
            .log
            .borrow()
            .iter()
            .any(|l| l.starts_with("remoteCache")),
        "{:#?}",
        host.log.borrow()
    );
    let results = post_run_results(&host);
    assert_eq!(results["b"].0["status"], "remote-cache");
    assert_eq!(results["b"].0["terminalOutput"], "remote b");
    assert_eq!(results["linked"].0["status"], "success");
    assert_eq!(results["c"].0["status"], "success");
    assert_eq!(
        *host.warnings.borrow(),
        ["Ignoring the remote cache result for linked"]
    );

    // Only local misses are fetched
    let mut fetched = remote.retrieves.borrow().clone();
    fetched.sort();
    assert_eq!(fetched, ["h-b", "h-c", "h-linked"]);
    let mut stored = remote.stores.borrow().clone();
    stored.sort();
    assert_eq!(stored, ["h-c", "h-linked"]);
}

#[test]
fn http_cache_read_failures_warn_and_run_the_task() {
    let remote = Rc::new(FakeRemote {
        retrieve_failure: Some(napi::Status::GenericFailure),
        ..Default::default()
    });
    let host = FakeHost {
        http: Some(Rc::clone(&remote)),
        ..Default::default()
    };
    let host = run_on(host, Arc::default(), true, false, &[("a", NONE)], 1, false);
    assert_eq!(
        *host.warnings.borrow(),
        ["Failed to read from the remote cache for a"]
    );
    assert_eq!(post_run_results(&host)["a"].0["status"], "success");
    // A failed read isn't retried
    assert_eq!(*remote.retrieves.borrow(), ["h-a"]);
    assert_eq!(*remote.stores.borrow(), ["h-a"]);
}

#[test]
#[should_panic(expected = "the server is down")]
fn a_fatal_http_cache_error_stops_the_run() {
    let host = FakeHost {
        http: Some(Rc::new(FakeRemote {
            retrieve_failure: Some(napi::Status::InvalidArg),
            ..Default::default()
        })),
        ..Default::default()
    };
    run_on(host, Arc::default(), true, false, &[("a", NONE)], 1, false);
}

#[test]
fn a_task_whose_results_cannot_be_stored_fails_without_storing_the_failure() {
    // As a fatal upload error, with no retries to wait out
    let cache = Arc::new(FakeCache {
        failing: vec!["pin"],
        ..Default::default()
    });
    let remote = Rc::new(FakeRemote::default());
    let host = FakeHost {
        http: Some(Rc::clone(&remote)),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::clone(&cache),
        true,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    let (a, _) = &post_run_results(&host)["a"];
    assert_eq!(a["status"], "failure");
    assert_eq!(a["terminalOutput"], "the disk is full");
    assert!(remote.stores.borrow().is_empty());
}

#[test]
fn http_cache_hits_are_applied_one_at_a_time() {
    let cache = Arc::new(FakeCache {
        apply_delay: Duration::from_millis(50),
        ..Default::default()
    });
    let remote = Rc::new(FakeRemote {
        hits: ["a", "b", "c"]
            .map(|id| (format!("h-{id}"), (0, format!("remote {id}"))))
            .into(),
        ..Default::default()
    });
    let host = FakeHost {
        http: Some(remote),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::clone(&cache),
        true,
        false,
        &[("a", NONE), ("b", NONE), ("c", NONE)],
        3,
        false,
    );
    assert_eq!(post_run_results(&host)["c"].0["status"], "remote-cache");
    // Outputs may nest, as `dist` and `dist/docs`
    assert_eq!(cache.most_applying.load(Ordering::SeqCst), 1);
}

#[test]
fn a_failed_upload_is_retried() {
    let remote = Rc::new(FakeRemote {
        store_failures: Cell::new(2),
        ..Default::default()
    });
    let host = FakeHost {
        http: Some(Rc::clone(&remote)),
        ..Default::default()
    };
    let host = run_on(host, Arc::default(), true, false, &[("a", NONE)], 1, false);
    assert_eq!(*remote.stores.borrow(), ["h-a", "h-a", "h-a"]);
    assert!(host.warnings.borrow().is_empty());
}

#[test]
fn a_rejected_upload_fails_only_its_task_and_each_stored_task_keeps_its_log() {
    let remote = Rc::new(FakeRemote {
        rejected: vec!["h-b"],
        ..Default::default()
    });
    let host = FakeHost {
        http: Some(Rc::clone(&remote)),
        ..Default::default()
    };
    let cache = Arc::new(FakeCache::default());
    let tasks = [("a", NONE), ("b", NONE), ("c", NONE)];
    let (host, o) = orchestrator(host, Arc::clone(&cache), true, false, &tasks, 1, false);
    // As a batch's results come
    let results: Vec<TaskResult> = tasks
        .iter()
        .map(|(id, _)| TaskResult {
            task_id: id.to_string(),
            status: TaskStatus::Success,
            code: 0,
            terminal_output: Some(format!("log of {id}")),
        })
        .collect();
    block_on(async {
        o.init().await.unwrap();
        o.post_run_steps(&results, true, 0).await.unwrap();
    });
    let posted = post_run_results(&host);
    let status = |id: &str| posted[id].0["status"].clone();
    assert_eq!(
        [status("a"), status("b"), status("c")],
        ["success", "failure", "success"]
    );
    assert_eq!(posted["b"].0["terminalOutput"], "Unauthorized: bad token");
    // Each was stored locally, so no log is written over
    assert!(cache.kept.lock().unwrap().is_empty());
}

#[test]
fn uploads_are_not_capped_by_parallel() {
    let remote = Rc::new(FakeRemote {
        store_delay: Duration::from_millis(50),
        ..Default::default()
    });
    let host = FakeHost {
        http: Some(Rc::clone(&remote)),
        ..Default::default()
    };
    let tasks = [("a", NONE), ("b", NONE), ("c", NONE)];
    let (_host, o) = orchestrator(host, Arc::default(), true, false, &tasks, 1, false);
    let results: Vec<TaskResult> = tasks
        .iter()
        .map(|(id, _)| TaskResult {
            task_id: id.to_string(),
            status: TaskStatus::Success,
            code: 0,
            terminal_output: Some(String::new()),
        })
        .collect();
    let (cached, failed) = block_on(async {
        o.init().await.unwrap();
        o.cache_results(&results).await
    });
    assert!(failed.is_empty());
    assert_eq!(cached.len(), 3);
    // As a batch's would, with JS's Promise.all
    assert_eq!(remote.most_storing.get(), 3);
}

#[test]
fn a_finished_run_prunes_the_cache_and_a_stopped_one_does_not() {
    for stop in [false, true] {
        let cache = Arc::new(FakeCache::default());
        let (_, o) = orchestrator(
            FakeHost::default(),
            Arc::clone(&cache),
            false,
            false,
            &[("a", NONE)],
            1,
            false,
        );
        block_on(async {
            o.init().await.unwrap();
            o.run_loops(1, 0).await.unwrap();
            if stop {
                o.request_stop();
            }
            o.finish().await.unwrap();
        });
        assert_eq!(
            cache.finished_runs.load(Ordering::SeqCst),
            usize::from(!stop)
        );
    }
}

#[test]
fn a_run_task_s_output_is_left_at_its_path_and_recorded() {
    let (host, result) = run_one("a");
    let output = output_of(&result).to_string();
    assert_eq!(kept(&host, "a"), Some(output.clone()));
    let cache = host.cache.borrow().clone().unwrap();
    assert_eq!(
        *cache.recorded.lock().unwrap(),
        [("h-a".to_string(), output.len() as u64)]
    );
}

#[test]
fn in_ci_without_a_remote_cache_unindexed_cache_files_warn() {
    for ci in [true, false] {
        let cache = Arc::new(FakeCache {
            out_of_sync: true,
            ..Default::default()
        });
        let host = FakeHost {
            ci,
            ..Default::default()
        };
        let host = run_on(
            host,
            Arc::clone(&cache),
            true,
            false,
            &[("a", NONE)],
            1,
            false,
        );
        let warned = host
            .warnings
            .borrow()
            .contains(&"Unrecognized Cache Artifacts".to_string());
        assert_eq!(warned, ci);
        assert_eq!(cache.sync_checks.load(Ordering::SeqCst), ci as usize);
    }
}

#[test]
fn a_remote_cache_skips_the_unindexed_cache_files_check() {
    let cache = Arc::new(FakeCache {
        out_of_sync: true,
        ..Default::default()
    });
    let host = FakeHost {
        ci: true,
        remote_hits: Some(HashMap::new()),
        ..Default::default()
    };
    run_on(
        host,
        Arc::clone(&cache),
        true,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    assert_eq!(cache.sync_checks.load(Ordering::SeqCst), 0);
}

/// `a` hits, and its lookup takes 300 ms
fn slow_lookup(tasks: &[(&str, &[&str])]) -> Rc<FakeHost> {
    let cache = Arc::new(FakeCache {
        hits: HashMap::from([("h-a".to_string(), (0, "cached a".to_string()))]),
        get_delay: Duration::from_millis(300),
        ..Default::default()
    });
    run_on(FakeHost::default(), cache, true, false, tasks, 1, false)
}

fn line_at(log: &[String], line: &str) -> usize {
    log.iter()
        .position(|l| l == line)
        .unwrap_or_else(|| panic!("no {line}: {log:#?}"))
}

#[test]
fn a_slow_cache_lookup_does_not_hold_up_a_task_with_nothing_to_look_up() {
    let host = slow_lookup(&[("a", NONE), ("uncached1", NONE), ("uncached2", NONE)]);
    let log = host.log.borrow();
    assert!(
        line_at(&log, "startTasks uncached1") < line_at(&log, "startTasks a"),
        "{log:#?}"
    );
    let results = post_run_results(&host);
    assert_eq!(results["a"].0["status"], "local-cache-kept-existing");
    assert_eq!(results["uncached1"].0["status"], "success");
    assert_eq!(results["uncached2"].0["status"], "success");
}

#[test]
fn the_last_task_waits_for_a_lookup_that_decides_it_is_last() {
    // Dispatched beside the lookup, it would not get the last task's pty
    let host = slow_lookup(&[("a", NONE), ("uncached", NONE)]);
    let log = host.log.borrow();
    assert!(
        line_at(&log, "postRunSteps-done a") < line_at(&log, "startTasks uncached"),
        "{log:#?}"
    );
}

#[test]
fn misses_dispatch_while_the_hits_restore() {
    let cache = Arc::new(FakeCache {
        hits: HashMap::from([("h-a".to_string(), (0, "cached a".to_string()))]),
        restore_delay: Duration::from_millis(300),
        ..Default::default()
    });
    let tasks: &[(&str, &[&str])] = &[("a", NONE), ("b", NONE), ("c", NONE)];
    let host = run_on(FakeHost::default(), cache, true, true, tasks, 1, false);
    let log = host.log.borrow();
    assert!(
        line_at(&log, "startTasks b") < line_at(&log, "postRunSteps-done a"),
        "{log:#?}"
    );
    let results = post_run_results(&host);
    assert_eq!(results["a"].0["status"], "local-cache");
    assert_eq!(results["b"].0["status"], "success");
}
