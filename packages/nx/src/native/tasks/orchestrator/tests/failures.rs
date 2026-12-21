//! A run ends whatever fails, with nothing left waiting

use super::*;
use std::collections::BTreeSet;

/// Discrete tasks, a dependent, and a server one of them waits on
const TASKS: &[(&str, &[&str])] = &[
    ("serve", NONE),
    ("a", NONE),
    ("b", &["a"]),
    ("app", &["~serve"]),
];

/// Whether a run with `failing` calls failing ends in time
fn ends(failing: Vec<&'static str>) -> (Rc<FakeHost>, bool) {
    let host = FakeHost {
        failing_calls: failing,
        ..Default::default()
    };
    let (host, o) = orchestrator(host, Arc::default(), true, false, TASKS, 2, false);
    let ended = block_on(async {
        tokio::time::timeout(Duration::from_secs(10), o.run())
            .await
            .is_ok()
    });
    (host, ended)
}

#[test]
fn a_run_ends_whichever_host_call_fails() {
    let (host, ended) = ends(vec![]);
    assert!(ended);
    let mut kinds: BTreeSet<String> = host.calls.borrow().iter().map(|(k, _)| k.clone()).collect();
    kinds.extend(["claimRow", "releaseRow", "publishReadiness"].map(String::from));
    let hung: Vec<String> = kinds
        .into_iter()
        .filter(|kind| !ends(vec![Box::leak(kind.clone().into_boxed_str())]).1)
        .collect();
    assert!(hung.is_empty(), "{hung:?}");
}

#[test]
fn a_post_run_steps_that_throws_fails_the_run_once_its_tasks_completed() {
    let host = FakeHost {
        failing_calls: vec!["postRunSteps"],
        ..Default::default()
    };
    let (_host, o) = orchestrator(host, Arc::default(), true, false, &[("a", NONE)], 1, false);
    let ran = block_on(async {
        tokio::time::timeout(Duration::from_secs(10), o.run())
            .await
            .expect("the run ends")
    });
    assert_eq!(
        ran.err().expect("the run fails").to_string(),
        "postRunSteps failed"
    );
    assert_eq!(
        o.runs.status(o.task_idx("a").unwrap()),
        Some(TaskStatus::Success)
    );
}

#[test]
fn a_hook_that_throws_inside_post_run_steps_warns_and_the_run_goes_on() {
    let traced = Traced::default();
    let _guard = traced.capture();
    let id = "print-bad-end-bad";
    let (_host, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        true,
        false,
        &[(id, NONE), ("after", &[id])],
        1,
        false,
    );
    block_on(o.run()).unwrap();
    let messages = traced.messages();
    for kind in ["printTaskTerminalOutput", "endTasks"] {
        let warning = [
            format!("{kind} failed"),
            String::new(),
            format!("Error: {kind} of {id} failed"),
        ];
        assert!(messages.windows(3).any(|w| w == warning), "{messages:?}");
    }
    let status = |id: &str| o.runs.status(o.task_idx(id).unwrap());
    assert_eq!(status(id), Some(TaskStatus::Success));
    assert_eq!(status("after"), Some(TaskStatus::Success));
}

#[test]
fn a_server_that_fails_to_start_fails_alone() {
    let host = FakeHost {
        failing_calls: vec!["claimRow"],
        ..Default::default()
    };
    let (_host, o) = orchestrator(host, Arc::default(), false, false, TASKS, 1, false);
    block_on(async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 1))
            .await
            .expect("the run finishes")
            .unwrap();
    });
    let status = |id: &str| o.runs.status(o.task_idx(id).unwrap());
    assert_eq!(status("serve"), Some(TaskStatus::Failure));
    assert_eq!(status("app"), Some(TaskStatus::Skipped));
    assert_eq!(status("a"), Some(TaskStatus::Success));
    assert_eq!(status("b"), Some(TaskStatus::Success));
}

#[test]
fn a_batch_that_fails_fails_its_tasks_and_the_run_goes_on() {
    let host = FakeHost {
        batch_worker: Some(batch_worker("cat <&3 >/dev/null")),
        failing_calls: vec!["forkJson"],
        ..Default::default()
    };
    let (host, o) = orchestrator_with(
        host,
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("b", NONE), ("after", &["a"])],
        1,
        false,
        |_, statics| {
            statics[ix(0)].batch_info = Ok((true, true));
            statics[ix(1)].batch_info = Ok((true, true));
        },
    );
    block_on(async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 0))
            .await
            .expect("the run finishes")
            .unwrap();
    });
    let status = |id: &str| o.runs.status(o.task_idx(id).unwrap());
    assert_eq!(status("a"), Some(TaskStatus::Failure));
    assert_eq!(status("b"), Some(TaskStatus::Failure));
    assert_eq!(status("after"), Some(TaskStatus::Skipped));
    let (result, _) = &post_run_results(&host)["a"];
    assert_eq!(result["terminalOutput"], "forkJson failed");
}

#[test]
fn a_cache_that_cannot_be_read_misses() {
    let cache = Arc::new(FakeCache {
        hits: HashMap::from([("h-hit".to_string(), (0, "cached".to_string()))]),
        failing: vec!["get_batch"],
        ..Default::default()
    });
    let host = run_on(
        FakeHost::default(),
        cache,
        true,
        true,
        &[("hit", NONE), ("after", &["hit"])],
        1,
        false,
    );
    let results = post_run_results(&host);
    assert_eq!(results["hit"].0["status"], "success");
    assert_eq!(results["after"].0["status"], "success");
}

#[test]
fn an_error_that_ends_the_run_is_returned_once_every_loop_ended() {
    let host = FakeHost {
        remote_hits: Some(HashMap::new()),
        failing_calls: vec!["remoteCacheRetrieve"],
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        true,
        false,
        &[("serve", NONE), ("a", &["~serve"])],
        1,
        false,
    );
    let ran = block_on(async {
        tokio::time::timeout(Duration::from_secs(10), o.run())
            .await
            .expect("the run ends")
    });
    let err = ran.err().expect("the run fails");
    assert!(
        format!("{err:#}").contains("remoteCacheRetrieve failed"),
        "{err:#}"
    );
    assert!(position(&host.log.borrow(), "startTasks serve") > 0);
    let runs = futures::future::join_all(o.continuous.runs());
    assert!(
        runs.now_or_never().is_some(),
        "a server's run outlived the run"
    );
}

#[test]
fn a_stopped_run_returns_once_every_loop_ended() {
    let (host, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("serve", NONE), ("slowest", &["~serve"])],
        1,
        false,
    );
    block_on(async {
        let run = tokio::task::spawn_local({
            let o = Rc::clone(&o);
            async move { o.run().await.map(|_| ()) }
        });
        logged(&host, "startTasks slowest").await;
        o.request_stop();
        tokio::time::timeout(Duration::from_secs(10), run)
            .await
            .expect("the stopped run ends")
            .unwrap()
            .unwrap();
        let calls = host.log.borrow().len();
        tokio::time::sleep(Duration::from_millis(300)).await;
        let log = host.log.borrow();
        assert_eq!(log.len(), calls, "{:#?}", &log[calls..]);
    });
    let runs = futures::future::join_all(o.continuous.runs());
    assert!(
        runs.now_or_never().is_some(),
        "a server's run outlived the run"
    );
}

#[test]
fn a_run_stopped_during_a_js_call_starts_nothing_more() {
    let host = FakeHost {
        slow_calls: vec![("hashTasks", Duration::from_millis(500))],
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("custom-a", NONE)],
        1,
        false,
    );
    block_on(async {
        let run = tokio::task::spawn_local({
            let o = Rc::clone(&o);
            async move { o.run().await.map(|_| ()) }
        });
        logged(&host, "hashTasks custom-a").await;
        o.request_stop();
        tokio::time::timeout(Duration::from_secs(10), run)
            .await
            .expect("the stopped run ends")
            .unwrap()
            .unwrap();
        let calls = host.log.borrow().len();
        tokio::time::sleep(Duration::from_millis(800)).await;
        let log = host.log.borrow();
        assert_eq!(log.len(), calls, "{:#?}", &log[calls..]);
        assert!(
            !log.contains(&"startTasks custom-a".to_string()),
            "{log:#?}"
        );
    });
}

#[test]
fn a_shared_task_s_panic_comes_before_its_awaiters() {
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
        let shared = o.background.shared(async { panic!("boom") });
        o.background.spawn(shared.clone());
        o.background.spawn(shared);
        tokio::time::timeout(Duration::from_secs(5), o.stopped())
            .await
            .unwrap();
        o.background.reap();
    });
    assert_eq!(o.background.panic().as_deref(), Some("boom"));
}

#[test]
fn a_job_reports_the_panic_of_a_task_it_awaited() {
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    let message = block_on(async {
        let shared = o.background.shared(async { panic!("boom") });
        let awaited = tokio::task::spawn_local(shared).await.unwrap_err();
        o.background
            .job_panicked(super::super::panic_message(&*awaited.into_panic()))
    });
    assert_eq!(message, "boom");
    assert_eq!(o.background.panic().as_deref(), Some("boom"));
    assert!(o.stop_requested());
}

#[test]
fn a_job_s_own_panic_is_recorded() {
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    assert_eq!(o.background.job_panicked("in the job".into()), "in the job");
    assert_eq!(o.background.panic().as_deref(), Some("in the job"));
    assert!(o.stop_requested());
    // A later job reports its own panic; `run()` keeps the first
    assert_eq!(o.background.job_panicked("in another".into()), "in another");
    assert_eq!(o.background.panic().as_deref(), Some("in the job"));
}

#[test]
fn a_panic_outside_a_run_requests_a_stop() {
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
        o.background.spawn(async { panic!("after the run") });
        tokio::time::timeout(Duration::from_secs(5), o.stopped())
            .await
            .unwrap();
    });
    assert_eq!(o.background.panic().as_deref(), Some("after the run"));
}
