//! Which hook calls reach a worker, and how, while results are cached: a real
//! database and recorder with a fake worker that writes its own read log.

use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs::{OpenOptions, create_dir_all, read_dir, write};
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::TempDir;
use tokio::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};

use super::cache::{CacheHost, EvaluationCache, EvaluationCacheOptions, HostEnv};
use super::client::{IsolatedPluginClient, IsolatedPluginClientHooks};
use super::error::Failure;
use super::graph_calls::Caching;
use super::messages::PluginWorkerLoadResult;
use super::tests::{Fake, Out, answer};
use super::tracer::Tracer;
use crate::native::daemon_environment::advance_client_env_generation;
use crate::native::db::plugin_cache::PluginCache;
use crate::native::ipc::relayed::Relayed;
use crate::native::plugins::public_api::{
    CreateDependenciesContext, CreateMetadataContext, CreateNodesContext,
};
use crate::native::plugins::recording::{RecordingDirs, finish_recordings};
use crate::native::project_graph::ProjectGraph;

/// The client env generation is the process's, so a test that moves it runs alone.
static GENERATION: RwLock<()> = RwLock::const_new(());

#[allow(dead_code)]
enum Held {
    Shared(RwLockReadGuard<'static, ()>),
    Alone(RwLockWriteGuard<'static, ()>),
}

type Script = Arc<dyn Fn(&Value) -> Option<Reply> + Send + Sync>;

/// How the worker departs from its usual answer.
#[derive(Default)]
struct Reply {
    payload: Option<Value>,
    logged: &'static str,
}

struct Workspace {
    fake: Fake,
    root: PathBuf,
    db: PluginCache,
    files: Arc<Mutex<Vec<String>>>,
    _temp: TempDir,
    _held: Held,
}

struct Host(Arc<Mutex<Vec<String>>>);

impl CacheHost for Host {
    fn glob_files(&self, _: Vec<String>) -> BoxFuture<'static, anyhow::Result<Vec<String>>> {
        let files = self.0.lock().unwrap().clone();
        async move { Ok(files) }.boxed()
    }

    fn package_manager(&self) -> BoxFuture<'static, Option<String>> {
        async { None }.boxed()
    }

    fn worker_env(&self) -> BoxFuture<'static, HashMap<String, String>> {
        async { HashMap::new() }.boxed()
    }
}

fn env(vars: &[(&str, &str)]) -> HostEnv {
    HostEnv {
        vars: vars
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect(),
        enabled: true,
    }
}

fn off() -> HostEnv {
    HostEnv::default()
}

/// The log of the worker that started last.
fn latest_log(dir: &Path) -> PathBuf {
    read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|extension| extension == "log"))
        .max_by_key(|path| path.metadata().unwrap().modified().unwrap())
        .unwrap()
}

impl Workspace {
    async fn new(hooks: Value) -> Self {
        Self::scripted(hooks, |_| None).await
    }

    async fn scripted(
        hooks: Value,
        script: impl Fn(&Value) -> Option<Reply> + Send + Sync + 'static,
    ) -> Self {
        let held = Held::Shared(GENERATION.read().await);
        Self::holding(held, hooks, Arc::new(script))
    }

    async fn alone(
        hooks: Value,
        script: impl Fn(&Value) -> Option<Reply> + Send + Sync + 'static,
    ) -> Self {
        let held = Held::Alone(GENERATION.write().await);
        Self::holding(held, hooks, Arc::new(script))
    }

    /// The worker reads `plugin.js` and `PLUGIN_VAR` as it loads, and `input` and
    /// `HOOK_VAR` in each hook.
    fn holding(held: Held, hooks: Value, script: Script) -> Self {
        let temp = TempDir::new().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let logs = root.join("data/reads");
        create_dir_all(&logs).unwrap();
        for file in ["worker.js", "plugin.js", "input"] {
            write(root.join(file), file).unwrap();
        }
        let launcher = root.join("fstrace-linux");
        write(&launcher, "#!/bin/sh\nshift 2\nexec \"$@\"\n").unwrap();
        std::fs::set_permissions(&launcher, PermissionsExt::from_mode(0o755)).unwrap();

        let at = root.clone();
        let fake = Fake::new(move |request| {
            let kind = request["type"].as_str().unwrap();
            let reply = script(request).unwrap_or_default();
            let env_reads = |name| json!({ "names": [name], "all": false });
            let append = |lines: String| {
                let log = OpenOptions::new().append(true).open(latest_log(&logs));
                log.unwrap().write_all(lines.as_bytes()).unwrap();
            };
            let mut payload = if kind == "load" {
                let mut payload = json!({ "name": "my-plugin", "success": true });
                let fields = payload.as_object_mut().unwrap();
                fields.extend(hooks.as_object().unwrap().clone());
                if read_dir(&logs).unwrap().next().is_some() {
                    let (worker, plugin) = (at.join("worker.js"), at.join("plugin.js"));
                    append(format!("{}\n{}\n", worker.display(), plugin.display()));
                    payload["envReads"] = env_reads("PLUGIN_VAR");
                }
                payload
            } else {
                answer(kind, &request["payload"])
            };
            if let Some(id) = request["payload"]["traceId"].as_str() {
                append(format!(
                    "!begin {id}\n{}\n{}!end {id}\n",
                    at.join("input").display(),
                    reply.logged
                ));
                payload["envReads"] = env_reads("HOOK_VAR");
            }
            if kind == "createDependencies" {
                let reads = hooks.get("contextReads").cloned();
                payload["contextReads"] = reads.unwrap_or(json!(["projects"]));
            }
            let payload = reply.payload.unwrap_or(payload);
            vec![Out::Message(
                json!({ "type": format!("{kind}Result"), "payload": payload }),
            )]
        });
        Self {
            fake,
            root,
            db: PluginCache::for_tests(),
            files: Arc::new(Mutex::new(vec!["a/project.json".into()])),
            _temp: temp,
            _held: held,
        }
    }

    /// A client as another process would have it.
    fn client(&self, env: HostEnv) -> IsolatedPluginClient {
        self.client_with(env, IsolatedPluginClientHooks::default())
    }

    fn client_with(&self, env: HostEnv, hooks: IsolatedPluginClientHooks) -> IsolatedPluginClient {
        let at = |path: &str| self.root.join(path).to_string_lossy().into_owned();
        let root = self.root.to_string_lossy().into_owned();
        let client = IsolatedPluginClient::new(self.fake.worker(), hooks);
        client.use_cache(Caching {
            cache: Arc::new(EvaluationCache::new(EvaluationCacheOptions {
                db: self.db.clone(),
                identity: vec!["my-plugin".into()],
                plugin: "my-plugin".into(),
                dirs: RecordingDirs {
                    workspace_root: root,
                    home: at("home"),
                    data_dir: at("data"),
                    stamp_dir: at("data/reads"),
                    busy_dirs: vec![],
                },
                on_daemon: false,
                process_uptime: Duration::from_secs(1),
                host: Arc::new(Host(self.files.clone())),
            })),
            tracer: Arc::new(Tracer {
                library: self.root.join("tracer"),
                log_dir: self.root.join("data/reads"),
                log_header: "!calls: 00000000\n".into(),
                sip_dir: None,
                worker_script: at("worker.js"),
                ignored_dirs: vec![],
            }),
        });
        client.set_cache_env(env);
        client
    }

    async fn loaded(&self, env: HostEnv) -> IsolatedPluginClient {
        let client = self.client(env);
        client.load(None).await.unwrap();
        client
    }

    /// Runs `calls` in a client of their own, whose results are stored by the end.
    async fn session<F: Future<Output = ()>>(
        &self,
        env: HostEnv,
        calls: impl FnOnce(IsolatedPluginClient) -> F,
    ) {
        let client = self.loaded(env).await;
        calls(client.clone()).await;
        client.shutdown();
        stored(&client).await;
    }

    /// The hooks workers ran since this was last asked, each marked `!` when it ran
    /// with plugin caches off and `-` when untraced.
    fn ran(&self) -> Vec<String> {
        self.fake
            .take_requests()
            .iter()
            .map(|request| {
                let kind = request["type"].as_str().unwrap();
                let payload = &request["payload"];
                let mark = if kind == "load" {
                    ""
                } else if payload["bypassPluginCaches"] == true {
                    "!"
                } else if payload.get("traceId").is_none() {
                    "-"
                } else {
                    ""
                };
                format!("{kind}{mark}")
            })
            .collect()
    }
}

async fn stored(client: &IsolatedPluginClient) {
    client.recordings_handed_over().await;
    tokio::task::spawn_blocking(|| finish_recordings().unwrap())
        .await
        .unwrap();
}

async fn nodes(client: IsolatedPluginClient) {
    let answered = nodes_of(&client, &["a/project.json"]).await.unwrap();
    assert_eq!(answered, 1);
}

async fn nodes_of(client: &IsolatedPluginClient, files: &[&str]) -> Result<usize, Failure> {
    let files = files.iter().map(|file| file.to_string()).collect();
    let context = CreateNodesContext::default();
    let results = client.create_nodes(files, context, false).await?.unwrap();
    Ok(results.len())
}

async fn dependencies(client: &IsolatedPluginClient) {
    dependencies_of(client, json!({})).await.unwrap();
}

async fn dependencies_of(client: &IsolatedPluginClient, projects: Value) -> Result<(), Failure> {
    dependencies_for(client, projects, json!([]), json!([])).await
}

async fn dependencies_for(
    client: &IsolatedPluginClient,
    projects: Value,
    files: Value,
    to_process: Value,
) -> Result<(), Failure> {
    let context: CreateDependenciesContext = serde_json::from_value(json!({
        "projects": projects,
        "externalNodes": {},
        "nxJsonConfiguration": {},
        "fileMap": { "nonProjectFiles": [], "projectFileMap": { "a": files } },
        "filesToProcess": { "nonProjectFiles": [], "projectFileMap": { "a": to_process } },
        "workspaceRoot": "/repo",
    }))
    .unwrap();
    let found = client.create_dependencies(Arc::new(context)).await?;
    assert_eq!(found.unwrap().read().unwrap().len(), 1);
    Ok(())
}

async fn metadata(client: &IsolatedPluginClient) {
    let graph: Relayed<ProjectGraph> =
        serde_json::from_value(json!({ "nodes": {}, "dependencies": {} })).unwrap();
    let context = CreateMetadataContext::default();
    client
        .create_metadata(Arc::new(graph), context)
        .await
        .unwrap()
        .unwrap();
}

fn nodes_only() -> Value {
    json!({ "createNodesPattern": "**/project.json" })
}

fn nodes_and_dependencies() -> Value {
    json!({ "createNodesPattern": "**/project.json", "hasCreateDependencies": true })
}

#[tokio::test(flavor = "multi_thread")]
async fn answers_a_repeated_call_without_a_worker() {
    let workspace = Workspace::new(nodes_only()).await;
    workspace.session(env(&[]), nodes).await;
    assert_eq!(workspace.ran(), ["load", "createNodes!"]);

    workspace.session(env(&[]), nodes).await;
    assert!(workspace.ran().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_the_plugin_again_when_a_file_it_read_changes() {
    let workspace = Workspace::new(nodes_only()).await;
    workspace.session(env(&[]), nodes).await;
    workspace.ran();

    write(workspace.root.join("input"), "edited").unwrap();
    workspace.session(env(&[]), nodes).await;
    // It carries the last call's paths forward, so plugin caches stay on.
    assert_eq!(workspace.ran(), ["load", "createNodes"]);

    workspace.session(env(&[]), nodes).await;
    assert!(workspace.ran().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn loads_the_plugin_again_when_a_file_it_loaded_changes() {
    let workspace = Workspace::new(nodes_only()).await;
    workspace.session(env(&[]), nodes).await;
    workspace.ran();

    write(workspace.root.join("plugin.js"), "edited").unwrap();
    workspace.session(env(&[]), |_| async {}).await;
    assert_eq!(workspace.ran(), ["load"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_the_plugin_again_when_a_variable_it_read_changes() {
    let workspace = Workspace::new(nodes_only()).await;
    workspace
        .session(env(&[("HOOK_VAR", "1"), ("OTHER", "1")]), nodes)
        .await;
    workspace.ran();

    workspace
        .session(env(&[("HOOK_VAR", "1"), ("OTHER", "2")]), nodes)
        .await;
    assert!(workspace.ran().is_empty());

    workspace.session(env(&[("HOOK_VAR", "2")]), nodes).await;
    assert_eq!(workspace.ran(), ["load", "createNodes"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_the_plugin_again_when_a_project_gains_a_file() {
    let workspace = Workspace::new(nodes_only()).await;
    workspace.session(env(&[]), nodes).await;
    workspace.ran();

    workspace.files.lock().unwrap().push("a/new".into());
    workspace.session(env(&[]), nodes).await;
    assert_eq!(workspace.ran(), ["load", "createNodes"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn neither_stores_nor_reuses_results_while_the_cache_is_off() {
    let workspace = Workspace::new(nodes_only()).await;
    workspace.session(off(), nodes).await;
    assert_eq!(workspace.ran(), ["load", "createNodes-"]);
    workspace.session(env(&[]), nodes).await;
    assert_eq!(workspace.ran(), ["load", "createNodes!"]);
    workspace.session(off(), nodes).await;
    assert_eq!(workspace.ran(), ["load", "createNodes-"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn needs_no_worker_when_nothing_matched() {
    let workspace = Workspace::new(nodes_only()).await;
    let unmatched = |client: IsolatedPluginClient| async move {
        assert_eq!(nodes_of(&client, &[]).await.unwrap(), 0);
    };
    workspace.session(env(&[]), unmatched).await;
    assert_eq!(workspace.ran(), ["load"]);
    // Nor does it start one early.
    workspace
        .session(env(&[]), |client| async move {
            unmatched(client).await;
            tokio::time::sleep(Duration::from_millis(100)).await;
        })
        .await;
    assert!(workspace.ran().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn starts_the_worker_early_when_nothing_is_cached_for_a_hook() {
    let workspace = Workspace::new(nodes_only()).await;
    workspace.session(env(&[]), |_| async {}).await;
    assert_eq!(workspace.ran(), ["load"]);

    let client = workspace.loaded(env(&[])).await;
    assert!(!client.alive());
    let started = async {
        while !client.alive() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(5), started)
        .await
        .expect("no worker started");
    client.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn records_a_first_entry_in_a_worker_whose_earlier_calls_are_known() {
    let workspace = Workspace::new(nodes_and_dependencies()).await;
    let graph = |client: IsolatedPluginClient| async move {
        nodes(client.clone()).await;
        dependencies(&client).await;
    };
    workspace.session(env(&[]), graph).await;
    assert_eq!(
        workspace.ran(),
        ["load", "createNodes!", "createDependencies!"]
    );
    workspace.session(env(&[]), graph).await;
    assert!(workspace.ran().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn restarts_a_worker_whose_earlier_calls_are_unknown() {
    let workspace = Workspace::new(nodes_only()).await;
    let client = workspace.loaded(env(&[])).await;
    client.set_cache_env(off());
    nodes(client.clone()).await;
    client.set_cache_env(env(&[]));
    nodes(client.clone()).await;
    assert_eq!(
        workspace.ran(),
        ["load", "createNodes-", "load", "createNodes!"]
    );
    client.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_a_cached_create_nodes_before_a_hook_that_reads_its_state() {
    let workspace = Workspace::new(nodes_and_dependencies()).await;
    let graph = |projects: Value| {
        |client: IsolatedPluginClient| async move {
            nodes(client.clone()).await;
            dependencies_of(&client, projects).await.unwrap();
        }
    };
    workspace.session(env(&[]), graph(json!({}))).await;
    workspace.ran();

    let changed = json!({ "a": { "root": "a" } });
    workspace.session(env(&[]), graph(changed.clone())).await;
    assert_eq!(
        workspace.ran(),
        ["load", "createNodes", "createDependencies"]
    );
    workspace.session(env(&[]), graph(changed)).await;
    assert!(workspace.ran().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn leaves_a_cached_create_nodes_alone_before_a_standalone_hook() {
    let mut hooks = nodes_and_dependencies();
    hooks["standaloneDependencies"] = json!(true);
    let workspace = Workspace::new(hooks).await;
    workspace.session(env(&[]), nodes).await;
    workspace.ran();

    workspace
        .session(env(&[]), |client| async move {
            nodes(client.clone()).await;
            dependencies(&client).await;
        })
        .await;
    assert_eq!(workspace.ran(), ["load", "createDependencies!"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn caches_metadata_only_when_no_earlier_hook_can_shape_it() {
    for (standalone, repeated) in [
        (false, vec!["load", "createNodes-", "createMetadata-"]),
        (true, vec![]),
    ] {
        let mut hooks = nodes_only();
        hooks["hasCreateMetadata"] = json!(true);
        hooks["standaloneMetadata"] = json!(standalone);
        let workspace = Workspace::new(hooks).await;
        let graph = |client: IsolatedPluginClient| async move {
            nodes(client.clone()).await;
            metadata(&client).await;
        };
        workspace.session(env(&[]), graph).await;
        workspace.ran();
        workspace.session(env(&[]), graph).await;
        assert_eq!(workspace.ran(), repeated, "standalone: {standalone}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn starts_over_after_a_call_it_did_not_store() {
    let workspace = Workspace::scripted(nodes_only(), |request| {
        let fails = request["payload"]["configFiles"][0] == "fails";
        fails.then(|| Reply {
            payload: Some(json!({ "success": false, "error": { "message": "boom" } })),
            ..Default::default()
        })
    })
    .await;
    workspace.session(env(&[]), nodes).await;
    workspace.ran();

    let client = workspace.loaded(env(&[])).await;
    assert!(nodes_of(&client, &["fails"]).await.is_err());
    // The entry stored before still holds.
    nodes(client.clone()).await;
    assert_eq!(workspace.ran(), ["load", "createNodes"]);
    // The failed call may have filled the plugin's caches.
    nodes_of(&client, &["b"]).await.unwrap();
    assert_eq!(workspace.ran(), ["load", "createNodes!"]);
    client.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn does_not_store_a_call_whose_trace_is_incomplete() {
    let workspace = Workspace::scripted(nodes_only(), |_| {
        Some(Reply {
            logged: "!untraced a static binary\n",
            ..Default::default()
        })
    })
    .await;
    workspace.session(env(&[]), nodes).await;
    assert_eq!(workspace.ran(), ["load", "createNodes!"]);
    // Nor does it try again right away, which would cost the plugin its caches.
    workspace.session(env(&[]), nodes).await;
    assert_eq!(workspace.ran(), ["load", "createNodes-"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn does_not_store_a_call_that_another_started_during() {
    let workspace = Workspace::scripted(nodes_only(), |request| {
        if request["payload"]["configFiles"][0] == "slow" {
            std::thread::sleep(Duration::from_millis(100));
        }
        None
    })
    .await;
    let requests = workspace.fake.requests.clone();
    workspace
        .session(env(&[]), |client| async move {
            let slow = tokio::spawn({
                let client = client.clone();
                async move { nodes_of(&client, &["slow"]).await.unwrap() }
            });
            while requests.lock().unwrap().len() < 2 {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            nodes_of(&client, &["other"]).await.unwrap();
            slow.await.unwrap();
        })
        .await;
    assert_eq!(workspace.ran(), ["load", "createNodes!", "createNodes-"]);
    workspace
        .session(env(&[]), |client| async move {
            nodes_of(&client, &["slow"]).await.unwrap();
        })
        .await;
    assert_eq!(workspace.ran(), ["load", "createNodes!"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn does_not_store_a_call_the_client_env_changed_during() {
    let workspace = Workspace::alone(nodes_only(), |request| {
        if request["type"] == "createNodes" {
            advance_client_env_generation();
        }
        None
    })
    .await;
    workspace.session(env(&[]), nodes).await;
    assert_eq!(workspace.ran(), ["load", "createNodes!"]);
    workspace.session(env(&[]), nodes).await;
    assert_eq!(workspace.ran().last().unwrap(), "createNodes!");
}

#[tokio::test(flavor = "multi_thread")]
async fn restarts_a_worker_that_started_under_another_env() {
    let workspace = Workspace::alone(nodes_only(), |_| None).await;
    let client = workspace.loaded(env(&[])).await;
    advance_client_env_generation();
    nodes(client.clone()).await;
    assert_eq!(workspace.ran(), ["load", "load", "createNodes!"]);
    client.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn sets_up_a_declared_plugin_without_a_worker_and_reports_other_hooks() {
    let workspace = Workspace::new(nodes_and_dependencies()).await;
    let logs = Arc::new(Mutex::new(Vec::new()));
    let logged = logs.clone();
    let hooks = IsolatedPluginClientHooks {
        on_log: Some(Arc::new(move |_, message| {
            logged.lock().unwrap().push(message)
        })),
        ..Default::default()
    };
    let client = workspace.client_with(env(&[]), hooks);
    let declared: PluginWorkerLoadResult = serde_json::from_value(
        json!({ "name": "my-plugin", "createNodesPattern": "**/project.json" }),
    )
    .unwrap();
    let loaded = client.load(Some(declared.clone())).await.unwrap();
    assert_eq!(loaded, declared);
    assert!(workspace.ran().is_empty());

    nodes(client.clone()).await;
    assert!(logs.lock().unwrap()[0].contains("than its plugin manifest"));
    client.shutdown();
}

/// Whether a call with the second context is answered from one with the first, each
/// given as the projects, the files and the files to process.
async fn reuses(context_reads: Value, first: [Value; 3], second: [Value; 3]) -> bool {
    let workspace = Workspace::new(json!({
        "hasCreateDependencies": true,
        "standaloneDependencies": true,
        "contextReads": context_reads,
    }))
    .await;
    for [projects, files, to_process] in [first, second] {
        workspace.ran();
        workspace
            .session(env(&[]), |client| async move {
                dependencies_for(&client, projects, files, to_process)
                    .await
                    .unwrap();
            })
            .await;
    }
    workspace.ran().is_empty()
}

fn file(name: &str, hash: &str) -> Value {
    json!({ "file": name, "hash": hash })
}

#[tokio::test(flavor = "multi_thread")]
async fn keys_on_only_the_project_fields_read() {
    let reads = || json!(["projects.", "projects.root"]);
    let given = |projects| [projects, json!([]), json!([])];
    let first = || given(json!({ "a": { "root": "a", "tags": ["1"] } }));

    let retagged = given(json!({ "a": { "root": "a", "tags": ["2"] } }));
    assert!(reuses(reads(), first(), retagged).await);
    for changed in [
        json!({ "a": { "root": "other", "tags": ["1"] } }),
        json!({ "a": { "root": "a" } }),
        json!({ "b": { "root": "a", "tags": ["1"] } }),
    ] {
        assert!(!reuses(reads(), first(), given(changed)).await);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn ignores_new_hashes_when_only_file_names_were_read() {
    let given = |files| [json!({}), files, json!([])];
    let first = || given(json!([file("a/x", "1"), file("a/y", "1")]));
    let edited = || given(json!([file("a/y", "2"), file("a/x", "1")]));
    let names = || json!(["fileMap."]);

    assert!(reuses(names(), first(), edited()).await);
    assert!(!reuses(json!(["fileMap", "fileMap."]), first(), edited()).await);
    assert!(!reuses(names(), first(), given(json!([file("a/x", "1")]))).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn reuses_a_call_over_every_file_for_any_of_them() {
    let (x, y) = (|| file("a/x", "1"), || file("a/y", "1"));
    let given = |to_process| [json!({}), json!([x(), y()]), to_process];
    let names = || json!(["filesToProcess."]);
    let (every, only_x, only_y) = (
        || given(json!([x(), y()])),
        || given(json!([x()])),
        || given(json!([y()])),
    );

    assert!(reuses(names(), every(), only_x()).await);
    assert!(reuses(names(), only_x(), only_x()).await);
    assert!(!reuses(names(), only_x(), only_y()).await);
    assert!(!reuses(names(), only_x(), every()).await);
    assert!(!reuses(json!(["filesToProcess"]), every(), only_x()).await);
}
