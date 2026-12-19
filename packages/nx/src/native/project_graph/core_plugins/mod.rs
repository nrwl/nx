//! Nx's own default plugins that need no worker, run in Rust: the graph
//! build calls them directly, and JS calls them through
//! `createNodesWithNativeCorePlugin`.

mod napi;
mod package_json;
mod project_json;

use futures::FutureExt;
use futures::future::BoxFuture;
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::assemble::PluginFailure;
use super::configuration::create_nodes::{NodesPlugin, PluginCreateNodesResults};
use super::configuration::target_normalization::json_to_value;
use super::configuration::value::{Object, Value, js_insert};
use crate::native::config::nx_json::NxJsonConfiguration;
use crate::native::ipc::message_pack;
use crate::native::plugins::public_api::CreateNodesResult;

pub use napi::*;
pub use package_json::PackageJsonEnvironment;

/// What a core plugin reads besides its config files.
pub struct CoreContext {
    pub workspace_root: PathBuf,
    pub nx_json: NxJsonConfiguration,
    pub package_json: PackageJsonEnvironment,
}

/// `createNodesFromFiles`'s outcome: results for the files that produced
/// any, and each failed file's message.
#[derive(Default)]
pub struct CoreOutcome {
    pub results: Vec<(String, CreateNodesResult)>,
    pub errors: Vec<(String, String)>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum CorePlugin {
    PackageJson,
    ProjectJson,
}

impl CorePlugin {
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            package_json::NAME => Some(Self::PackageJson),
            project_json::NAME => Some(Self::ProjectJson),
            _ => None,
        }
    }

    /// Its createNodes glob, as the TS plugin declares it.
    pub fn create_nodes_pattern(self) -> &'static str {
        match self {
            Self::PackageJson => "{package.json,**/package.json,project.json,**/project.json}",
            Self::ProjectJson => "{project.json,**/project.json}",
        }
    }

    /// Nx's default plugins Rust runs, in the order they merge.
    pub const DEFAULTS: [CorePlugin; 2] = [Self::PackageJson, Self::ProjectJson];

    pub fn name(self) -> &'static str {
        match self {
            Self::PackageJson => package_json::NAME,
            Self::ProjectJson => project_json::NAME,
        }
    }

    pub fn create_nodes(self, context: &CoreContext, config_files: &[String]) -> CoreOutcome {
        match self {
            Self::PackageJson => package_json::create_nodes(context, config_files),
            Self::ProjectJson => {
                let mut outcome = CoreOutcome::default();
                for file in config_files {
                    match project_json::create_nodes(&context.workspace_root, file) {
                        Ok(result) => outcome.results.push((file.clone(), result)),
                        Err(message) => outcome.errors.push((file.clone(), message)),
                    }
                }
                outcome
            }
        }
    }
}

/// A core plugin as the graph build's createNodes sees it.
pub struct CoreNodesPlugin {
    pub plugin: CorePlugin,
    pub context: Arc<CoreContext>,
}

impl NodesPlugin for CoreNodesPlugin {
    fn name(&self) -> &str {
        self.plugin.name()
    }

    fn index(&self) -> Option<u32> {
        None
    }

    fn create_nodes(
        &self,
        config_files: Vec<String>,
    ) -> BoxFuture<'static, Result<PluginCreateNodesResults, PluginFailure>> {
        let outcome = self.plugin.create_nodes(&self.context, &config_files);
        let name = self.plugin.name();
        let result = if outcome.errors.is_empty() {
            Ok(outcome
                .results
                .into_iter()
                .map(|(file, result)| (name.to_string(), file, result))
                .collect())
        } else {
            Err(PluginFailure::Thrown(aggregate_error(&outcome)))
        };
        async move { result }.boxed()
    }
}

/// The `AggregateCreateNodesError` a worker would send for these failures.
fn aggregate_error(outcome: &CoreOutcome) -> Value {
    let error = |message: &str| {
        let mut error = Object::new();
        js_insert(&mut error, "message".into(), Value::String(message.into()));
        js_insert(&mut error, "name".into(), Value::String("Error".into()));
        Value::Object(error)
    };
    let mut aggregate = Object::new();
    js_insert(
        &mut aggregate,
        "message".into(),
        Value::String("Failed to create nodes".into()),
    );
    js_insert(
        &mut aggregate,
        "errors".into(),
        Value::Array(
            outcome
                .errors
                .iter()
                .map(|(file, message)| {
                    Value::Array(vec![Value::String(file.clone()), error(message)])
                })
                .collect(),
        ),
    );
    js_insert(
        &mut aggregate,
        "partialResults".into(),
        Value::Array(
            outcome
                .results
                .iter()
                .filter_map(|(file, result)| {
                    let payload = message_pack::encode(result).ok()?;
                    let value: Value = message_pack::deserialize(&payload, None).ok()?;
                    Some(Value::Array(vec![Value::String(file.clone()), value]))
                })
                .collect(),
        ),
    );
    js_insert(
        &mut aggregate,
        "name".into(),
        Value::String("AggregateCreateNodesError".into()),
    );
    Value::Object(aggregate)
}

/// `readJsonFile`: JSON with comments and trailing commas, BOM stripped.
fn read_json(path: &Path, display: &str) -> Result<Value, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let content = String::from_utf8_lossy(&bytes);
    let content = content.strip_prefix('\u{feff}').unwrap_or(&content);
    let options = jsonc_parser::ParseOptions {
        allow_comments: true,
        allow_trailing_commas: true,
        allow_loose_object_property_names: false,
        allow_missing_commas: false,
        allow_single_quoted_strings: false,
        allow_hexadecimal_numbers: false,
        allow_unary_plus_numbers: false,
    };
    match jsonc_parser::parse_to_value(content, &options) {
        Ok(Some(value)) => Ok(json_to_value(value)),
        Ok(None) => Err(format!("ValueExpected in {display}")),
        Err(e) => Err(format!("{} in {display}", e.kind())),
    }
}

/// A value read into its typed model through MessagePack, the format workers
/// send results in, so key order and `'...'` positions survive.
fn typed<T: DeserializeOwned>(value: &Value) -> Result<T, String> {
    let payload = message_pack::encode(value).map_err(|e| e.to_string())?;
    message_pack::deserialize(&payload, None).map_err(|e| e.to_string())
}

fn to_value<T: Serialize>(value: &T) -> Result<Value, String> {
    let payload = message_pack::encode(value).map_err(|e| e.to_string())?;
    message_pack::deserialize(&payload, None).map_err(|e| e.to_string())
}

/// POSIX `path.dirname`.
fn dirname(path: &str) -> &str {
    match path.rfind('/') {
        Some(0) => "/",
        Some(index) => &path[..index],
        None => ".",
    }
}
