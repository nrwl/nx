//! `buildProjectGraphUsingProjectFileMap` in project-graph/build-project-graph.ts:
//! assembles the project graph from merged project configurations, running
//! each plugin's `createDependencies` and `createMetadata`.

pub mod builder;
pub mod cache;
mod normalize;

#[cfg(not(target_arch = "wasm32"))]
pub mod napi;
pub mod output;
#[cfg(not(target_arch = "wasm32"))]
pub mod pipeline;
pub mod prefetch;

#[cfg(test)]
mod tests;

use crate::native::profiler;
use futures::future::{BoxFuture, join_all};
use indexmap::IndexMap;
use serde::Deserialize;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::native::config::nx_json::NxJsonConfiguration;
use crate::native::config::project::ProjectConfiguration;
use crate::native::ipc::relayed::Relayed;
use crate::native::ipc::value::DaemonValue;
use crate::native::plugins::public_api::{
    CreateDependenciesContext, CreateMetadataContext, ProjectsMetadata, RawProjectGraphDependency,
};
use crate::native::project_graph::configuration::source_maps::SourceMap;
use crate::native::project_graph::configuration::target_merging::merge_metadata;
use crate::native::project_graph::file_map::{FileData, FileMap};
use crate::native::project_graph::{ProjectGraph, ProjectGraphExternalNode};
use crate::native::types::FileData as WorkspaceFileData;
use crate::native::workspace::types::ProjectFiles;
use builder::{GraphBuilder, restore_cached_deps};
use cache::{
    CacheInputs, CachedFileData, FileMapCache, create_file_map_cache, extract_cached_file_data,
    hash_external_nodes, should_recompute_whole_graph,
};
use normalize::{Projects, normalize_project_nodes, workspace_validity_error};

/// A source-map key a `createMetadata` merge attributed to a plugin.
pub type SourceMapKey = String;

pub const PROJECT_GRAPH_VERSION: &str = "6.0";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GraphHook {
    CreateNodes,
    CreateDependencies,
    CreateMetadata,
}

/// Told when one plugin's hook settles, with how long it ran.
pub type OnHookSettled<'a> = dyn Fn(GraphHook, &str, Duration) + Send + Sync + 'a;

/// What a hook failed with: the value a plugin threw, or a host failure.
#[derive(Debug, Clone)]
pub enum PluginFailure {
    Thrown(DaemonValue),
    Host {
        code: String,
        message: String,
        exit_code: Option<i32>,
        signal: Option<String>,
    },
    Message(String),
}

/// A plugin as the assembler calls it. A hook a plugin does not offer
/// resolves to `None`.
pub trait GraphPlugin: Send + Sync {
    fn name(&self) -> &str;
    fn has_create_dependencies(&self) -> bool;
    fn has_create_metadata(&self) -> bool;
    fn create_dependencies(
        &self,
        context: Arc<CreateDependenciesContext>,
    ) -> BoxFuture<'static, Result<Option<Relayed<Vec<RawProjectGraphDependency>>>, PluginFailure>>;
    fn create_metadata(
        &self,
        graph: Arc<Relayed<ProjectGraph>>,
        context: CreateMetadataContext,
    ) -> BoxFuture<'static, Result<Option<Relayed<ProjectsMetadata>>, PluginFailure>>;
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssembleInput {
    /// Merged configurations keyed by project root.
    pub project_root_map: IndexMap<String, ProjectConfiguration>,
    pub external_nodes: IndexMap<String, ProjectGraphExternalNode>,
    pub nx_json: NxJsonConfiguration,
    pub workspace_root: String,
    pub cache_inputs: CacheInputs,
}

/// The errors `AggregateProjectGraphError` carries, by the type TS rebuilds.
#[derive(Debug, Clone)]
pub enum GraphError {
    WorkspaceValidity(String),
    ProcessDependencies {
        plugin: String,
        cause: PluginFailure,
    },
    CreateMetadata {
        plugin: String,
        cause: PluginFailure,
    },
}

pub struct Assembled {
    pub graph: ProjectGraph,
    /// Set only for a graph without errors, which alone may seed a later build.
    pub file_map_cache: Option<FileMapCache>,
    pub errors: Vec<GraphError>,
    /// `[project, key, plugin]` for each source-map entry metadata now owns.
    pub source_map_updates: Vec<(String, SourceMapKey, String)>,
}

pub async fn assemble_project_graph(
    input: AssembleInput,
    file_map: FileMap,
    previous_cache: Option<Arc<FileMapCache>>,
    plugins: &[Arc<dyn GraphPlugin>],
    on_settled: &OnHookSettled<'_>,
) -> anyhow::Result<Assembled> {
    let AssembleInput {
        project_root_map,
        external_nodes,
        nx_json,
        workspace_root,
        cache_inputs,
    } = input;

    let mut projects: Projects = IndexMap::with_capacity(project_root_map.len());
    for project in project_root_map.into_values() {
        // `String(project.name)`, as the TS assembler keys them.
        let name = project.name.clone().unwrap_or_else(|| "undefined".into());
        projects.insert(name, project);
    }

    let span = profiler::start();
    let mut errors = Vec::new();
    if let Some(message) = workspace_validity_error(&projects)? {
        errors.push(GraphError::WorkspaceValidity(message));
    }

    let external_nodes_hash = hash_external_nodes(&external_nodes);
    let usable_cache = previous_cache.filter(|cache| {
        let reusable = !should_recompute_whole_graph(
            cache,
            &projects,
            &nx_json,
            &cache_inputs,
            &external_nodes_hash,
        );
        tracing::debug!(reusable, "file map cache");
        reusable
    });
    let (files_to_process, cached_file_data) = match &usable_cache {
        Some(cache) => extract_cached_file_data(&file_map, cache),
        None => (file_map.clone(), CachedFileData::default()),
    };

    let mut builder = GraphBuilder::empty(file_map);
    builder.set_version(PROJECT_GRAPH_VERSION);
    let mut relayed_external_nodes = IndexMap::with_capacity(external_nodes.len());
    for (key, node) in &external_nodes {
        let relayed = Relayed::of(node)?;
        builder.add_external_node(&node.name, relayed.clone())?;
        relayed_external_nodes.insert(key.clone(), relayed);
    }
    normalize_project_nodes(&mut projects, &workspace_root, &mut builder)?;
    let (init_graph, file_map) = builder.finish()?;

    let context = Arc::new(CreateDependenciesContext {
        external_nodes: Some(relayed_external_nodes),
        projects: projects
            .iter()
            .map(|(name, project)| Ok((name.clone(), Relayed::of(project)?)))
            .collect::<anyhow::Result<_>>()?,
        nx_json_configuration: Relayed::of(&nx_json)?,
        file_map,
        files_to_process,
        workspace_root,
    });

    profiler::record("projectGraph::assemble::nodes", span);

    let span = profiler::start();
    let mut builder = GraphBuilder::new(init_graph, context.file_map.clone());
    errors.extend(run_create_dependencies(plugins, &context, &mut builder, on_settled).await);
    let (graph_with_deps, file_map) = builder.finish()?;
    profiler::record("projectGraph::assemble::createDependencies", span);

    let span = profiler::start();
    let metadata_context = CreateMetadataContext {
        nx_json_configuration: context.nx_json_configuration.clone(),
        workspace_root: context.workspace_root.clone(),
    };
    let (updated_graph, metadata_errors, source_map_updates) =
        apply_project_metadata(graph_with_deps, plugins, metadata_context, on_settled).await?;
    errors.extend(metadata_errors);
    profiler::record("projectGraph::assemble::createMetadata", span);

    let span = profiler::start();
    let mut builder = GraphBuilder::new(updated_graph, file_map);
    restore_cached_deps(builder.file_map_mut(), &cached_file_data);
    apply_implicit_dependencies(&projects, &mut builder)?;
    let (graph, file_map) = builder.finish()?;

    profiler::record("projectGraph::assemble::implicitDependencies", span);

    let span = profiler::start();
    let file_map_cache = errors
        .is_empty()
        .then(|| create_file_map_cache(&nx_json, &cache_inputs, file_map, external_nodes_hash));

    profiler::record("projectGraph::assemble::fileMapCache", span);

    Ok(Assembled {
        graph,
        file_map_cache,
        errors,
        source_map_updates,
    })
}

async fn run_create_dependencies(
    plugins: &[Arc<dyn GraphPlugin>],
    context: &Arc<CreateDependenciesContext>,
    builder: &mut GraphBuilder,
    on_settled: &OnHookSettled<'_>,
) -> Vec<GraphError> {
    let plugins: Vec<&Arc<dyn GraphPlugin>> = plugins
        .iter()
        .filter(|p| p.has_create_dependencies())
        .collect();
    let results = join_all(plugins.iter().map(|plugin| {
        let settled = plugin.create_dependencies(Arc::clone(context));
        async move {
            let started = Instant::now();
            let result = settled.await;
            on_settled(
                GraphHook::CreateDependencies,
                plugin.name(),
                started.elapsed(),
            );
            result
        }
    }))
    .await;

    let mut errors = Vec::new();
    for (plugin, result) in plugins.into_iter().zip(results) {
        let added = result.and_then(|dependencies| {
            let dependencies = match dependencies {
                Some(relayed) => relayed
                    .read()
                    .map_err(|e| PluginFailure::Message(e.to_string()))?,
                None => Vec::new(),
            };
            for dependency in dependencies {
                builder
                    .add_dependency(&dependency)
                    .map_err(|e| PluginFailure::Message(e.to_string()))?;
            }
            Ok(())
        });
        if let Err(cause) = added {
            errors.push(GraphError::ProcessDependencies {
                plugin: plugin.name().to_string(),
                cause,
            });
        }
    }
    errors
}

type MetadataOutcome = (
    ProjectGraph,
    Vec<GraphError>,
    Vec<(String, SourceMapKey, String)>,
);

async fn apply_project_metadata(
    graph: ProjectGraph,
    plugins: &[Arc<dyn GraphPlugin>],
    context: CreateMetadataContext,
    on_settled: &OnHookSettled<'_>,
) -> anyhow::Result<MetadataOutcome> {
    let plugins: Vec<&Arc<dyn GraphPlugin>> =
        plugins.iter().filter(|p| p.has_create_metadata()).collect();
    let shared = Arc::new(Relayed::of(&graph)?);
    let results = join_all(plugins.iter().map(|plugin| {
        let settled = plugin.create_metadata(Arc::clone(&shared), context.clone());
        async move {
            let started = Instant::now();
            let result = settled.await;
            on_settled(GraphHook::CreateMetadata, plugin.name(), started.elapsed());
            result
        }
    }))
    .await;
    let mut graph = graph;

    let mut errors = Vec::new();
    let mut source_map_updates = Vec::new();
    for (plugin, result) in plugins.into_iter().zip(results) {
        let projects_metadata = match result.and_then(|metadata| {
            metadata
                .map(|relayed| relayed.read())
                .transpose()
                .map_err(|e| PluginFailure::Message(e.to_string()))
        }) {
            Ok(metadata) => metadata.unwrap_or_default(),
            Err(cause) => {
                errors.push(GraphError::CreateMetadata {
                    plugin: plugin.name().to_string(),
                    cause,
                });
                continue;
            }
        };
        for (project, entry) in projects_metadata {
            let Some(node) = graph.nodes.get_mut(&project) else {
                continue;
            };
            let Some(incoming) = entry.read()?.metadata else {
                continue;
            };
            let mut data = node.data.read()?;
            let mut recorded = SourceMap::new();
            let merged = merge_metadata(
                Some(&mut recorded),
                Some(&(None, plugin.name().to_string())),
                "metadata",
                &incoming,
                data.metadata.as_deref_mut(),
            )?;
            data.metadata = Some(Box::new(merged));
            node.data = Relayed::of(&data)?;
            source_map_updates.extend(
                recorded
                    .into_keys()
                    .map(|key| (project.clone(), key, plugin.name().to_string())),
            );
        }
    }
    Ok((graph, errors, source_map_updates))
}

/// The file map the workspace context found, as the graph models it.
/// Projects are sorted so plugins see the same order on every build.
pub fn file_map_from_workspace(
    project_files: &ProjectFiles,
    global_files: &[WorkspaceFileData],
) -> FileMap {
    let to_model = |files: &[WorkspaceFileData]| -> Vec<FileData> {
        files
            .iter()
            .map(|f| FileData {
                file: f.file.clone(),
                hash: f.hash.clone(),
                deps: None,
            })
            .collect()
    };
    let mut project_file_map: IndexMap<String, Vec<FileData>> = project_files
        .iter()
        .map(|(project, files)| (project.clone(), to_model(files)))
        .collect();
    project_file_map.sort_keys();
    FileMap {
        non_project_files: to_model(global_files),
        project_file_map,
    }
}

/// `applyImplicitDependencies` in utils/implicit-project-dependencies.ts.
fn apply_implicit_dependencies(
    projects: &Projects,
    builder: &mut GraphBuilder,
) -> anyhow::Result<()> {
    for (source, project) in projects {
        for target in project.implicit_dependencies.iter().flatten() {
            match target.strip_prefix('!') {
                Some(removed) => builder.remove_dependency(source, removed)?,
                None => builder.add_implicit_dependency(source, target)?,
            }
        }
    }
    Ok(())
}
