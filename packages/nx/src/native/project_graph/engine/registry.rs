//! The plugins a graph build runs. JS resolves each configured plugin to the
//! options its worker host needs; the registry starts and loads those hosts,
//! runs the core plugins itself, and starts each hosted plugin's createNodes
//! as soon as it loads. Hosts are reused until nx.json's `plugins` or the
//! default plugins that apply change.

use futures::TryFutureExt;
use futures::future::{BoxFuture, Shared, join_all};
use indexmap::IndexMap;
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, RwLock};
use tokio::sync::oneshot;

use crate::native::config::nx_json::{NxJsonConfiguration, PluginConfiguration};
use crate::native::config::project::ProjectConfiguration;
use crate::native::glob::plugin_globs::PluginGlobs;
use crate::native::ipc::relayed::Relayed;
use crate::native::ipc::value::DaemonValue;
use crate::native::plugins::isolation::client::{IsolatedPluginClient, IsolatedPluginClientHooks};
use crate::native::plugins::isolation::error::Failure;
use crate::native::plugins::isolation::launcher::SocketPathSource;
use crate::native::plugins::isolation::lifecycle::{PluginHook, PluginPhase};
use crate::native::plugins::isolation::napi::{
    ClientLimits, NativeIsolatedPluginClientOptions, client_from_options,
};
use crate::native::plugins::public_api::CreateNodesContext;
use crate::native::project_graph::assemble::PluginFailure;
use crate::native::project_graph::assemble::napi::failure;
use crate::native::project_graph::configuration::create_nodes::{
    PluginCreateNodesResults, read_results,
};
use crate::native::project_graph::core_plugins::CorePlugin;

/// What JS needs to resolve the configured plugins: the entries from
/// nx.json, and the projects the default plugins find, which locate local
/// plugins. Without `projects`, JS leaves out the plugins that need them.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginResolution {
    pub plugins: Vec<PluginConfiguration>,
    pub default_plugins: Vec<String>,
    pub projects: Option<IndexMap<String, ProjectConfiguration>>,
}

/// A plugin JS resolved: its host's options, its position in nx.json
/// `plugins`, and whether it is one of Nx's default plugins.
#[napi(object, object_to_js = false)]
pub struct ResolvedPlugin {
    pub options: NativeIsolatedPluginClientOptions,
    pub index: Option<u32>,
    pub is_default: bool,
}

pub type ResolvePlugins = dyn Fn(PluginResolution) -> BoxFuture<'static, anyhow::Result<Vec<ResolvedPlugin>>>
    + Send
    + Sync;

/// What a plugin answers to: a worker host, or a core plugin run in Rust.
pub enum PluginSource {
    Hosted(IsolatedPluginClient),
    Core(CorePlugin),
}

type PrefetchedCall = oneshot::Receiver<Result<PluginCreateNodesResults, PluginFailure>>;

/// A createNodes call started when the plugin loaded, with the files it ran on.
pub struct Prefetch {
    pub config_files: Vec<String>,
    pub call: PrefetchedCall,
}

pub struct RegisteredPlugin {
    pub name: String,
    pub index: Option<u32>,
    pub is_default: bool,
    pub include: Option<Vec<String>>,
    pub exclude: Option<Vec<String>>,
    pub create_nodes_pattern: Option<String>,
    pub has_create_dependencies: bool,
    pub has_create_metadata: bool,
    pub has_pre_tasks_execution: bool,
    pub has_post_tasks_execution: bool,
    pub source: PluginSource,
    prefetch: Mutex<Option<Prefetch>>,
}

impl RegisteredPlugin {
    pub fn globs(&self) -> PluginGlobs {
        PluginGlobs {
            pattern: self.create_nodes_pattern.clone(),
            include: self.include.clone(),
            exclude: self.exclude.clone(),
            name: Some(self.name.clone()),
            index: self.index,
        }
    }

    /// The prefetched call, when it ran on exactly `config_files`. A call on
    /// other files is released, and the caller runs the plugin itself.
    pub fn take_prefetch(&self, config_files: &[String]) -> Option<PrefetchedCall> {
        let prefetch = self.prefetch.lock().unwrap().take()?;
        if prefetch.config_files == config_files {
            return Some(prefetch.call);
        }
        self.release(prefetch.call);
        None
    }

    /// Releases a prefetched call nothing took, once it settles.
    pub fn release_prefetch(&self) {
        if let Some(prefetch) = self.prefetch.lock().unwrap().take() {
            self.release(prefetch.call);
        }
    }

    fn release(&self, call: PrefetchedCall) {
        let PluginSource::Hosted(host) = &self.source else {
            return;
        };
        let host = host.clone();
        napi::bindgen_prelude::spawn(async move {
            let _ = call.await;
            host.notify_phase_aborted(PluginPhase::Graph, PluginHook::CreateNodes);
        });
    }
}

/// Every plugin a build runs, specified plugins first, as nx.json orders them.
pub struct LoadedPlugins {
    plugins_key: String,
    pub plugins: Vec<Arc<RegisteredPlugin>>,
}

/// Why the plugins could not be loaded.
#[derive(Debug)]
pub enum RegistryError {
    /// JS could not resolve the configured plugins.
    Resolve(String),
    /// A plugin's worker failed to start or load.
    Load { plugin: String, failure: Failure },
    /// A plugin loaded, but its load reply does not have the declared types.
    LoadReply { plugin: String, message: String },
}

impl std::fmt::Display for RegistryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Resolve(message) => f.write_str(message),
            Self::Load {
                failure: Failure::Client(error),
                ..
            } => write!(f, "{error}"),
            Self::Load {
                plugin,
                failure: Failure::Worker(thrown),
            } => write!(
                f,
                "Could not load plugin \"{plugin}\": {}",
                thrown_message(thrown).unwrap_or("it threw while loading")
            ),
            Self::LoadReply { plugin, message } => {
                write!(
                    f,
                    "Could not read what plugin \"{plugin}\" loaded: {message}"
                )
            }
        }
    }
}

fn thrown_message(thrown: &DaemonValue) -> Option<&str> {
    match thrown {
        DaemonValue::Object(error) => error.get("message").and_then(|m| m.as_str()),
        _ => None,
    }
}

/// A plugin whose worker did not take the environment it was sent.
#[napi(object, object_from_js = false)]
pub struct PluginEnvFailure {
    pub plugin: String,
    pub message: String,
}

/// Hears each worker a host starts: its pid, plugin name and nx.json index.
pub type OnSpawned = Arc<dyn Fn(u32, &str, Option<u32>) + Send + Sync>;

/// Globs a plugin's config files against the build's workspace snapshot.
pub type GlobPlugin = dyn Fn(&PluginGlobs) -> anyhow::Result<Vec<String>> + Send + Sync;

/// The build's glob, once its snapshot is taken.
pub type PendingGlob = Shared<BoxFuture<'static, Arc<GlobPlugin>>>;

pub struct PluginRegistry {
    resolve: Arc<ResolvePlugins>,
    hooks: IsolatedPluginClientHooks,
    on_spawned: Option<OnSpawned>,
    limits: ClientLimits,
    sockets: Arc<RwLock<SocketPathSource>>,
    loaded: tokio::sync::Mutex<Option<Arc<LoadedPlugins>>>,
}

impl PluginRegistry {
    pub fn new(
        resolve: Arc<ResolvePlugins>,
        hooks: IsolatedPluginClientHooks,
        on_spawned: Option<OnSpawned>,
        limits: ClientLimits,
        sockets: SocketPathSource,
    ) -> Self {
        Self {
            resolve,
            hooks,
            on_spawned,
            limits,
            sockets: Arc::new(RwLock::new(sockets)),
            loaded: tokio::sync::Mutex::new(None),
        }
    }

    /// Where workers started from now on listen, for plugins already loaded too.
    pub fn set_sockets(&self, sockets: SocketPathSource) {
        *self.sockets.write().unwrap() = sockets;
    }

    fn sockets(&self) -> SocketPathSource {
        let sockets = Arc::clone(&self.sockets);
        Arc::new(move || {
            let current = sockets.read().unwrap().clone();
            current()
        })
    }

    /// Forwards `env` to every plugin's running worker, once any load in
    /// progress is done. Workers started later get `spawn_env`.
    pub async fn set_worker_env(
        &self,
        env: HashMap<String, String>,
        spawn_env: HashMap<String, String>,
    ) -> Vec<PluginEnvFailure> {
        let Some(loaded) = self.loaded.lock().await.clone() else {
            return Vec::new();
        };
        let forwards = loaded.plugins.iter().filter_map(|plugin| {
            let PluginSource::Hosted(host) = &plugin.source else {
                return None;
            };
            host.set_spawn_env(spawn_env.clone());
            let env = env.clone();
            Some(async move {
                let failure = host.set_worker_env(env).await.err()?;
                Some(PluginEnvFailure {
                    plugin: plugin.name.clone(),
                    message: match failure {
                        Failure::Client(error) => error.to_string(),
                        Failure::Worker(thrown) => thrown_message(&thrown)
                            .unwrap_or("its worker threw")
                            .to_string(),
                    },
                })
            })
        });
        join_all(forwards).await.into_iter().flatten().collect()
    }

    /// The plugins for this nx.json and these default plugins, loading them
    /// when its `plugins` or the defaults changed.
    /// Plugins Node can resolve on its own start loading at once; `projects`,
    /// what the default plugins found, is awaited only to locate local
    /// plugins. `glob` selects a plugin's config files for its prefetch.
    pub async fn plugins_for(
        &self,
        nx_json: &NxJsonConfiguration,
        default_plugins: &[String],
        workspace_root: &str,
        projects: impl Future<Output = IndexMap<String, ProjectConfiguration>>,
        glob: PendingGlob,
    ) -> Result<Arc<LoadedPlugins>, RegistryError> {
        let configured = nx_json.plugins.clone().unwrap_or_default();
        let plugins_key =
            serde_json::to_string(&(&configured, default_plugins)).unwrap_or_default();
        let mut loaded = self.loaded.lock().await;
        if let Some(current) = loaded.as_ref().filter(|l| l.plugins_key == plugins_key) {
            return Ok(Arc::clone(current));
        }
        if let Some(previous) = loaded.take() {
            dispose(&previous);
        }
        let resolve = |projects| {
            (self.resolve)(PluginResolution {
                plugins: configured.clone(),
                default_plugins: default_plugins.to_vec(),
                projects,
            })
            .map_err(|e| RegistryError::Resolve(e.to_string()))
        };
        let resolved = resolve(None).await?;
        let local: Vec<u32> = (0..configured.len() as u32)
            .filter(|index| !resolved.iter().any(|p| p.index == Some(*index)))
            .collect();

        let context = Arc::new(CreateNodesContext {
            nx_json_configuration: Relayed::of(nx_json)
                .map_err(|e| RegistryError::Resolve(e.to_string()))?,
            workspace_root: workspace_root.into(),
        });
        let mut specified = Vec::new();
        let mut defaults = Vec::new();
        let load = |plugin: ResolvedPlugin| {
            let name = plugin.options.name.clone();
            let mut hooks = self.hooks.clone();
            if let Some(on_spawned) = &self.on_spawned {
                let on_spawned = Arc::clone(on_spawned);
                let (spawned_name, index) = (name.clone(), plugin.index);
                hooks.on_spawned = Some(Arc::new(move |pid| on_spawned(pid, &spawned_name, index)));
            }
            let host = client_from_options(plugin.options, hooks, self.limits, self.sockets());
            let glob = glob.clone();
            let context = Arc::clone(&context);
            async move {
                let load = host.load().await.map_err(|failure| {
                    host.dispose();
                    RegistryError::Load {
                        plugin: name.clone(),
                        failure,
                    }
                })?;
                let typed = |message: crate::native::ipc::message_pack::Error| {
                    host.dispose();
                    RegistryError::LoadReply {
                        plugin: name.clone(),
                        message: message.to_string(),
                    }
                };
                let loaded_name = load.name.read().map_err(typed)?;
                let include = load.include.map(|v| v.read()).transpose().map_err(typed)?;
                let exclude = load.exclude.map(|v| v.read()).transpose().map_err(typed)?;
                let create_nodes_pattern = load
                    .create_nodes_pattern
                    .map(|v| v.read())
                    .transpose()
                    .map_err(typed)?;
                let registered = Arc::new(RegisteredPlugin {
                    name: loaded_name,
                    index: plugin.index,
                    is_default: plugin.is_default,
                    include,
                    exclude,
                    create_nodes_pattern,
                    has_create_dependencies: load.has_create_dependencies,
                    has_create_metadata: load.has_create_metadata,
                    has_pre_tasks_execution: load.has_pre_tasks_execution,
                    has_post_tasks_execution: load.has_post_tasks_execution,
                    source: PluginSource::Hosted(host),
                    prefetch: Mutex::new(None),
                });
                prefetch(&registered, glob.await.as_ref(), &context);
                Ok::<_, RegistryError>(registered)
            }
        };
        let local_loads = async {
            if local.is_empty() {
                return Ok(Vec::new());
            }
            let resolved = resolve(Some(projects.await)).await?;
            let loads = resolved
                .into_iter()
                .filter(|p| p.index.is_some_and(|index| local.contains(&index)))
                .map(load);
            Ok(join_all(loads).await)
        };
        let (results, local_results) =
            futures::join!(join_all(resolved.into_iter().map(load)), local_loads);
        let mut failures = Vec::new();
        let local_results = local_results.unwrap_or_else(|failure| vec![Err(failure)]);
        for result in results.into_iter().chain(local_results) {
            match result {
                Ok(plugin) if plugin.is_default => defaults.push(plugin),
                Ok(plugin) => specified.push(plugin),
                Err(failure) => failures.push(failure),
            }
        }
        if let Some(failure) = failures.into_iter().next() {
            for plugin in specified.iter().chain(&defaults) {
                if let PluginSource::Hosted(host) = &plugin.source {
                    host.dispose();
                }
            }
            return Err(failure);
        }
        defaults.extend(CorePlugin::DEFAULTS.into_iter().map(|core| {
            Arc::new(RegisteredPlugin {
                name: core.name().into(),
                index: None,
                is_default: true,
                include: None,
                exclude: None,
                create_nodes_pattern: Some(core.create_nodes_pattern().into()),
                has_create_dependencies: false,
                has_create_metadata: false,
                has_pre_tasks_execution: false,
                has_post_tasks_execution: false,
                source: PluginSource::Core(core),
                prefetch: Mutex::new(None),
            })
        }));
        specified.sort_by_key(|plugin| plugin.index);
        let plugins = Arc::new(LoadedPlugins {
            plugins_key,
            plugins: specified.into_iter().chain(defaults).collect(),
        });
        *loaded = Some(Arc::clone(&plugins));
        Ok(plugins)
    }

    /// Stops every worker; the next build loads the plugins again.
    pub async fn dispose(&self) {
        if let Some(previous) = self.loaded.lock().await.take() {
            dispose(&previous);
        }
    }
}

fn dispose(plugins: &LoadedPlugins) {
    for plugin in &plugins.plugins {
        plugin.release_prefetch();
        if let PluginSource::Hosted(host) = &plugin.source {
            host.dispose();
        }
    }
}

/// Starts a hosted plugin's createNodes on the files it matches now.
fn prefetch(plugin: &Arc<RegisteredPlugin>, glob: &GlobPlugin, context: &CreateNodesContext) {
    let PluginSource::Hosted(host) = &plugin.source else {
        return;
    };
    if plugin.is_default || plugin.create_nodes_pattern.is_none() {
        return;
    }
    let Ok(config_files) = glob(&plugin.globs()) else {
        return;
    };
    let (sender, call) = oneshot::channel();
    let host = host.clone();
    let files = config_files.clone();
    let context = context.clone();
    napi::bindgen_prelude::spawn(async move {
        let result = host
            .create_nodes(files, context, false)
            .await
            .map(Option::unwrap_or_default)
            .map_err(failure)
            .and_then(read_results);
        let _ = sender.send(result);
    });
    *plugin.prefetch.lock().unwrap() = Some(Prefetch { config_files, call });
}
