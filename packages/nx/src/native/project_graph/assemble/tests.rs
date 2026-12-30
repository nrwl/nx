use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

use super::cache::FileMapCache;
use super::*;
use crate::native::ipc::relayed::Relayed;
use crate::native::ipc::value::DaemonValue;

type DepsFn = dyn Fn(&CreateDependenciesContext) -> Result<Vec<RawProjectGraphDependency>, PluginFailure>
    + Send
    + Sync;
type MetadataFn = dyn Fn(&ProjectGraph) -> Result<ProjectsMetadata, PluginFailure> + Send + Sync;

struct FakePlugin {
    name: String,
    deps: Option<Box<DepsFn>>,
    metadata: Option<Box<MetadataFn>>,
    seen_files_to_process: Mutex<Vec<FileMap>>,
}

impl FakePlugin {
    fn new(name: &str) -> Self {
        Self {
            name: name.into(),
            deps: None,
            metadata: None,
            seen_files_to_process: Mutex::new(Vec::new()),
        }
    }

    fn with_deps(
        mut self,
        deps: impl Fn(
            &CreateDependenciesContext,
        ) -> Result<Vec<RawProjectGraphDependency>, PluginFailure>
        + Send
        + Sync
        + 'static,
    ) -> Self {
        self.deps = Some(Box::new(deps));
        self
    }

    fn with_metadata(
        mut self,
        metadata: impl Fn(&ProjectGraph) -> Result<ProjectsMetadata, PluginFailure>
        + Send
        + Sync
        + 'static,
    ) -> Self {
        self.metadata = Some(Box::new(metadata));
        self
    }
}

impl GraphPlugin for FakePlugin {
    fn name(&self) -> &str {
        &self.name
    }

    fn has_create_dependencies(&self) -> bool {
        self.deps.is_some()
    }

    fn has_create_metadata(&self) -> bool {
        self.metadata.is_some()
    }

    fn create_dependencies(
        &self,
        context: Arc<CreateDependenciesContext>,
    ) -> BoxFuture<'static, Result<Option<Relayed<Vec<RawProjectGraphDependency>>>, PluginFailure>>
    {
        self.seen_files_to_process
            .lock()
            .unwrap()
            .push(context.files_to_process.clone());
        let result =
            (self.deps.as_ref().unwrap())(&context).map(|deps| Some(Relayed::of(&deps).unwrap()));
        async move { result }.boxed()
    }

    fn create_metadata(
        &self,
        graph: Arc<Relayed<ProjectGraph>>,
        _context: CreateMetadataContext,
    ) -> BoxFuture<'static, Result<Option<Relayed<ProjectsMetadata>>, PluginFailure>> {
        let result = (self.metadata.as_ref().unwrap())(&graph.read().unwrap())
            .map(|metadata| Some(Relayed::of(&metadata).unwrap()));
        async move { result }.boxed()
    }
}

struct Input {
    input: AssembleInput,
    file_map: FileMap,
}

fn input(projects: Value, file_map: Value) -> Input {
    let input = serde_json::from_value(json!({
        "projectRootMap": projects,
        "externalNodes": {
            "npm:react": {
                "type": "npm",
                "name": "npm:react",
                "data": { "version": "19.0.0", "packageName": "react" }
            }
        },
        "nxJson": {},
        "workspaceRoot": "/does-not-exist",
        "cacheInputs": {
            "nxVersion": "0.0.0",
            "packageJsonDeps": {},
            "pathMappings": {},
            "lockFileHash": "lock",
            "typescriptResolvable": true,
            "catalogsHash": "catalogs"
        }
    }))
    .unwrap();
    Input {
        input,
        file_map: serde_json::from_value(file_map).unwrap(),
    }
}

async fn assemble(
    input: Input,
    cache: Option<Arc<FileMapCache>>,
    plugins: &[Arc<dyn GraphPlugin>],
) -> anyhow::Result<Assembled> {
    assemble_project_graph(input.input, input.file_map, cache, plugins, &|_, _, _| {}).await
}

fn two_projects() -> Input {
    input(
        json!({
            "apps/app": { "name": "app", "root": "apps/app", "projectType": "application" },
            "libs/lib": { "name": "lib", "root": "libs/lib", "projectType": "library" }
        }),
        json!({
            "nonProjectFiles": [{ "file": "tools/script.ts", "hash": "t1" }],
            "projectFileMap": {
                "app": [{ "file": "apps/app/main.ts", "hash": "a1" }],
                "lib": [{ "file": "libs/lib/index.ts", "hash": "l1" }]
            }
        }),
    )
}

fn static_dep(source: &str, target: &str, file: &str) -> RawProjectGraphDependency {
    RawProjectGraphDependency::Static {
        source: source.into(),
        target: target.into(),
        source_file: Some(file.into()),
    }
}

fn edges(graph: &ProjectGraph, source: &str) -> Vec<(String, String)> {
    graph.dependencies[source]
        .iter()
        .map(|d| (d.target.clone(), d.kind.clone()))
        .collect()
}

fn as_plugins(plugins: Vec<FakePlugin>) -> Vec<Arc<dyn GraphPlugin>> {
    plugins
        .into_iter()
        .map(|p| Arc::new(p) as Arc<dyn GraphPlugin>)
        .collect()
}

#[tokio::test]
async fn adds_plugin_dependencies_and_records_them_on_files() {
    let plugins = as_plugins(vec![FakePlugin::new("deps").with_deps(|_| {
        Ok(vec![
            static_dep("app", "lib", "apps/app/main.ts"),
            static_dep("app", "npm:react", "apps/app/main.ts"),
            RawProjectGraphDependency::Implicit {
                source: "lib".into(),
                target: "app".into(),
            },
        ])
    })]);

    let assembled = assemble(two_projects(), None, &plugins).await.unwrap();

    assert!(assembled.errors.is_empty());
    assert_eq!(
        edges(&assembled.graph, "app"),
        [
            ("lib".to_string(), "static".to_string()),
            ("npm:react".to_string(), "static".to_string())
        ]
    );
    assert_eq!(
        edges(&assembled.graph, "lib"),
        [("app".to_string(), "implicit".to_string())]
    );
    let cache = assembled.file_map_cache.unwrap();
    assert_eq!(
        serde_json::to_value(&cache.file_map.project_file_map["app"]).unwrap(),
        json!([{ "file": "apps/app/main.ts", "hash": "a1", "deps": ["lib", "npm:react"] }])
    );
}

#[tokio::test]
async fn attributes_an_invalid_dependency_to_its_plugin_and_keeps_the_rest() {
    let plugins = as_plugins(vec![
        FakePlugin::new("good")
            .with_deps(|_| Ok(vec![static_dep("app", "lib", "apps/app/main.ts")])),
        FakePlugin::new("bad")
            .with_deps(|_| Ok(vec![static_dep("app", "lib", "apps/app/missing.ts")])),
        FakePlugin::new("throws")
            .with_deps(|_| Err(PluginFailure::Thrown(DaemonValue::String("boom".into())))),
    ]);

    let assembled = assemble(two_projects(), None, &plugins).await.unwrap();

    assert!(assembled.file_map_cache.is_none());
    assert_eq!(
        edges(&assembled.graph, "app"),
        [("lib".to_string(), "static".to_string())]
    );
    let described: Vec<String> = assembled
        .errors
        .iter()
        .map(|e| match e {
            GraphError::ProcessDependencies {
                plugin,
                cause: PluginFailure::Message(message),
            } => format!("{plugin}: {message}"),
            GraphError::ProcessDependencies {
                plugin,
                cause: PluginFailure::Thrown(_),
            } => format!("{plugin}: thrown"),
            other => format!("{other:?}"),
        })
        .collect();
    assert_eq!(
        described,
        [
            "bad: Source file \"apps/app/missing.ts\" does not exist in the workspace.",
            "throws: thrown"
        ]
    );
}

#[tokio::test]
async fn records_a_non_project_file_dependency_with_its_source() {
    let plugins =
        as_plugins(vec![FakePlugin::new("deps").with_deps(|_| {
            Ok(vec![static_dep("app", "lib", "tools/script.ts")])
        })]);

    let assembled = assemble(two_projects(), None, &plugins).await.unwrap();

    assert_eq!(
        edges(&assembled.graph, "app"),
        [("lib".to_string(), "static".to_string())]
    );
    assert_eq!(
        serde_json::to_value(&assembled.file_map_cache.unwrap().file_map.non_project_files)
            .unwrap(),
        json!([{ "file": "tools/script.ts", "hash": "t1", "deps": [["app", "lib", "static"]] }])
    );
}

#[tokio::test]
async fn expands_implicit_dependencies_and_lets_a_negation_remove_a_plugin_edge() {
    let assembled_input = input(
        json!({
            "apps/app": {
                "name": "app",
                "root": "apps/app",
                "projectType": "application",
                "implicitDependencies": ["tag:shared", "!lib"]
            },
            "libs/lib": { "name": "lib", "root": "libs/lib", "projectType": "library" },
            "libs/a": { "name": "a", "root": "libs/a", "tags": ["shared"] },
            "libs/b": { "name": "b", "root": "libs/b", "tags": ["shared"] }
        }),
        json!({
            "nonProjectFiles": [],
            "projectFileMap": { "app": [{ "file": "apps/app/main.ts", "hash": "a1" }] }
        }),
    );
    let plugins =
        as_plugins(vec![FakePlugin::new("deps").with_deps(|_| {
            Ok(vec![static_dep("app", "lib", "apps/app/main.ts")])
        })]);

    let assembled = assemble(assembled_input, None, &plugins).await.unwrap();

    assert_eq!(
        assembled.graph.nodes["app"]
            .data
            .read()
            .unwrap()
            .implicit_dependencies,
        Some(vec!["a".into(), "b".into(), "!lib".into()])
    );
    assert_eq!(
        edges(&assembled.graph, "app"),
        [
            ("a".to_string(), "implicit".to_string()),
            ("b".to_string(), "implicit".to_string())
        ]
    );
}

#[tokio::test]
async fn reports_implicit_dependencies_that_match_no_project() {
    let assembled_input = input(
        json!({
            "apps/app": { "name": "app", "root": "apps/app", "implicitDependencies": ["ghost"] }
        }),
        json!({ "nonProjectFiles": [], "projectFileMap": {} }),
    );

    let assembled = assemble(assembled_input, None, &[]).await.unwrap();

    let [GraphError::WorkspaceValidity(message)] = assembled.errors.as_slice() else {
        panic!("expected one validity error, got {:?}", assembled.errors);
    };
    assert_eq!(
        message,
        "The following implicitDependencies point to non-existent project(s):\n  app\n    ghost"
    );
}

#[tokio::test]
async fn merges_metadata_and_reports_the_source_map_keys_it_owns() {
    let assembled_input = input(
        json!({
            "apps/app": {
                "name": "app",
                "root": "apps/app",
                "metadata": { "technologies": ["react"] }
            }
        }),
        json!({ "nonProjectFiles": [], "projectFileMap": {} }),
    );
    let plugins = as_plugins(vec![FakePlugin::new("meta").with_metadata(|_| {
        Ok(serde_json::from_value(json!({
            "app": { "metadata": { "technologies": ["vite"], "owner": { "team": "a" } } }
        }))
        .unwrap())
    })]);

    let assembled = assemble(assembled_input, None, &plugins).await.unwrap();

    assert_eq!(
        serde_json::to_value(&assembled.graph.nodes["app"].data.read().unwrap().metadata).unwrap(),
        json!({ "technologies": ["react", "vite"], "owner": { "team": "a" } })
    );
    let keys: Vec<&str> = assembled
        .source_map_updates
        .iter()
        .map(|(project, key, plugin)| {
            assert_eq!((project.as_str(), plugin.as_str()), ("app", "meta"));
            key.as_str()
        })
        .collect();
    assert_eq!(
        keys,
        [
            "metadata.technologies.1",
            "metadata.owner",
            "metadata.owner.team"
        ]
    );
}

#[tokio::test]
async fn reprocesses_only_changed_files_against_a_previous_cache() {
    let first = as_plugins(vec![FakePlugin::new("deps").with_deps(|context| {
        Ok(context
            .files_to_process
            .project_file_map
            .get("app")
            .into_iter()
            .flatten()
            .map(|f| static_dep("app", "lib", &f.file))
            .collect())
    })]);
    let cache: FileMapCache = assemble(two_projects(), None, &first)
        .await
        .unwrap()
        .file_map_cache
        .unwrap();

    let mut changed = two_projects();
    changed.file_map.project_file_map["lib"][0].hash = "l2".into();
    let plugin = Arc::new(FakePlugin::new("deps").with_deps(|_| Ok(vec![])));
    let plugins: Vec<Arc<dyn GraphPlugin>> = vec![plugin.clone()];

    let assembled = assemble(changed, Some(Arc::new(cache)), &plugins)
        .await
        .unwrap();

    let seen = plugin.seen_files_to_process.lock().unwrap();
    assert_eq!(
        serde_json::to_value(&seen[0]).unwrap(),
        json!({
            "nonProjectFiles": [],
            "projectFileMap": { "lib": [{ "file": "libs/lib/index.ts", "hash": "l2" }] }
        })
    );
    // The unchanged file keeps the dependency the first build found.
    assert_eq!(
        edges(&assembled.graph, "app"),
        [("lib".to_string(), "static".to_string())]
    );
}

#[tokio::test]
async fn ignores_a_cache_from_another_nx_version() {
    let plugins = as_plugins(vec![FakePlugin::new("deps").with_deps(|_| Ok(vec![]))]);
    let mut cache = assemble(two_projects(), None, &plugins)
        .await
        .unwrap()
        .file_map_cache
        .unwrap();
    cache.nx_version = "older".into();

    let plugin = Arc::new(FakePlugin::new("deps").with_deps(|_| Ok(vec![])));
    let plugins: Vec<Arc<dyn GraphPlugin>> = vec![plugin.clone()];
    assemble(two_projects(), Some(Arc::new(cache)), &plugins)
        .await
        .unwrap();

    let seen = plugin.seen_files_to_process.lock().unwrap();
    assert_eq!(seen[0].project_file_map.len(), 2);
}

#[tokio::test]
async fn hashes_external_nodes_like_hash_object() {
    // `hashObject({ 'npm:react': '19.0.0' })`: sorted keys, JSON values.
    let expected = crate::native::hasher::hash_array(vec![
        Some("npm:react".into()),
        Some("\"19.0.0\"".into()),
    ]);
    assert_eq!(
        cache::hash_external_nodes(&two_projects().input.external_nodes),
        expected
    );
}

#[tokio::test]
async fn reports_every_hook_it_runs_by_phase() {
    let plugins = as_plugins(vec![
        FakePlugin::new("deps").with_deps(|_| Ok(vec![])),
        FakePlugin::new("meta")
            .with_deps(|_| Err(PluginFailure::Message("no".into())))
            .with_metadata(|_| Ok(ProjectsMetadata::default())),
    ]);
    let settled = Mutex::new(Vec::new());

    let input = two_projects();
    assemble_project_graph(
        input.input,
        input.file_map,
        None,
        &plugins,
        &|hook, plugin, _| {
            settled.lock().unwrap().push((hook, plugin.to_string()));
        },
    )
    .await
    .unwrap();

    assert_eq!(
        settled.into_inner().unwrap(),
        [
            (GraphHook::CreateDependencies, "deps".to_string()),
            (GraphHook::CreateDependencies, "meta".to_string()),
            (GraphHook::CreateMetadata, "meta".to_string()),
        ]
    );
}
