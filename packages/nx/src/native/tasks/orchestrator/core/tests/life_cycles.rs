//! Task slots, the Rust life cycles and estimates

use super::*;

#[test]
fn a_finished_task_frees_its_slot_before_its_post_run_steps_settle() {
    let log = run(&[("a", NONE), ("b", NONE), ("c", NONE)], 2, false, POST_RUN);
    let first_done =
        position(&log, "postRunSteps-done a").min(position(&log, "postRunSteps-done b"));
    assert!(started(&log, "c") < first_done, "{log:#?}");
}

#[test]
fn the_rust_life_cycles_hear_each_task_with_the_times_js_gives_it() {
    use crate::native::tasks::orchestrator::life_cycles::{
        LifeCycleSet, LifeCyclesOptions, tests::iso,
    };
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("run.json");
    let profile = dir.path().join("profile.json");
    let life_cycles = LifeCycleSet::new(
        LifeCyclesOptions {
            run_information_path: path.to_string_lossy().into(),
            command: "nx run-many -t t".into(),
            verbose: false,
            timings: true,
            profile_file: Some(profile.to_string_lossy().into()),
        },
        None,
    );
    life_cycles.start_command();
    let host = FakeHost {
        life_cycles: Some(life_cycles.clone()),
        // A fork JSON cannot carry fails before it starts
        executor_names: HashMap::from([("bad".into(), Some("@nx/fake:exec".into()))]),
        ..Default::default()
    };
    let cache = Arc::new(FakeCache {
        hits: HashMap::from([("h-hit".to_string(), (0, "cached".to_string()))]),
        ..Default::default()
    });
    let host = run_on(
        host,
        cache,
        true,
        false,
        &[
            ("a", NONE),
            ("hit", NONE),
            ("bad", NONE),
            ("serve-crash", NONE),
            ("slow", &["~serve-crash"]),
            ("fail-b", &["a"]),
            ("c", &["fail-b"]),
        ],
        3,
        false,
    );
    let end = life_cycles.end_command();

    assert_eq!(end.error, None);
    assert!(
        end.writes[0]
            .text
            .starts_with("Task Execution Timings:\n{\n"),
        "{}",
        end.writes[0].text
    );
    let run: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    let tasks: HashMap<&str, &Value> = run["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| (t["taskId"].as_str().unwrap(), t))
        .collect();
    // A skipped task never starts, and is not reported
    let mut ids: Vec<&str> = tasks.keys().copied().collect();
    ids.sort();
    assert_eq!(ids, ["a", "bad", "fail-b", "hit", "serve-crash", "slow"]);
    // The tasks JS's task results hear of
    let mut reported: Vec<String> = js_task_results(&host)
        .into_iter()
        .map(|(id, _)| id)
        .collect();
    reported.sort();
    assert_eq!(reported, ids);
    let payloads = |kind: &str| -> Vec<Value> {
        host.calls
            .borrow()
            .iter()
            .filter(|(k, _)| k == kind)
            .map(|(_, payload)| payload.clone())
            .collect()
    };
    let field = |id: &str, key: &str| tasks[id][key].as_str().unwrap().to_string();
    // Each end is the stamp JS was handed: a stopped task's, else its post-run's
    for id in ids {
        let set_end = ["endTasks", "postRunSteps"]
            .into_iter()
            .flat_map(payloads)
            .flat_map(|p| p["times"].as_array().cloned().unwrap_or_default())
            .find(|t| t["taskId"] == id)
            .map(|t| {
                // A stop keeps JS's start
                assert!(t.get("startTime").is_none(), "{id}");
                t["endTime"].as_f64().unwrap()
            });
        let post_run = payloads("postRunSteps")
            .into_iter()
            .find(|p| {
                p["results"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|r| r["taskId"] == id)
            })
            .map(|p| p["endedAt"].as_f64().unwrap());
        let ended = set_end
            .or(post_run)
            .unwrap_or_else(|| panic!("no end for {id}"));
        assert_eq!(field(id, "endTime"), iso(ended), "{id}");
    }
    let started = payloads("startTasks")
        .into_iter()
        .find(|p| p["taskIds"][0] == "a")
        .unwrap();
    assert_eq!(
        field("a", "startTime"),
        iso(started["startTime"].as_f64().unwrap())
    );
    let hit_start = payloads("startCacheHits")
        .into_iter()
        .find_map(|p| p["start"]["startTime"].as_f64())
        .unwrap();
    assert_eq!(field("hit", "startTime"), iso(hit_start));
    assert_eq!(tasks["hit"]["status"], json!(0));
    let profile: Value = serde_json::from_str(&std::fs::read_to_string(&profile).unwrap()).unwrap();
    let thread_names = profile
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["name"] == "thread_name")
        .count();
    assert!(thread_names > 0, "{profile:#}");

    let summary = life_cycles
        .performance_summary(
            &crate::native::tasks::orchestrator::life_cycles::PerformanceEnv {
                hash_windows: vec![],
                skip_nx_cache: false,
                remote_cache_enabled: false,
                cloud_opted_out: false,
                is_ci: false,
                distributing: false,
                cores: 4.0,
            },
        )
        .expect("a summary, from each task's start and end");
    assert_eq!(summary.parallel, 3.0);
    assert_eq!(summary.cache_hits, 1);
    assert!(
        summary.failed_tasks.contains(&"fail-b".to_string()),
        "{summary:?}"
    );
}

#[test]
fn the_rust_life_cycles_hear_the_run_start() {
    let (life_cycles, heard) = crate::native::tasks::orchestrator::life_cycles::tests::hearing();
    run_on(
        FakeHost {
            life_cycles: Some(life_cycles),
            ..Default::default()
        },
        Arc::default(),
        true,
        false,
        &[("a", NONE), ("b", &["a"])],
        2,
        false,
    );
    let heard = heard.lock().unwrap();
    assert_eq!(heard[0], "start_run 2");
}

/// Runs `a` through `run()`, the life cycles heard in the host's event log
fn run_command(
    failing_calls: Vec<&'static str>,
    life_cycles: Option<crate::native::tasks::orchestrator::life_cycles::LifeCycleSet>,
) -> (anyhow::Result<()>, Vec<String>) {
    let (heard_set, heard) = crate::native::tasks::orchestrator::life_cycles::tests::hearing();
    let (_host, o) = orchestrator(
        FakeHost {
            life_cycles: Some(life_cycles.unwrap_or(heard_set)),
            events: Some(heard.clone()),
            failing_calls,
            ..Default::default()
        },
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    let ran = block_on(o.run()).map(|_| ());
    let heard = heard.lock().unwrap().clone();
    (ran, heard)
}

#[test]
fn a_run_starts_and_ends_the_rust_life_cycles_after_js_s_command() {
    let (ran, heard) = run_command(vec![], None);
    ran.unwrap();
    assert_eq!(heard[..2], ["startCommand ", "start_command"], "{heard:?}");
    assert_eq!(
        heard[heard.len() - 2..],
        ["endCommand ", "end_command"],
        "{heard:?}"
    );
}

#[test]
fn the_runner_s_start_command_hears_get_thread_pool_size_s_counts() {
    let (host, o) = orchestrator(
        FakeHost {
            failing_calls: vec!["init"],
            ..Default::default()
        },
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("serve", NONE)],
        3,
        false,
    );
    let _ = block_on(o.run());
    assert_eq!(
        calls_of(&host, "startCommand"),
        [json!({ "total": 4, "discrete": 3 })]
    );
}

#[test]
fn a_failed_run_still_ends_the_command() {
    let (ran, heard) = run_command(vec!["init"], None);
    assert_eq!(ran.unwrap_err().to_string(), "init failed");
    assert_eq!(
        heard[heard.len() - 2..],
        ["endCommand ", "end_command"],
        "{heard:?}"
    );
}

#[test]
fn a_throwing_end_command_wins_and_skips_the_rust_end() {
    let (ran, heard) = run_command(vec!["init", "endCommand"], None);
    assert_eq!(ran.unwrap_err().to_string(), "endCommand failed");
    assert_eq!(
        heard.last().map(String::as_str),
        Some("endCommand "),
        "{heard:?}"
    );
}

#[test]
fn a_throwing_start_command_runs_nothing() {
    let (ran, heard) = run_command(vec!["startCommand"], None);
    assert_eq!(ran.unwrap_err().to_string(), "startCommand failed");
    assert_eq!(heard, ["startCommand "]);
}

/// Life cycles whose profiling throws: `NX_PROFILE` lies under a regular file
fn throwing_life_cycles(
    dir: &std::path::Path,
) -> (
    crate::native::tasks::orchestrator::life_cycles::LifeCycleSet,
    String,
) {
    use crate::native::tasks::orchestrator::life_cycles::{LifeCycleSet, LifeCyclesOptions};
    let blocker = dir.join("file");
    std::fs::write(&blocker, "").unwrap();
    let life_cycles = LifeCycleSet::new(
        LifeCyclesOptions {
            run_information_path: dir.join("run.json").to_string_lossy().into(),
            command: "nx run a:t".into(),
            verbose: false,
            timings: true,
            profile_file: Some(blocker.join("profile.json").to_string_lossy().into()),
        },
        None,
    );
    (life_cycles, blocker.to_string_lossy().into())
}

#[test]
fn a_rust_life_cycle_that_throws_stops_the_ones_after_it() {
    let dir = tempfile::tempdir().unwrap();
    let (life_cycles, blocker) = throwing_life_cycles(dir.path());
    life_cycles.start_command();
    let end = life_cycles.end_command();
    assert!(
        end.error
            .as_deref()
            .is_some_and(|e| e.contains(&format!("mkdir '{blocker}'"))),
        "{:?}",
        end.error
    );
    // Telemetry comes after profiling; timings before it
    assert_eq!(end.telemetry, None);
    let written: Vec<&str> = end.writes.iter().map(|w| w.text.as_str()).collect();
    assert_eq!(written, ["Task Execution Timings:\n{}\n"]);
}

#[test]
fn a_rust_end_that_throws_wins_over_the_run_s_error() {
    let dir = tempfile::tempdir().unwrap();
    let (life_cycles, blocker) = throwing_life_cycles(dir.path());
    let (ran, _) = run_command(vec!["init"], Some(life_cycles));
    let error = ran.unwrap_err().to_string();
    assert!(error.contains(&format!("mkdir '{blocker}'")), "{error}");
}

#[test]
fn the_rust_life_cycles_hear_a_batch_s_tasks_and_their_hashing() {
    let (life_cycles, heard) = crate::native::tasks::orchestrator::life_cycles::tests::hearing();
    let host = FakeHost {
        life_cycles: Some(life_cycles),
        batch_worker: Some(batch_worker(
            r#"read -r line <&3; echo '{"type":2,"results":{"a":{"success":true},"b":{"success":true}}}' >&3; cat <&3 >/dev/null"#,
        )),
        ..Default::default()
    };
    let (_host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("b", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.apply_from_cache_or_run_batch(true, batch_of(&[0, 1]), 0)
            .await
    })
    .unwrap();
    let heard = heard.lock().unwrap();
    assert!(heard.contains(&"batch a,b".to_string()), "{heard:?}");
    assert!(heard.contains(&"hashed".to_string()), "{heard:?}");
}

#[test]
fn a_task_keeps_its_slot_until_its_post_run_steps_settle_at_parallel_1() {
    let log = run(&[("a", NONE), ("b", NONE)], 1, false, POST_RUN);
    assert!(
        position(&log, "postRunSteps-done a") < started(&log, "b"),
        "{log:#?}"
    );
}

#[test]
fn with_bail_a_task_keeps_its_slot_until_its_post_run_steps_settle() {
    let log = run(&[("a", NONE), ("b", NONE), ("c", NONE)], 2, true, POST_RUN);
    let first_done =
        position(&log, "postRunSteps-done a").min(position(&log, "postRunSteps-done b"));
    assert!(first_done < started(&log, "c"), "{log:#?}");
}

#[test]
fn a_task_with_dependents_hands_its_slot_to_the_one_it_unblocks() {
    // a unblocks d, which ranks above x for having a dependent of its own
    let log = run(
        &[
            ("a", NONE),
            ("slow", NONE),
            ("x", NONE),
            ("d", &["a"]),
            ("e", &["d"]),
        ],
        2,
        false,
        POST_RUN,
    );
    assert!(started(&log, "d") < started(&log, "x"), "{log:#?}");
}

#[test]
fn estimates_come_from_task_history_not_the_host() {
    let graph = IndexedTaskGraph::from_parts(
        vec![Task {
            id: "app:build:prod".into(),
            target: TaskTarget {
                project: "app".into(),
                target: "build".into(),
                configuration: Some("prod".into()),
            },
            project_root: None,
            continuous: Some(false),
            parallelism: Some(true),
            cache: false,
            outputs: vec![],
            hash: Some("h".into()),
            ..Default::default()
        }],
        vec!["app:build:prod".into()],
        vec![vec![]],
        vec![vec![]],
    )
    .unwrap();
    let statics = vec![TaskStatic {
        batch_info: Ok((false, false)),
        has_ready_when_config: false,
        overrides_hash: String::new(),
        command_hash: None,
        env_owner_target: None,
        stream_output: false,
        run_commands_options: None,
        fork_message: None,
        direct_output: false,
        ready_when: None,
        batch_task_json: None,
    }];
    let host = Rc::new(FakeHost::default());
    let asked = Rc::new(RefCell::new(vec![]));
    let source = {
        let asked = Rc::clone(&asked);
        Box::new(move |targets: Vec<TaskTarget>| {
            asked.borrow_mut().extend(targets);
            Ok(HashMap::from([("app:build:prod".to_string(), 42.0)]))
        }) as EstimatesSource
    };
    let project_graph = Arc::new(project_graph(
        graph
            .tasks
            .iter()
            .map(|t| (t, Some("nx:run-commands".into()))),
    ));
    let o = Orchestrator::new(
        Rc::clone(&host) as Rc<dyn Host>,
        Arc::new(graph),
        OrchestratorConfig::default(),
        project_graph,
        statics,
        None,
        None,
        Some(source),
        Arc::new(FakeCache::default()),
        None,
        None,
    );
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    tokio::task::LocalSet::new().block_on(&runtime, async { o.init().await.unwrap() });

    assert_eq!(
        *asked.borrow(),
        vec![TaskTarget {
            project: "app".into(),
            target: "build".into(),
            configuration: Some("prod".into()),
        }]
    );
    assert_eq!(
        o.schedule.borrow().estimated_task_timings(),
        &HashMap::from([("app:build:prod".to_string(), 42.0)])
    );
}

#[test]
fn a_run_times_its_loops_for_the_task_execution_measure() {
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
        o.init().await.unwrap();
        assert!(o.execution_times().is_none());
        o.run_loops(1, 0).await.unwrap();
        assert!(o.execution_times().is_none());
        o.finish().await.unwrap();
    });
    let (since_start, since_end) = o.execution_times().unwrap();
    assert!(since_start >= since_end && since_end >= 0.0);
}
