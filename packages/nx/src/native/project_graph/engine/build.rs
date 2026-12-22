//! A graph build from a workspace snapshot: the registry's plugins, each
//! plugin's config files, and the pipeline from createNodes on.

use indexmap::IndexMap;
use std::sync::Arc;

use futures::FutureExt;
use std::future::Future;

use super::registry::{
    GlobPlugin, LoadedPlugins, PendingGlob, PluginRegistry, PluginSource, RegisteredPlugin,
    RegistryError,
};
use crate::native::config::nx_json::NxJsonConfiguration;
use crate::native::config::project::ProjectConfiguration;
use crate::native::glob::plugin_globs::{PluginGlobMatcher, PluginGlobs};
use crate::native::ipc::relayed::Relayed;
use crate::native::plugins::public_api::CreateNodesContext;
use crate::native::project_graph::assemble::cache::hash_lock_files;
use crate::native::project_graph::assemble::napi::{
    CoreGraphPlugin, HostedNodes, HostedPlugin, NativeGraphInput,
};
use crate::native::project_graph::assemble::pipeline::{
    FileChanges, PipelineInput, PipelineOutcome, PipelinePlugin, PreviousBuild, ResolveExecutors,
    WorkspaceSnapshot, build_project_graph_from_plugins,
};
use crate::native::project_graph::assemble::prefetch::PrefetchedNodes;
use crate::native::project_graph::assemble::{GraphPlugin, OnHookSettled};
use crate::native::project_graph::configuration::create_nodes::{
    CreateNodesResultEntry, NodesPlugin, NodesPluginRun,
};
use crate::native::project_graph::configuration::merge::merge_create_nodes_results;
use crate::native::project_graph::core_plugins::{CoreContext, CoreNodesPlugin, CorePlugin};
use crate::native::types::FileData;

/// Why a build could not run.
#[derive(Debug, thiserror::Error)]
pub enum BuildError {
    #[error("{0}")]
    Inputs(String),
    #[error("{0}")]
    Plugins(RegistryError),
    #[error("{0}")]
    Pipeline(String),
}

/// A finished build and the plugins it ran.
pub struct Built {
    pub outcome: PipelineOutcome,
    pub plugins: Arc<LoadedPlugins>,
}

/// Builds the graph with the registry's plugins from the workspace snapshot
/// `snapshot` resolves to. Plugins start loading before it does; `previous`
/// says where the build starts, given the snapshot's files.
#[allow(clippy::too_many_arguments)]
pub async fn build(
    registry: &PluginRegistry,
    mut input: NativeGraphInput,
    snapshot: impl Future<Output = WorkspaceSnapshot> + Send + 'static,
    previous: impl FnOnce(&[FileData]) -> PreviousBuild,
    resolve_executors: &ResolveExecutors,
    on_settled: &OnHookSettled<'_>,
    on_plugins_ready: &(dyn Fn(&[Arc<RegisteredPlugin>]) + Sync),
) -> Result<Built, BuildError> {
    let snapshot = snapshot
        .map(|WorkspaceSnapshot { files, reader }| (Arc::new(files), reader))
        .boxed()
        .shared();
    let pending_glob: PendingGlob = snapshot
        .clone()
        .map(|(files, _)| {
            Arc::new(move |globs: &PluginGlobs| glob_files(&files, globs)) as Arc<GlobPlugin>
        })
        .boxed()
        .shared();
    let core = Arc::new(CoreContext {
        workspace_root: (&input.workspace_root).into(),
        nx_json: input.nx_json.clone(),
        package_json: input.package_json.clone(),
    });
    let projects = {
        let (glob, core) = (pending_glob.clone(), Arc::clone(&core));
        let nx_json = input.nx_json.clone();
        async move { default_projects(&core, glob.await.as_ref(), &nx_json) }
    };

    let plugins = registry
        .plugins_for(
            &input.nx_json,
            &input.default_plugins,
            &input.workspace_root,
            projects,
            pending_glob.clone(),
        )
        .await
        .map_err(BuildError::Plugins)?;
    on_plugins_ready(&plugins.plugins);
    let (files, reader) = snapshot.await;
    let glob = pending_glob.await;
    input.cache_inputs.lock_file_hash = hash_lock_files(&files, &input.lock_files)
        .map_err(|e| BuildError::Inputs(e.to_string()))?;
    let previous = previous(&files);

    let nodes_context = Arc::new(CreateNodesContext {
        nx_json_configuration: Relayed::of(&input.nx_json)
            .map_err(|e| BuildError::Inputs(e.to_string()))?,
        workspace_root: input.workspace_root.clone(),
    });
    let mut pipeline_plugins = Vec::with_capacity(plugins.plugins.len());
    for plugin in &plugins.plugins {
        let config_files = match &plugin.create_nodes_pattern {
            Some(_) => {
                Some(glob(&plugin.globs()).map_err(|e| BuildError::Pipeline(e.to_string()))?)
            }
            None => None,
        };
        let (nodes, graph): (Option<Arc<dyn NodesPlugin>>, Arc<dyn GraphPlugin>) =
            match &plugin.source {
                PluginSource::Hosted(host) => {
                    let hosted: Arc<dyn NodesPlugin> = Arc::new(HostedNodes {
                        host: host.clone(),
                        name: plugin.name.clone(),
                        index: plugin.index,
                        context: Arc::clone(&nodes_context),
                    });
                    let nodes = match config_files
                        .as_deref()
                        .and_then(|files| plugin.take_prefetch(files))
                    {
                        Some(call) => {
                            Arc::new(PrefetchedNodes::new(call, hosted)) as Arc<dyn NodesPlugin>
                        }
                        None => hosted,
                    };
                    let graph = Arc::new(HostedPlugin {
                        host: host.clone(),
                        name: plugin.name.clone(),
                        has_create_dependencies: plugin.has_create_dependencies,
                        has_create_metadata: plugin.has_create_metadata,
                    });
                    (Some(nodes), graph)
                }
                PluginSource::Core(core_plugin) => (
                    Some(Arc::new(CoreNodesPlugin {
                        plugin: *core_plugin,
                        context: Arc::clone(&core),
                    }) as Arc<dyn NodesPlugin>),
                    Arc::new(CoreGraphPlugin(*core_plugin)),
                ),
            };
        pipeline_plugins.push(PipelinePlugin {
            nodes: nodes
                .zip(config_files)
                .map(|(plugin, config_files)| NodesPluginRun {
                    plugin,
                    config_files,
                }),
            graph,
            is_default: plugin.is_default,
        });
    }

    let outcome = build_project_graph_from_plugins(
        PipelineInput {
            nx_json: input.nx_json,
            workspace_root: input.workspace_root,
            cache_inputs: input.cache_inputs,
        },
        pipeline_plugins,
        WorkspaceSnapshot {
            files: Arc::try_unwrap(files).unwrap_or_else(|files| (*files).clone()),
            reader,
        },
        previous,
        resolve_executors,
        on_settled,
    )
    .await;
    // A prefetch the build did not reach still holds its plugin's session.
    for plugin in &plugins.plugins {
        plugin.release_prefetch();
    }
    Ok(Built {
        outcome: outcome.map_err(|e| BuildError::Pipeline(e.to_string()))?,
        plugins,
    })
}

/// The files a plugin's `createNodes` pattern, `include` and `exclude` select,
/// in path order, as `WorkspaceContext.globPluginFiles` does.
fn glob_files(files: &[FileData], globs: &PluginGlobs) -> anyhow::Result<Vec<String>> {
    let matcher = PluginGlobMatcher::new(globs)?;
    Ok(files
        .iter()
        .filter(|file| matcher.is_match(&file.file))
        .map(|file| file.file.clone())
        .collect())
}

/// The projects Nx's own default plugins find, which locate local plugins.
fn default_projects(
    core: &CoreContext,
    glob: &GlobPlugin,
    nx_json: &NxJsonConfiguration,
) -> IndexMap<String, ProjectConfiguration> {
    let results: Vec<Vec<CreateNodesResultEntry>> = CorePlugin::DEFAULTS
        .into_iter()
        .map(|plugin| {
            let globs = PluginGlobs {
                pattern: Some(plugin.create_nodes_pattern().into()),
                include: None,
                exclude: None,
                name: Some(plugin.name().into()),
                index: None,
            };
            let files = glob(&globs).unwrap_or_default();
            plugin
                .create_nodes(core, &files)
                .results
                .into_iter()
                .map(|(file, result)| CreateNodesResultEntry {
                    plugin: plugin.name().into(),
                    file,
                    result,
                    plugin_index: None,
                })
                .collect()
        })
        .collect();
    let mut errors = Vec::new();
    merge_create_nodes_results(&[], &results, nx_json, &mut errors)
        .map(|merged| merged.root_map().clone())
        .unwrap_or_default()
}

/// What changed between a previous build's files and `current`, both sorted
/// by path: files added or rehashed, and files gone.
pub fn diff_files(previous: &[FileData], current: &[FileData]) -> FileChanges {
    let mut changes = FileChanges::default();
    let (mut old, mut new) = (previous.iter().peekable(), current.iter().peekable());
    loop {
        match (old.peek(), new.peek()) {
            (Some(o), Some(n)) => match o.file.cmp(&n.file) {
                std::cmp::Ordering::Less => {
                    changes.deleted.push(o.file.clone());
                    old.next();
                }
                std::cmp::Ordering::Greater => {
                    changes.updated.insert(n.file.clone(), n.hash.clone());
                    new.next();
                }
                std::cmp::Ordering::Equal => {
                    if o.hash != n.hash {
                        changes.updated.insert(n.file.clone(), n.hash.clone());
                    }
                    old.next();
                    new.next();
                }
            },
            (Some(o), None) => {
                changes.deleted.push(o.file.clone());
                old.next();
            }
            (None, Some(n)) => {
                changes.updated.insert(n.file.clone(), n.hash.clone());
                new.next();
            }
            (None, None) => return changes,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files(entries: &[(&str, &str)]) -> Vec<FileData> {
        entries
            .iter()
            .map(|(file, hash)| FileData {
                file: (*file).into(),
                hash: (*hash).into(),
            })
            .collect()
    }

    #[test]
    fn diffs_added_rehashed_and_deleted_files() {
        let previous = files(&[("a.ts", "1"), ("b.ts", "1"), ("d.ts", "1")]);
        let current = files(&[("a.ts", "1"), ("b.ts", "2"), ("c.ts", "1")]);

        let changes = diff_files(&previous, &current);

        let mut updated: Vec<_> = changes.updated.into_iter().collect();
        updated.sort();
        assert_eq!(
            updated,
            [("b.ts".into(), "2".into()), ("c.ts".into(), "1".into())]
        );
        assert_eq!(changes.deleted, ["d.ts"]);
    }
}
