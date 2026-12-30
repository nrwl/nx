use std::path::PathBuf;

use nx_core::plugins::public_api::CreateNodesResult;
use nx_core::project_graph::core_plugins::{CoreContext, CorePlugin, PackageJsonEnvironment};
use nx_project_graph::config::nx_json::NxJsonConfiguration;

use crate::ipc::js::Js;

#[napi(object, object_from_js = false)]
pub struct NativeCorePluginOutcome {
    #[napi(
        ts_type = "Array<[string, import('../project-graph/plugins/public-api').CreateNodesResult]>"
    )]
    pub results: Js<Vec<(String, CreateNodesResult)>>,
    /// `[file, message]` for each file that failed.
    pub errors: Vec<Vec<String>>,
}

/// A core plugin's createNodes, for JS callers. Unknown plugins answer
/// nothing.
#[napi]
pub fn create_nodes_with_native_core_plugin(
    plugin: String,
    config_files: Vec<String>,
    workspace_root: String,
    #[napi(ts_arg_type = "import('../config/nx-json').NxJsonConfiguration")] nx_json: Js<
        NxJsonConfiguration,
    >,
    #[napi(
        ts_arg_type = "import('../project-graph/plugins/native-core-plugins').PackageJsonEnvironment"
    )]
    package_json: Js<PackageJsonEnvironment>,
) -> NativeCorePluginOutcome {
    let context = CoreContext {
        workspace_root: PathBuf::from(workspace_root),
        nx_json: nx_json.0,
        package_json: package_json.0,
    };
    let outcome = CorePlugin::from_name(&plugin)
        .map(|plugin| plugin.create_nodes(&context, &config_files))
        .unwrap_or_default();
    NativeCorePluginOutcome {
        results: Js(outcome.results),
        errors: outcome
            .errors
            .into_iter()
            .map(|(file, message)| vec![file, message])
            .collect(),
    }
}
