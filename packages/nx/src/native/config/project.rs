use std::fmt;
use std::marker::PhantomData;

use indexmap::IndexMap;
use serde::de::value::{MapAccessDeserializer, StrDeserializer};
use serde::de::{DeserializeSeed, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use super::nx_json::{
    CurrentVersionResolver, FallbackCurrentVersionResolver, ManifestRootToUpdate,
    NxReleaseDockerConfiguration, StringOrStrings, True, TrueOr, VersionPrefix,
};
use crate::native::ipc::value::DaemonValue;

/// Keeps `null` apart from a missing key in `T | null` fields.
fn nullable<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(deserializer).map(Some)
}

/// A `"..."` key set to `true`, with the keys authored before and after it.
/// A key's position relative to the spread decides which side of a merge
/// wins it, so the position survives deserialization.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Spread {
    pub before: Vec<String>,
    pub after: Vec<String>,
}

impl Spread {
    pub const KEY: &'static str = "...";
}

impl Serialize for Spread {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_bool(true)
    }
}

impl<'de> Deserialize<'de> for Spread {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        True::deserialize(deserializer).map(|_| Spread::default())
    }
}

/// An object type with a `"..."` field, deserialized by its derived
/// `remote = "Self"` impl.
trait SpreadObject: Sized {
    fn deserialize_fields<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error>;
    fn spread_mut(&mut self) -> Option<&mut Spread>;
}

fn deserialize_spread_object<'de, D: Deserializer<'de>, T: SpreadObject>(
    deserializer: D,
) -> Result<T, D::Error> {
    deserializer.deserialize_map(SpreadObjectVisitor(PhantomData))
}

struct SpreadObjectVisitor<T>(PhantomData<T>);

impl<'de, T: SpreadObject> Visitor<'de> for SpreadObjectVisitor<T> {
    type Value = T;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("an object")
    }

    fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<T, A::Error> {
        let mut keys = Vec::new();
        let mut value = T::deserialize_fields(MapAccessDeserializer::new(KeyRecorder {
            inner: map,
            keys: &mut keys,
        }))?;
        if let Some(spread) = value.spread_mut()
            && let Some(position) = keys.iter().position(|k| k == Spread::KEY)
        {
            spread.after = keys.split_off(position + 1);
            keys.pop();
            spread.before = keys;
        }
        Ok(value)
    }
}

/// Passes a map through and keeps its keys in order.
struct KeyRecorder<'k, A> {
    inner: A,
    keys: &'k mut Vec<String>,
}

impl<'de, A: MapAccess<'de>> MapAccess<'de> for KeyRecorder<'_, A> {
    type Error = A::Error;

    fn next_key_seed<K: DeserializeSeed<'de>>(
        &mut self,
        seed: K,
    ) -> Result<Option<K::Value>, A::Error> {
        let Some(key) = self.inner.next_key::<String>()? else {
            return Ok(None);
        };
        let value = seed.deserialize(StrDeserializer::<A::Error>::new(&key))?;
        self.keys.push(key);
        Ok(Some(value))
    }

    fn next_value_seed<V: DeserializeSeed<'de>>(&mut self, seed: V) -> Result<V::Value, A::Error> {
        self.inner.next_value_seed(seed)
    }

    fn size_hint(&self) -> Option<usize> {
        self.inner.size_hint()
    }
}

macro_rules! spread_object_serde {
    ($type:ty) => {
        impl SpreadObject for $type {
            fn deserialize_fields<'de, D: Deserializer<'de>>(
                deserializer: D,
            ) -> Result<Self, D::Error> {
                <$type>::deserialize(deserializer)
            }

            fn spread_mut(&mut self) -> Option<&mut Spread> {
                self.spread.as_mut()
            }
        }

        impl Serialize for $type {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                <$type>::serialize(self, serializer)
            }
        }

        impl<'de> Deserialize<'de> for $type {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                deserialize_spread_object(deserializer)
            }
        }
    };
}

spread_object_serde!(TargetUltracacheSettings);
spread_object_serde!(TargetConfiguration);

/// The type of `ProjectConfiguration['root']`, required or optional.
pub trait ProjectRoot {
    fn is_absent(&self) -> bool;
}

impl ProjectRoot for String {
    fn is_absent(&self) -> bool {
        false
    }
}

impl ProjectRoot for Option<String> {
    fn is_absent(&self) -> bool {
        self.is_none()
    }
}

/// `ProjectsConfigurations` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsConfigurations {
    pub version: f64,
    pub projects: IndexMap<String, ProjectConfiguration>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `ProjectType` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ProjectType {
    #[serde(rename = "library")]
    Library,
    #[serde(rename = "application")]
    Application,
}

/// `ProjectConfiguration['release']['version']` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectReleaseVersionConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_actions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_actions_options: Option<IndexMap<String, DaemonValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manifest_roots_to_update: Option<Vec<ManifestRootToUpdate>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_version_resolver: Option<CurrentVersionResolver>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_version_resolver_metadata: Option<IndexMap<String, DaemonValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_current_version_resolver: Option<FallbackCurrentVersionResolver>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_prefix: Option<VersionPrefix>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preserve_local_dependency_protocols: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `ProjectConfiguration['release']` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectReleaseConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<ProjectReleaseVersionConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docker: Option<TrueOr<NxReleaseDockerConfiguration>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `ProjectConfiguration` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(
    rename_all = "camelCase",
    bound(
        serialize = "R: Serialize + ProjectRoot",
        deserialize = "R: Deserialize<'de>"
    )
)]
pub struct ProjectConfiguration<R = String> {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub targets: Option<IndexMap<String, TargetConfiguration>>,
    #[serde(skip_serializing_if = "ProjectRoot::is_absent")]
    pub root: R,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_type: Option<ProjectType>,
    /// Typed per collection in TS but never checked, so any value passes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generators: Option<IndexMap<String, DaemonValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub implicit_dependencies: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub named_inputs: Option<IndexMap<String, Vec<InputEntry>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release: Option<Box<ProjectReleaseConfiguration>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Box<ProjectMetadata>>,
    /// Keys project.json files carry that the TS type does not declare,
    /// such as `$schema`.
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `Optional<ProjectConfiguration, 'root'>`, as plugins return it.
pub type OptionalRootProjectConfiguration = ProjectConfiguration<Option<String>>;

/// Source location of an owner entry in `ProjectMetadata['owners']`.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnedFilesLocation {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_line: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_line: Option<f64>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `fromConfig` of an owner entry in `ProjectMetadata['owners']`.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnedFilesSource {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<OwnedFilesLocation>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// An entry of `ownedFiles` in `ProjectMetadata['owners']`.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnedFiles {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_config: Option<OwnedFilesSource>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// A value of `ProjectMetadata['owners']` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectOwner {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_files: Option<Vec<OwnedFiles>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `ProjectMetadata['js']` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMetadataJs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_version: Option<String>,
    /// Untyped: real `exports` nest conditions deeper than `PackageJson['exports']` declares.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_exports: Option<DaemonValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_main: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_in_package_manager_workspaces: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `ProjectMetadata` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub technologies: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_groups: Option<IndexMap<String, Vec<String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owners: Option<IndexMap<String, ProjectOwner>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub js: Option<ProjectMetadataJs>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `TargetMetadata['help']['example']` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetMetadataHelpExample {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<IndexMap<String, DaemonValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `TargetMetadata['help']` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetMetadataHelp {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub example: Option<TargetMetadataHelpExample>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `TargetMetadata` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub technologies: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub non_atomized_target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub help: Option<TargetMetadataHelp>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `TaskUltracacheSettings['mode']` in native/tasks/types.rs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum UltracacheMode {
    #[serde(rename = "on")]
    On,
    #[serde(rename = "warn")]
    Warn,
    #[serde(rename = "error")]
    Error,
    #[serde(rename = "off")]
    Off,
}

/// `TargetUltracacheSettings` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", remote = "Self")]
pub struct TargetUltracacheSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<UltracacheMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collect_stats: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ignore_reads: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ignore_writes: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_unstable_files: Option<bool>,
    #[serde(rename = "...", default, skip_serializing_if = "Option::is_none")]
    pub spread: Option<Spread>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `ReadyWhen['port']` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ReadyWhenPort {
    Number(f64),
    String(String),
}

/// `ReadyWhen` in config/workspace-json-project-json.ts, with `ReadyWhenOptions` inlined.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum ReadyWhen {
    Url {
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timeout: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        interval: Option<f64>,
    },
    Port {
        port: ReadyWhenPort,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        host: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timeout: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        interval: Option<f64>,
    },
    Command {
        command: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timeout: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        interval: Option<f64>,
    },
    LogMatches {
        log_matches: StringOrStrings,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timeout: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        interval: Option<f64>,
    },
    Signal {
        signal: True,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timeout: Option<f64>,
    },
}

/// `TargetDependencyConfig['params' | 'options']` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ForwardMode {
    #[serde(rename = "ignore")]
    Ignore,
    #[serde(rename = "forward")]
    Forward,
}

/// `TargetDependencyConfig['waitFor']` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum WaitFor {
    #[serde(rename = "started")]
    Started,
    #[serde(rename = "ready")]
    Ready,
}

/// `TargetDependencyConfig` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetDependencyConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projects: Option<StringOrStrings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dependencies: Option<bool>,
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<ForwardMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<ForwardMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inputs: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_for: Option<WaitFor>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `TargetDependencyConfig | string` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TargetDependency {
    Target(String),
    Config(TargetDependencyConfig),
}

/// `workingDirectory` input values in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum WorkingDirectory {
    #[serde(rename = "relative")]
    Relative,
    #[serde(rename = "absolute")]
    Absolute,
}

/// `InputDefinition` in config/workspace-json-project-json.ts. Each variant
/// keeps keys it does not declare in `rest`, so a tolerated shape survives
/// a round trip.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum InputDefinition {
    /// Any input object with `projects`. TS declares it with `input`, but
    /// resolves the project names of every input object that has `projects`.
    ProjectsInput {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        input: Option<String>,
        projects: StringOrStrings,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        dependencies: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        always: Option<bool>,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
    DependenciesInput {
        input: String,
        dependencies: True,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        always: Option<bool>,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
    Input {
        input: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        always: Option<bool>,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
    DependenciesFileset {
        fileset: String,
        dependencies: True,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        include_ignored: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        always: Option<bool>,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
    Fileset {
        fileset: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        include_ignored: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        always: Option<bool>,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
    Runtime {
        runtime: String,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
    ExternalDependencies {
        external_dependencies: Vec<String>,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
    DependentTasksOutputFiles {
        dependent_tasks_output_files: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        transitive: Option<bool>,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
    Env {
        env: String,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
    WorkingDirectory {
        working_directory: WorkingDirectory,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
    Json {
        json: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fields: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exclude_fields: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        always: Option<bool>,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
}

/// `InputDefinition | string` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum InputEntry {
    Named(String),
    Definition(InputDefinition),
}

/// `TargetConfiguration` in config/workspace-json-project-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", remote = "Self")]
pub struct TargetConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outputs: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depends_on: Option<Vec<TargetDependency>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inputs: Option<Vec<InputEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<DaemonValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configurations: Option<IndexMap<String, DaemonValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_configuration: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ultracache: Option<Box<TargetUltracacheSettings>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Box<TargetMetadata>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parallelism: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuous: Option<bool>,
    /// `Some(None)` is an explicit `null`, which turns off an inherited check.
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub ready_when: Option<Option<ReadyWhen>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_generators: Option<Vec<String>>,
    #[serde(rename = "...", default, skip_serializing_if = "Option::is_none")]
    pub spread: Option<Spread>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn round_trip<T: Serialize + for<'de> Deserialize<'de>>(json: Value) -> T {
        let parsed: T = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), json);
        parsed
    }

    #[test]
    fn passes_through_metadata_a_plugin_leaves_incomplete() {
        // @nx/gradle writes `help` without `example`; the TS host passes it on.
        round_trip::<ProjectMetadata>(json!({
            "targetGroups": {},
            "js": { "packageVersion": "1.0.0" },
            "owners": { "@team": { "ownedFiles": [{ "fromConfig": {} }] } },
        }));
        round_trip::<TargetConfiguration>(json!({
            "executor": "nx:run-commands",
            "metadata": { "help": { "command": "./gradlew help --task build" } },
        }));
    }

    #[test]
    fn passes_through_generator_defaults_of_any_shape() {
        // @nx/gradle's DSL can set a generator's default to a plain string.
        round_trip::<ProjectConfiguration>(json!({
            "root": "app",
            "generators": {
                "@nx/react:component": "components",
                "environments": ["dev", "prod"],
                "tier": 1,
                "enabled": true,
                "@nx/react": { "library": { "style": "scss" } },
            },
        }));
    }

    fn project_json() -> Value {
        json!({
            "name": "my-app",
            "root": "apps/my-app",
            "sourceRoot": "apps/my-app/src",
            "projectType": "application",
            "tags": ["scope:app"],
            "namedInputs": { "local": ["{projectRoot}/**/*", { "runtime": "node -v" }] },
            "release": { "version": { "versionPrefix": "^" }, "docker": true },
            "metadata": {
                "description": "The app",
                "targetGroups": { "E2E": ["e2e"] },
                "js": { "packageName": "my-app", "packageExports": { ".": { "import": { "types": "./a.d.ts" } } } },
                "customKey": { "anything": [1, "two"] }
            },
            "targets": {
                "build": {
                    "executor": "@nx/vite:build",
                    "outputs": ["{options.outputPath}"],
                    "dependsOn": ["^build", { "target": "codegen", "params": "forward", "waitFor": "ready" }],
                    "inputs": [
                        "production",
                        "^production",
                        { "input": "default", "dependencies": true },
                        { "dependentTasksOutputFiles": "**/*.d.ts", "transitive": true },
                        { "workingDirectory": "relative" }
                    ],
                    "options": { "outputPath": "dist/apps/my-app", "extra": { "deep": true } },
                    "configurations": { "production": { "mode": "production" } },
                    "defaultConfiguration": "production",
                    "ultracache": { "mode": "warn", "...": true },
                    "metadata": {
                        "technologies": ["vite"],
                        "help": { "command": "vite --help", "example": { "args": ["--mode"] } },
                        "pluginOwned": "yes"
                    },
                    "...": true
                },
                "serve": {
                    "command": "vite",
                    "continuous": true,
                    "readyWhen": { "port": "{options.port}", "timeout": 1000.0 }
                },
                "preview": { "command": "vite preview", "readyWhen": null }
            }
        })
    }

    #[test]
    fn round_trips_a_project_json_and_keeps_undeclared_keys() {
        let project: ProjectConfiguration = round_trip(project_json());

        let metadata = project.metadata.unwrap();
        assert_eq!(
            metadata.rest["customKey"]
                .get("anything")
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            2
        );
        let targets = project.targets.unwrap();
        let build = &targets["build"];
        assert_eq!(
            build.metadata.as_ref().unwrap().rest["pluginOwned"].as_str(),
            Some("yes")
        );
        assert!(build.options.as_ref().unwrap().get("extra").is_some());
        assert!(matches!(
            build.inputs.as_ref().unwrap()[2],
            InputEntry::Definition(InputDefinition::DependenciesInput { .. })
        ));
        assert!(matches!(
            targets["serve"].ready_when,
            Some(Some(ReadyWhen::Port { .. }))
        ));
        assert_eq!(targets["preview"].ready_when, Some(None));
        assert_eq!(targets["build"].ready_when, None);
    }

    #[test]
    fn root_is_required_unless_optional() {
        let mut json = project_json();
        json.as_object_mut().unwrap().remove("root");

        assert!(serde_json::from_value::<ProjectConfiguration>(json.clone()).is_err());
        let project: OptionalRootProjectConfiguration = round_trip(json);
        assert_eq!(project.root, None);

        let with_root: OptionalRootProjectConfiguration = round_trip(project_json());
        assert_eq!(with_root.root.as_deref(), Some("apps/my-app"));
    }

    #[test]
    fn spread_remembers_the_keys_around_it() {
        let target: TargetConfiguration = serde_json::from_str(
            r#"{"dependsOn":["lint"],"...":true,"cache":true,"ultracache":{"mode":"off","...":true}}"#,
        )
        .unwrap();
        let spread = target.spread.as_ref().unwrap();
        assert_eq!(spread.before, ["dependsOn"]);
        assert_eq!(spread.after, ["cache", "ultracache"]);
        let ultracache = target.ultracache.as_ref().unwrap().spread.as_ref().unwrap();
        assert_eq!(ultracache.before, ["mode"]);
        assert!(ultracache.after.is_empty());

        assert_eq!(
            serde_json::to_value(&target).unwrap(),
            json!({ "dependsOn": ["lint"], "cache": true, "ultracache": { "mode": "off", "...": true }, "...": true })
        );
        assert!(serde_json::from_str::<TargetConfiguration>(r#"{"...":false}"#).is_err());
    }

    #[test]
    fn ready_when_signal_requires_true() {
        assert!(serde_json::from_value::<ReadyWhen>(json!({ "signal": false })).is_err());
        let _: ReadyWhen = round_trip(json!({ "signal": true, "timeout": 5.0 }));
        let _: ReadyWhen = round_trip(json!({ "logMatches": ["ready", "listening"] }));
    }

    #[test]
    fn round_trips_every_input_shape() {
        let shapes = [
            json!({ "input": "production", "projects": "app" }),
            json!({ "input": "production", "projects": ["app", "lib"], "dependencies": true, "always": true }),
            json!({ "input": "production", "dependencies": true, "always": false }),
            json!({ "input": "production", "always": true }),
            json!({ "fileset": "{projectRoot}/**/*", "includeIgnored": true, "always": true }),
            json!({ "fileset": "{projectRoot}/**/*", "dependencies": true, "includeIgnored": false }),
            json!({ "runtime": "node -v" }),
            json!({ "externalDependencies": ["vite"] }),
            json!({ "dependentTasksOutputFiles": "**/*.d.ts", "transitive": true }),
            json!({ "env": "CI" }),
            json!({ "workingDirectory": "absolute" }),
            json!({ "json": "package.json", "fields": ["version"], "excludeFields": ["scripts"], "always": true }),
            json!({ "input": "production", "dependencies": false }),
            json!({ "env": "CI", "pluginOwned": { "deep": [1] } }),
        ];
        for shape in shapes {
            round_trip::<InputEntry>(shape);
        }
    }

    #[test]
    fn keeps_projects_on_an_input_object_without_input() {
        let projects_only: InputEntry = round_trip(json!({ "projects": ["app"] }));
        assert!(matches!(
            projects_only,
            InputEntry::Definition(InputDefinition::ProjectsInput { input: None, .. })
        ));

        let fileset: InputEntry =
            round_trip(json!({ "fileset": "{projectRoot}/**/*", "projects": "app" }));
        let InputEntry::Definition(InputDefinition::ProjectsInput { projects, rest, .. }) = fileset
        else {
            panic!("expected a projects input: {fileset:?}");
        };
        assert_eq!(projects, StringOrStrings::String("app".into()));
        assert_eq!(rest["fileset"].as_str(), Some("{projectRoot}/**/*"));
    }
}
