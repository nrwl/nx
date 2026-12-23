//! Task envs: dotenv files, vaults, and envs that never settle

use super::*;
use crate::native::tasks::task_env::{DotEnvTarget, EnvsReadUpfront, TaskEnvBuilder};

#[test]
fn a_task_whose_dotenv_vault_rust_cannot_decrypt_fails_before_it_starts() {
    for id in ["a", "fork"] {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::write(workspace.path().join(".env"), "A=1").unwrap();
        std::fs::write(workspace.path().join(".env.vault"), "").unwrap();
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            process_env: vars(&[("PATH", "/usr/bin:/bin"), ("DOTENV_KEY", "k")]),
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
            |config, _| config.notify_task_pids = true,
        );
        block_on(async {
            o.init().await.unwrap();
            o.run_loops(1, 0).await.unwrap();
        });
        let log = host.log.borrow().clone();
        assert!(
            !log.iter().any(|l| l.starts_with("taskProcessStarted")),
            "{log:#?}"
        );
        let (result, _) = &post_run_results(&host)[id];
        assert_eq!(result["status"], "failure");
        let output = result["terminalOutput"].as_str().unwrap();
        assert!(
            output.contains("does not decrypt dotenv vaults"),
            "{output:?}"
        );
    }
}

#[test]
fn an_atomized_task_loads_its_target_groups_env_files() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join(".env.e2e-ci"), "GROUP=g").unwrap();
    std::fs::write(workspace.path().join(".env.t"), "OWN=t").unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("NX_LOAD_DOT_ENV_FILES", "true")]),
        hashing: Some(Arc::default()),
        env_owner_targets: HashMap::from([(
            "unhashed".to_string(),
            ("e2e-ci--a".to_string(), Some("e2e-ci".to_string())),
        )]),
        ..Default::default()
    };
    let hashing = host.hashing.clone().unwrap();
    run_on(
        host,
        Arc::default(),
        true,
        false,
        &[("unhashed", NONE)],
        1,
        false,
    );
    assert_eq!(
        hashing.envs.lock().unwrap()["unhashed"],
        vars(&[("GROUP", "g"), ("NX_LOAD_DOT_ENV_FILES", "true")])
    );
}

#[test]
fn a_task_keeps_the_env_the_up_front_hashing_read() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join(".env.t"), "FROM=the-run").unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("NX_LOAD_DOT_ENV_FILES", "true")]),
        hashing: Some(Arc::default()),
        ..Default::default()
    };
    let hashing = host.hashing.clone().unwrap();
    let read_upfront = TaskEnvBuilder::new(
        workspace.path().into(),
        ProcessEnv(Arc::new(vars(&[("FROM", "up-front")]))),
    )
    .task_env(&DotEnvTarget {
        project_root: None,
        target: "t".into(),
        non_atomized_target: None,
        configuration: None,
    })
    .unwrap();
    let read_upfront = HashMap::from([("unhashed".to_string(), Arc::new(read_upfront))]);
    let (_host, o) = orchestrator_with(
        host,
        Arc::default(),
        true,
        false,
        &[("unhashed", NONE), ("unhashed-too", NONE)],
        1,
        false,
        |config, _| config.envs_read_upfront = EnvsReadUpfront(Arc::new(read_upfront)),
    );
    block_on(async {
        o.init().await.unwrap();
        o.run_loops(1, 0).await.unwrap();
    });

    let envs = hashing.envs.lock().unwrap();
    assert_eq!(envs["unhashed"], vars(&[("FROM", "up-front")]));
    assert_eq!(envs["unhashed-too"]["FROM"], "the-run");
}

#[test]
fn a_task_whose_env_never_settles_fails() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join(".env.t"), "AMP=$SET").unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("SET", "$&"), ("NX_LOAD_DOT_ENV_FILES", "true")]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        true,
        false,
        &[("app", NONE)],
        1,
        false,
    );
    // As `handleDiscreteWorkerFailure` fails a task whose `processTask` threw
    let (result, _) = &post_run_results(&host)["app"];
    assert_eq!(result["status"], "failure");
    assert_eq!(
        result["terminalOutput"],
        "Expanding AMP from its dotenv files never ends"
    );
}

#[test]
fn a_task_whose_env_never_settles_is_never_scheduled() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join(".env.e2e-ci"), "AMP=$SET").unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("SET", "$&"), ("NX_LOAD_DOT_ENV_FILES", "true")]),
        env_owner_targets: HashMap::from([(
            "b".to_string(),
            ("e2e-ci--a".to_string(), Some("e2e-ci".to_string())),
        )]),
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
    block_on(async {
        o.init().await.unwrap();
        // As the continuous loop does, before any hash
        o.processor.process_tasks(&[ix(0), ix(1)]);
        o.processor.processed(ix(0)).await.unwrap();
        assert_eq!(
            o.processor.processed(ix(1)).await.unwrap_err().to_string(),
            "Expanding AMP from its dotenv files never ends"
        );
    });
    // JS's `processTask` would expand it forever
    assert_eq!(*host.log.borrow(), ["init ", "scheduleTasks a"]);
}

/// A workspace whose `unhashed-bad` task's dotenv expansion never ends
fn host_with_a_task_whose_env_never_settles() -> (tempfile::TempDir, FakeHost) {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join(".env.e2e-ci"), "AMP=$SET").unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("SET", "$&"), ("NX_LOAD_DOT_ENV_FILES", "true")]),
        hashing: Some(Arc::default()),
        env_owner_targets: HashMap::from([(
            "unhashed-bad".to_string(),
            ("e2e-ci--a".to_string(), Some("e2e-ci".to_string())),
        )]),
        ..Default::default()
    };
    (workspace, host)
}

const ENV_NEVER_SETTLES: &str = "Expanding AMP from its dotenv files never ends";

#[test]
fn a_batch_task_whose_env_never_settles_fails_alone() {
    for do_not_skip_cache in [true, false] {
        let (_workspace, mut host) = host_with_a_task_whose_env_never_settles();
        host.batch_worker = Some(batch_worker(
            r#"read -r line <&3; echo '{"type":2,"results":{"a":{"success":true}}}' >&3; cat <&3 >/dev/null"#,
        ));
        let (host, o) = orchestrator(
            host,
            Arc::default(),
            false,
            false,
            &[("a", NONE), ("unhashed-bad", NONE)],
            1,
            false,
        );
        let results = block_on(async {
            o.init().await.unwrap();
            o.apply_from_cache_or_run_batch(do_not_skip_cache, batch_of(&[0, 1]), 0)
                .await
                .unwrap()
        });
        let status = |id: &str| results.iter().find(|r| r.task_id == id).map(|r| r.status);
        assert_eq!(status("a"), Some(TaskStatus::Success));
        assert_eq!(status("unhashed-bad"), Some(TaskStatus::Failure));
        assert_eq!(
            calls_of(&host, "batchStart"),
            [json!({ "executor": "exec", "count": 1, "command": "run a:t" })]
        );
        assert!(
            calls_of(&host, "printTaskTerminalOutput").contains(&json!({
                "taskId": "unhashed-bad",
                "status": "failure",
                "terminalOutput": ENV_NEVER_SETTLES,
            })),
            "{:#?}",
            calls_of(&host, "printTaskTerminalOutput")
        );
    }
}

#[test]
fn a_task_hashed_in_rust_whose_env_never_settles_fails_alone() {
    let (_workspace, host) = host_with_a_task_whose_env_never_settles();
    let (_host, o) = orchestrator(
        host,
        Arc::default(),
        true,
        false,
        &[
            ("unhashed", NONE),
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
