//! The graph pipeline's plugins: hosted plugins answer through their worker
//! host, and core plugins have no graph hooks.

use futures::FutureExt;
use futures::future::BoxFuture;
use std::sync::Arc;

use super::{GraphPlugin, PluginFailure};
use crate::ipc::relayed::Relayed;
use crate::plugins::isolation::client::IsolatedPluginClient;
use crate::plugins::isolation::error::Failure;
use crate::plugins::public_api::{
    CreateDependenciesContext, CreateMetadataContext, CreateNodesContext, CreateNodesResult,
    ProjectsMetadata, RawProjectGraphDependency,
};
use crate::project_graph::ProjectGraph;
use crate::project_graph::configuration::create_nodes::{NodesPlugin, read_results};
use crate::project_graph::core_plugins::CorePlugin;

pub struct HostedNodes {
    pub host: IsolatedPluginClient,
    pub name: String,
    pub index: Option<u32>,
    pub context: Arc<CreateNodesContext>,
}

impl NodesPlugin for HostedNodes {
    fn name(&self) -> &str {
        &self.name
    }

    fn index(&self) -> Option<u32> {
        self.index
    }

    fn create_nodes(
        &self,
        config_files: Vec<String>,
    ) -> BoxFuture<
        'static,
        std::result::Result<Vec<(String, String, CreateNodesResult)>, PluginFailure>,
    > {
        let host = self.host.clone();
        let context = (*self.context).clone();
        async move {
            read_results(
                host.create_nodes(config_files, context, false)
                    .await
                    .map_err(failure)?
                    .unwrap_or_default(),
            )
        }
        .boxed()
    }
}

/// A core plugin has no graph hooks.
pub struct CoreGraphPlugin(pub CorePlugin);

impl GraphPlugin for CoreGraphPlugin {
    fn name(&self) -> &str {
        self.0.name()
    }

    fn has_create_dependencies(&self) -> bool {
        false
    }

    fn has_create_metadata(&self) -> bool {
        false
    }

    fn create_dependencies(
        &self,
        _: Arc<CreateDependenciesContext>,
    ) -> BoxFuture<
        'static,
        std::result::Result<Option<Relayed<Vec<RawProjectGraphDependency>>>, PluginFailure>,
    > {
        async { Ok(None) }.boxed()
    }

    fn create_metadata(
        &self,
        _: Arc<Relayed<ProjectGraph>>,
        _: CreateMetadataContext,
    ) -> BoxFuture<'static, std::result::Result<Option<Relayed<ProjectsMetadata>>, PluginFailure>>
    {
        async { Ok(None) }.boxed()
    }
}

pub struct HostedPlugin {
    pub host: IsolatedPluginClient,
    pub name: String,
    pub has_create_dependencies: bool,
    pub has_create_metadata: bool,
}

impl GraphPlugin for HostedPlugin {
    fn name(&self) -> &str {
        &self.name
    }

    fn has_create_dependencies(&self) -> bool {
        self.has_create_dependencies
    }

    fn has_create_metadata(&self) -> bool {
        self.has_create_metadata
    }

    fn create_dependencies(
        &self,
        context: Arc<CreateDependenciesContext>,
    ) -> BoxFuture<
        'static,
        std::result::Result<Option<Relayed<Vec<RawProjectGraphDependency>>>, PluginFailure>,
    > {
        let host = self.host.clone();
        async move { host.create_dependencies(context).await.map_err(failure) }.boxed()
    }

    fn create_metadata(
        &self,
        graph: Arc<Relayed<ProjectGraph>>,
        context: CreateMetadataContext,
    ) -> BoxFuture<'static, std::result::Result<Option<Relayed<ProjectsMetadata>>, PluginFailure>>
    {
        let host = self.host.clone();
        async move { host.create_metadata(graph, context).await.map_err(failure) }.boxed()
    }
}

pub fn failure(failure: Failure) -> PluginFailure {
    match failure {
        Failure::Worker(value) => PluginFailure::Thrown(value),
        Failure::Client(error) => PluginFailure::Host {
            code: upper_snake(&format!("{:?}", error.code())),
            message: error.to_string(),
            exit_code: error.exit().and_then(|exit| exit.code),
            signal: error.exit().and_then(|exit| exit.signal.clone()),
        },
    }
}

/// `IsolatedPluginClientErrorCode`'s JS value, from its variant name.
fn upper_snake(name: &str) -> String {
    let mut out = String::with_capacity(name.len() + 8);
    for (i, c) in name.chars().enumerate() {
        if c.is_ascii_uppercase() && i > 0 {
            out.push('_');
        }
        out.push(c.to_ascii_uppercase());
    }
    out
}
