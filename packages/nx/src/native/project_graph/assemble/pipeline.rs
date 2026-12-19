//! `buildProjectGraphAndSourceMapsWithoutDaemon` from plugin loading on:
//! createNodes, merging project configurations, workspace files and graph
//! assembly, with plugin results never leaving Rust.

use crate::native::profiler;
use futures::future::BoxFuture;
use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

use super::cache::{CacheInputs, FileMapCache};
use super::{
    AssembleInput, GraphError, GraphPlugin, OnHookSettled, assemble_project_graph,
    file_map_from_workspace,
};
use crate::native::config::nx_json::NxJsonConfiguration;
use crate::native::config::project::ProjectConfiguration;
use crate::native::project_graph::ProjectGraph;
use crate::native::project_graph::configuration::create_nodes::{
    CreateNodesResultEntry, NodesPluginRun, run_create_nodes,
};
use crate::native::project_graph::configuration::merge::{
    ConfigurationError, executor_lookup_projects, executors_to_resolve,
    finish_project_configurations, merge_create_nodes_results,
};
use crate::native::project_graph::configuration::source_maps::ConfigurationSourceMaps;
use crate::native::types::FileData;
use crate::native::workspace::context::WorkspaceContext;
use crate::native::workspace::ignored_index::IgnoredIndexReader;
use crate::native::workspace::types::ProjectFiles;
use crate::native::workspace::workspace_files::get_files;
use indexmap::IndexMap;

pub struct PipelinePlugin {
    /// Unset for a plugin with no createNodes.
    pub nodes: Option<NodesPluginRun>,
    pub graph: Arc<dyn GraphPlugin>,
    /// A default plugin merges after nx.json's plugins and target defaults.
    pub is_default: bool,
}

pub struct PipelineInput {
    pub nx_json: NxJsonConfiguration,
    pub workspace_root: String,
    pub cache_inputs: CacheInputs,
}

/// The workspace's files as the context held them when the build started.
pub struct WorkspaceSnapshot {
    pub files: Vec<FileData>,
    pub reader: IgnoredIndexReader,
}

/// What a daemon keeps between builds: the files by project and the file
/// map cache, so the next build updates instead of regrouping.
pub struct GraphState {
    root_map: HashMap<String, String>,
    project_files: Arc<ProjectFiles>,
    global_files: Arc<Vec<FileData>>,
    file_map_cache: Option<Arc<FileMapCache>>,
}

impl GraphState {
    pub fn file_map_cache(&self) -> Option<Arc<FileMapCache>> {
        self.file_map_cache.clone()
    }
}

/// Files changed since the previous build, with their new hashes.
#[derive(Default)]
pub struct FileChanges {
    pub updated: HashMap<String, String>,
    pub deleted: Vec<String>,
}

pub struct WorkspaceFileReferences {
    pub project_files: Arc<ProjectFiles>,
    pub global_files: Arc<Vec<FileData>>,
    pub all_workspace_files: Arc<Vec<FileData>>,
    pub reader: Arc<IgnoredIndexReader>,
}

pub struct PipelineOutcome {
    pub graph: ProjectGraph,
    pub source_maps: ConfigurationSourceMaps,
    pub configuration_errors: Vec<ConfigurationError>,
    pub graph_errors: Vec<GraphError>,
    pub file_references: WorkspaceFileReferences,
    /// Set only for a build without errors, which alone may seed a later one.
    pub state: Option<Arc<GraphState>>,
}

/// Where a build starts: a previous build's state and the files changed since,
/// or only the file map cache read from disk.
#[derive(Default)]
pub struct PreviousBuild {
    pub state: Option<Arc<GraphState>>,
    pub changes: Option<FileChanges>,
    pub cache: Option<Arc<FileMapCache>>,
}

/// Answers `continuous` for the executors normalization asks about, given
/// the merged projects' executor lookup slice.
pub type ResolveExecutors = dyn Fn(
        Vec<String>,
        IndexMap<String, ProjectConfiguration>,
    ) -> BoxFuture<'static, anyhow::Result<HashMap<String, bool>>>
    + Send
    + Sync;

pub async fn build_project_graph_from_plugins(
    input: PipelineInput,
    plugins: Vec<PipelinePlugin>,
    workspace: WorkspaceSnapshot,
    previous: PreviousBuild,
    resolve_executors: &ResolveExecutors,
    on_settled: &OnHookSettled<'_>,
) -> anyhow::Result<PipelineOutcome> {
    let PipelineInput {
        nx_json,
        workspace_root,
        cache_inputs,
    } = input;
    let PreviousBuild {
        state: previous,
        changes,
        cache: previous_cache,
    } = previous;

    let mut graph_plugins: Vec<Arc<dyn GraphPlugin>> = Vec::with_capacity(plugins.len());
    let mut specified = Vec::new();
    let mut default = Vec::new();
    for plugin in plugins {
        graph_plugins.push(plugin.graph);
        if let Some(run) = plugin.nodes {
            if plugin.is_default {
                default.push(run);
            } else {
                specified.push(run);
            }
        }
    }
    let span = profiler::start();
    let ((specified_results, mut configuration_errors), (default_results, default_errors)) = futures::join!(
        create_nodes_for(specified, on_settled),
        create_nodes_for(default, on_settled)
    );
    configuration_errors.extend(default_errors);
    profiler::record("projectGraph::createNodes", span);

    let span = profiler::start();
    let merged = merge_create_nodes_results(
        &specified_results,
        &default_results,
        &nx_json,
        &mut configuration_errors,
    )?;
    profiler::record("projectGraph::merge", span);
    let span = profiler::start();
    let asked: BTreeSet<String> = executors_to_resolve(&merged, &workspace_root);
    let continuous = if asked.is_empty() {
        HashMap::new()
    } else {
        resolve_executors(
            asked.into_iter().collect(),
            executor_lookup_projects(&merged),
        )
        .await?
    };
    profiler::record("projectGraph::resolveExecutors", span);
    let span = profiler::start();
    let configurations = finish_project_configurations(
        merged,
        &workspace_root,
        &|executor| continuous.get(executor).copied(),
        &mut configuration_errors,
    )?;

    profiler::record("projectGraph::finishConfigurations", span);

    let span = profiler::start();
    let root_map: HashMap<String, String> = configurations
        .project_root_map
        .iter()
        .map(|(root, name)| (root.clone(), name.clone()))
        .collect();
    let file_references = workspace_files(&root_map, workspace, previous.as_deref(), changes)?;
    let file_map = file_map_from_workspace(
        &file_references.project_files,
        &file_references.global_files,
    );

    profiler::record("projectGraph::workspaceFiles", span);

    let span = profiler::start();
    let mut source_maps = configurations.source_maps;
    let assembled = assemble_project_graph(
        AssembleInput {
            project_root_map: configurations.projects,
            external_nodes: configurations.external_nodes,
            nx_json,
            workspace_root,
            cache_inputs,
        },
        file_map,
        previous
            .as_ref()
            .and_then(|p| p.file_map_cache())
            .or(previous_cache),
        &graph_plugins,
        on_settled,
    )
    .await?;
    profiler::record("projectGraph::assemble", span);

    // `applyProjectMetadata` indexes the root-keyed source maps by project
    // name, so an update lands only where a project's name is its root.
    for (project, key, plugin) in assembled.source_map_updates {
        if let Some(source_map) = source_maps.get_mut(&project) {
            source_map.insert(key, (None, plugin));
        }
    }

    let state = (configuration_errors.is_empty() && assembled.errors.is_empty()).then(|| {
        Arc::new(GraphState {
            root_map,
            project_files: Arc::clone(&file_references.project_files),
            global_files: Arc::clone(&file_references.global_files),
            file_map_cache: assembled.file_map_cache.map(Arc::new),
        })
    });

    Ok(PipelineOutcome {
        graph: assembled.graph,
        source_maps,
        configuration_errors,
        graph_errors: assembled.errors,
        file_references,
        state,
    })
}

async fn create_nodes_for(
    runs: Vec<NodesPluginRun>,
    on_settled: &OnHookSettled<'_>,
) -> (Vec<Vec<CreateNodesResultEntry>>, Vec<ConfigurationError>) {
    let outcome = run_create_nodes(runs, on_settled).await;
    let errors = outcome
        .failures
        .into_iter()
        .map(ConfigurationError::CreateNodes)
        .collect();
    (outcome.results, errors)
}

/// The previous build's files with this build's changes applied when the
/// projects kept their roots and names; otherwise the snapshot regrouped.
fn workspace_files(
    root_map: &HashMap<String, String>,
    workspace: WorkspaceSnapshot,
    previous: Option<&GraphState>,
    changes: Option<FileChanges>,
) -> anyhow::Result<WorkspaceFileReferences> {
    let WorkspaceSnapshot { files, reader } = workspace;
    let reader = Arc::new(reader);
    if let Some(previous) = previous.filter(|p| &p.root_map == root_map) {
        let changes = changes.unwrap_or_default();
        let (project_files, global_files) = WorkspaceContext::apply_project_file_updates(
            root_map.clone(),
            &previous.project_files,
            &previous.global_files,
            changes.updated,
            changes.deleted,
        );
        return Ok(WorkspaceFileReferences {
            project_files: Arc::new(project_files),
            global_files: Arc::new(global_files),
            all_workspace_files: Arc::new(files),
            reader,
        });
    }
    let all_workspace_files = Arc::new(files.clone());
    let grouped = get_files(root_map.clone(), files, Arc::clone(&reader))?;
    Ok(WorkspaceFileReferences {
        project_files: Arc::new(grouped.project_file_map),
        global_files: Arc::new(grouped.global_files),
        all_workspace_files,
        reader,
    })
}
