use super::*;
use crate::native::project_graph::hashing::{Project, Target};
use crate::native::tasks::types::TaskTarget;

fn task(id: &str, continuous: bool) -> Task {
    let (project, target) = id.split_once(':').unwrap();
    Task {
        id: id.into(),
        target: TaskTarget {
            project: project.into(),
            target: target.into(),
            configuration: None,
        },
        continuous: Some(continuous),
        ..Default::default()
    }
}

fn edge(id: &str, wait_for: Option<&str>) -> TaskGraphEdge {
    TaskGraphEdge {
        id: id.into(),
        wait_for: wait_for.map(Into::into),
        inputs: None,
    }
}

#[test]
fn finds_the_env_owner_target_as_get_owner_target_for_task_does() {
    let target = |non_atomized: Option<&str>| Target {
        non_atomized_target: non_atomized.map(Into::into),
        ..Default::default()
    };
    let graph = HashingProjectGraph {
        nodes: IndexMap::from([(
            "app".to_string(),
            Project {
                targets: IndexMap::from([
                    ("e2e-ci--a".into(), target(None)),
                    ("e2e-ci--b".into(), target(Some("e2e"))),
                    ("other".into(), target(None)),
                ]),
                target_groups: Some(vec![
                    vec!["other".into()],
                    vec!["e2e-ci--a".into(), "missing".into(), "e2e-ci--b".into()],
                ]),
                ..Default::default()
            },
        )]),
        ..Default::default()
    };
    assert_eq!(
        graph.env_owner_target(&task("app:e2e-ci--a", false)),
        Some(("e2e-ci--b".into(), "e2e".into()))
    );
    assert_eq!(graph.env_owner_target(&task("app:other", false)), None);
    assert_eq!(graph.env_owner_target(&task("gone:x", false)), None);
}

#[test]
fn reads_a_log_probe_as_pipe_output_capture_does() {
    let graph = |ready_when: serde_json::Value| HashingProjectGraph {
        nodes: IndexMap::from([(
            "app".to_string(),
            Project {
                targets: IndexMap::from([(
                    "serve".into(),
                    Target {
                        ready_when: Some(ready_when),
                        ..Default::default()
                    },
                )]),
                ..Default::default()
            },
        )]),
        ..Default::default()
    };
    let logs = graph(serde_json::json!({ "logMatches": null }));
    assert!(logs_ready(&logs, &task("app:serve", true)));
    assert!(!logs_ready(&logs, &task("app:serve", false)));
    let url = graph(serde_json::json!({ "url": "http://localhost" }));
    assert!(!logs_ready(&url, &task("app:serve", true)));
}

#[test]
fn batches_only_where_the_schedule_may() {
    assert!(!may_batch(None, None, false));
    assert!(may_batch(None, None, true));
    assert!(may_batch(Some(true), None, false));
    assert!(!may_batch(Some(false), None, true));
    assert!(may_batch(None, Some("true"), false));
    assert!(!may_batch(Some(true), Some("false"), true));
}

#[test]
fn streams_output_as_should_stream_output_does() {
    let streams = Streams {
        static_style: false,
        prints_task_output: true,
        tui_enabled: false,
        env: None,
        initiating_project: Some("app"),
    };
    assert!(streams.of(&task("app:build", false), false));
    assert!(!streams.of(&task("lib:build", false), false));
    assert!(streams.of(&task("lib:build", true), false));
    assert!(streams.of(&task("lib:serve", false), false));
    assert!(streams.of(&task("lib:build-watch", false), false));
    assert!(streams.of(&task("lib:build", false), true));
    let summary = Streams {
        prints_task_output: false,
        ..streams
    };
    assert!(!summary.of(&task("app:build", false), false));
    assert!(summary.of(&task("lib:serve", true), false));
    let forced = Streams {
        env: Some("true".into()),
        ..summary
    };
    assert!(!forced.of(&task("lib:build", false), false));
    let forced = Streams {
        prints_task_output: true,
        ..forced
    };
    assert!(forced.of(&task("lib:build", false), false));
    let tui = Streams {
        tui_enabled: true,
        ..forced
    };
    assert!(!tui.of(&task("app:build", false), false));
    let static_style = Streams {
        static_style: true,
        tui_enabled: false,
        ..tui
    };
    assert!(!static_style.of(&task("lib:serve", true), false));
}

fn upfront(hashes: &[(&str, &str)]) -> UpfrontHashing {
    UpfrontHashing {
        envs: Default::default(),
        hashes: (hashes.iter())
            .map(|(id, hash)| (id.to_string(), hash.to_string()))
            .collect(),
        skip_hash_details: false,
    }
}

fn graph_of(ids: &[&str]) -> TaskGraph {
    TaskGraph {
        roots: vec![],
        tasks: ids
            .iter()
            .map(|id| (id.to_string(), task(id, false)))
            .collect(),
        dependencies: HashMap::new(),
        continuous_dependencies: HashMap::new(),
    }
}

#[test]
fn takes_the_hashes_js_lists_over_the_up_front_ones() {
    let full = graph_of(&["a:b", "c:b"]);
    let listed = vec![None, Some("listed".to_string())];
    let upfront = upfront(&[("a:b", "upfront")]);

    let hashes = run_hashes(&full, None, Some(listed.clone()), Some(&upfront), vec![]);

    assert_eq!(hashes, listed);
}

#[test]
fn takes_the_up_front_hashes_but_for_the_ones_js_changed_since() {
    let full = graph_of(&["a:b", "c:b", "d:b", "e:b"]);
    let upfront = upfront(&[("a:b", "kept"), ("c:b", "stale"), ("d:b", "cleared")]);
    let changed = |task_id: &str, hash: Option<&str>| ChangedHash {
        task_id: task_id.into(),
        hash: hash.map(Into::into),
    };
    let changed = vec![
        changed("c:b", Some("set-in-js")),
        changed("d:b", None),
        changed("e:b", Some("only-in-js")),
    ];

    let hashes = run_hashes(&full, None, None, Some(&upfront), changed);

    let hash = |h: &str| Some(h.to_string());
    assert_eq!(
        hashes,
        [hash("kept"), hash("set-in-js"), None, hash("only-in-js")]
    );
}

#[test]
fn lists_the_up_front_hashes_in_the_order_of_the_run_tasks() {
    let full = graph_of(&["a:b", "c:b", "d:b"]);
    let upfront = upfront(&[("a:b", "ha"), ("d:b", "hd")]);
    let run = [task("d:b", false), task("x:b", false), task("a:b", false)];

    let hashes = run_hashes(&full, Some(&run), None, Some(&upfront), vec![]);

    assert_eq!(
        hashes,
        [Some("hd".to_string()), None, Some("ha".to_string())]
    );
    assert_eq!(
        run_hashes(&full, Some(&run), None, None, vec![]),
        [None, None, None]
    );
}

#[test]
fn selects_the_run_graph_as_prune_to_selected_tasks_does() {
    let mut full = TaskGraph {
        roots: vec!["a:b".into()],
        tasks: Default::default(),
        dependencies: HashMap::new(),
        continuous_dependencies: HashMap::new(),
    };
    for id in ["a:b", "c:b", "d:b"] {
        full.tasks.insert(id.into(), task(id, false));
        full.continuous_dependencies.insert(id.into(), vec![]);
    }
    full.dependencies.insert("a:b".into(), vec![]);
    full.dependencies
        .insert("c:b".into(), vec![edge("a:b", None)]);
    full.dependencies
        .insert("d:b".into(), vec![edge("a:b", None), edge("c:b", None)]);

    // The caller's own copy, not the full graph's
    let own = Task {
        outputs: vec!["dist/d".into()],
        cache: true,
        ..task("d:b", true)
    };
    let run = run_graph(
        &full,
        Some(vec![own, task("c:b", false), task("x:b", false)]),
        vec![Some("h".into()), None, None],
    )
    .unwrap();

    assert_eq!(run.tasks.keys().collect::<Vec<_>>(), ["d:b", "c:b", "x:b"]);
    assert_eq!(run.roots, ["c:b", "x:b"]);
    assert_eq!(run.dependencies["d:b"], [edge("c:b", None)]);
    assert!(run.dependencies["x:b"].is_empty());
    assert_eq!(run.tasks["d:b"].outputs, ["dist/d"]);
    assert!(run.tasks["d:b"].cache);
    assert_eq!(run.tasks["d:b"].continuous, Some(true));
    assert_eq!(run.tasks["d:b"].hash.as_deref(), Some("h"));
    assert!(run.tasks["c:b"].hash.is_none());
    assert_eq!(
        run_graph(&full, None, vec![None; 3]).unwrap().roots,
        ["a:b"]
    );
}

#[test]
fn pairs_the_inputs_js_sends_with_the_graph_s_ready_when() {
    let mut project_graph = HashingProjectGraph::default();
    let project = project_graph.nodes.entry("app".into()).or_default();
    project.targets.insert(
        "serve".into(),
        Target {
            ready_when: Some(serde_json::json!({ "port": "{options.port}" })),
            ..Default::default()
        },
    );
    let schemas = [Some(Arc::new(
        serde_json::from_str::<JsValue>(r#"{ "properties": {} }"#).unwrap(),
    ))];
    let json = serde_json::json!({
        "overrides": {}, "configuration": "", "options": { "port": 4400 },
        "runCommands": false, "schema": 0,
        "projectRoot": "", "projectName": "app", "relativeCwd": "",
    })
    .to_string();

    let (has_config, inputs) =
        inputs_of(&project_graph, &schemas, &task("app:serve", true), || {
            Some(json.clone())
        });
    assert!(has_config);
    assert!(matches!(inputs.unwrap().config, Ok(ReadyWhen::Port { .. })));
    // What JS could not send still has a config, for the error it reports
    let (has_config, inputs) =
        inputs_of(&project_graph, &schemas, &task("app:serve", true), || None);
    assert!(has_config && inputs.is_none());
    // `getReadyWhenConfig` reads only continuous tasks
    let (has_config, inputs) =
        inputs_of(&project_graph, &schemas, &task("app:serve", false), || {
            Some(json)
        });
    assert!(!has_config && inputs.is_none());
}

#[test]
fn reads_readiness_from_the_full_graph() {
    let target = |ready_when: Option<Value>| Target {
        ready_when,
        ..Default::default()
    };
    let project_graph = HashingProjectGraph {
        nodes: IndexMap::from([(
            "app".to_string(),
            Project {
                targets: IndexMap::from([
                    (
                        "signal".into(),
                        target(Some(serde_json::json!({ "signal": true }))),
                    ),
                    (
                        "port".into(),
                        target(Some(serde_json::json!({ "port": 1 }))),
                    ),
                    ("plain".into(), target(None)),
                    ("e2e".into(), target(None)),
                    ("other".into(), target(None)),
                ]),
                ..Default::default()
            },
        )]),
        ..Default::default()
    };
    let mut full = TaskGraph {
        roots: vec![],
        tasks: Default::default(),
        dependencies: HashMap::new(),
        continuous_dependencies: HashMap::new(),
    };
    for (id, continuous) in [
        ("app:e2e", false),
        ("app:other", false),
        ("app:signal", true),
        ("app:port", true),
        ("app:plain", true),
    ] {
        full.tasks.insert(id.into(), task(id, continuous));
    }
    full.continuous_dependencies.insert(
        "app:e2e".into(),
        vec![
            edge("app:signal", Some("ready")),
            edge("app:port", Some("ready")),
            edge("app:plain", Some("ready")),
            edge("app:other", None),
        ],
    );
    full.continuous_dependencies
        .insert("app:other".into(), vec![edge("app:port", Some("ready"))]);
    let graph = IndexedTaskGraph::from_parts(
        vec![task("app:e2e", false)],
        vec![],
        vec![vec![]],
        vec![vec![]],
    )
    .unwrap();

    let r = Readiness::of(&graph, &full, &project_graph);

    assert_eq!(
        r.ready_producers["app:e2e"],
        ["app:signal", "app:port", "app:plain"]
    );
    assert!(!r.ready_producers.contains_key("app:other"));
    assert_eq!(r.probed_producers["app:e2e"], ["app:signal", "app:port"]);
    assert_eq!(r.probed_producers["app:other"], ["app:port"]);
    assert_eq!(
        r.waited_producers,
        HashSet::from(["app:signal", "app:port", "app:plain"].map(String::from))
    );
    assert_eq!(
        r.ready_url_producers,
        HashSet::from(["app:signal".to_string()])
    );
    // `readyWhen` counts only on a continuous task
    assert!(r.ready_when(&task("app:signal", false)).is_none());
    assert!(r.ready_when(&task("app:signal", true)).is_some());
}

#[test]
fn resolves_parallel_as_get_thread_pool_size_does() {
    let text = |t: &str| Some(Either3::C(t.to_string()));
    assert_eq!(discrete_parallel(Some(Either3::A(5.0)), None), 5);
    assert_eq!(discrete_parallel(Some(Either3::B(false)), None), 1);
    assert_eq!(discrete_parallel(text("false"), None), 1);
    assert_eq!(discrete_parallel(None, None), 3);
    assert_eq!(discrete_parallel(Some(Either3::B(true)), None), 3);
    assert_eq!(discrete_parallel(text(""), Some(Either::A(7.0))), 7);
    assert_eq!(
        discrete_parallel(text("true"), Some(Either::B("4".into()))),
        4
    );
    assert_eq!(discrete_parallel(None, Some(Either::A(0.0))), 3);
    assert_eq!(discrete_parallel(text("6"), None), 6);
}
