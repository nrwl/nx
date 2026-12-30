use indexmap::IndexMap;
use napi::bindgen_prelude::{Array, FromNapiValue, Result, TypeName, ValidateNapiValue, ValueType};
use napi::{check_status, sys};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_with::skip_serializing_none;
use std::ops::Deref;
use std::ptr;

use super::nx_json::{
    CurrentVersionResolver, FallbackCurrentVersionResolver, ManifestRootToUpdate,
    NxReleaseDockerConfiguration, VersionPrefix,
};
use super::tolerant::{
    FromAuthored, Object, TolerantObject, authored_by_serde, from_authored_by_serde,
    list_from_authored, place, spread_object, tolerant_deserialize, tolerant_object,
};
use super::ts_types::{MaybeAbsent, StringOrNumber, StringOrStrings, True, TrueOr};
use crate::native::ipc::js;
use crate::native::ipc::serde_value::to_value;
use crate::native::ipc::value::{DaemonValue, JsReader, type_of};
use crate::native::project_graph::configuration::utils::{is_truthy, js_to_string};
use crate::native::project_graph::configuration::value::js_insert;

/// A `"..."` key, with the keys authored before and after it.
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
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_bool(true)
    }
}

/// Writes the keys a spread recorded on its sides first, so the `"..."`
/// lands where it was authored. Other keys follow it.
fn serialize_around_spread<S: Serializer, F: Serialize>(
    fields: F,
    spread: Option<&Spread>,
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    let Some(spread) = spread else {
        return fields.serialize(serializer);
    };
    let DaemonValue::Object(mut written) = to_value(&fields).map_err(serde::ser::Error::custom)?
    else {
        return fields.serialize(serializer);
    };
    let mut ordered = IndexMap::with_capacity(written.len());
    let sides = spread
        .before
        .iter()
        .map(String::as_str)
        .chain([Spread::KEY])
        .chain(spread.after.iter().map(String::as_str));
    for key in sides {
        if let Some(value) = written.shift_remove(key) {
            ordered.insert(key.to_string(), value);
        }
    }
    ordered.extend(written);
    ordered.serialize(serializer)
}

/// Takes the `"..."` out of an object, with the keys around it.
fn take_spread(object: &mut Object) -> Option<Spread> {
    let position = object.get_index_of(Spread::KEY)?;
    object.shift_remove(Spread::KEY);
    let mut before: Vec<String> = object.keys().cloned().collect();
    let after = before.split_off(position);
    Some(Spread { before, after })
}

macro_rules! serialize_spread_object {
    ($type:ty) => {
        impl Serialize for $type {
            fn serialize<S: Serializer>(
                &self,
                serializer: S,
            ) -> std::result::Result<S::Ok, S::Error> {
                struct Fields<'a>(&'a $type);
                impl Serialize for Fields<'_> {
                    fn serialize<S: Serializer>(
                        &self,
                        serializer: S,
                    ) -> std::result::Result<S::Ok, S::Error> {
                        <$type>::serialize(self.0, serializer)
                    }
                }
                serialize_around_spread(Fields(self), self.spread.as_ref(), serializer)
            }
        }
    };
}

serialize_spread_object!(TargetUltracacheSettings);
serialize_spread_object!(TargetConfiguration);

tolerant_deserialize!(ProjectMetadata);
tolerant_deserialize!(TargetMetadata);
tolerant_deserialize!(TargetUltracacheSettings);
tolerant_deserialize!(TargetConfiguration);

authored_by_serde!(
    IndexMap<String, Vec<String>>,
    ProjectType,
    ProjectReleaseConfiguration,
    ProjectMetadataJs,
    TargetMetadataHelp,
    UltracacheMode,
);

impl FromAuthored for Vec<String> {
    fn from_authored(value: DaemonValue) -> std::result::Result<Self, DaemonValue> {
        list_from_authored(value, |text| text)
    }
}

impl FromAuthored for Vec<TargetDependency> {
    fn from_authored(value: DaemonValue) -> std::result::Result<Self, DaemonValue> {
        list_from_authored(value, TargetDependency::Target)
    }
}

impl FromAuthored for Vec<InputEntry> {
    fn from_authored(value: DaemonValue) -> std::result::Result<Self, DaemonValue> {
        list_from_authored(value, InputEntry::Named)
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
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectReleaseVersionConfiguration {
    pub version_actions: Option<String>,
    pub version_actions_options: Option<IndexMap<String, DaemonValue>>,
    pub manifest_roots_to_update: Option<Vec<ManifestRootToUpdate>>,
    pub current_version_resolver: Option<CurrentVersionResolver>,
    pub current_version_resolver_metadata: Option<IndexMap<String, DaemonValue>>,
    pub fallback_current_version_resolver: Option<FallbackCurrentVersionResolver>,
    pub version_prefix: Option<VersionPrefix>,
    pub preserve_local_dependency_protocols: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `ProjectConfiguration['release']` in config/workspace-json-project-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectReleaseConfiguration {
    pub version: Option<ProjectReleaseVersionConfiguration>,
    pub docker: Option<TrueOr<NxReleaseDockerConfiguration>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `ProjectConfiguration` in config/workspace-json-project-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(
    rename_all = "camelCase",
    bound(serialize = "R: Serialize + MaybeAbsent")
)]
pub struct ProjectConfiguration<R = String> {
    pub name: Option<String>,
    pub targets: Option<IndexMap<String, TargetConfiguration>>,
    #[serde(skip_serializing_if = "MaybeAbsent::is_absent")]
    pub root: R,
    pub source_root: Option<String>,
    pub project_type: Option<ProjectType>,
    /// Typed per collection in TS but never checked, so any value passes.
    pub generators: Option<IndexMap<String, DaemonValue>>,
    pub implicit_dependencies: Option<Vec<String>>,
    /// Lists of inputs in TS but never checked, so any value passes.
    pub named_inputs: Option<IndexMap<String, DaemonValue>>,
    pub tags: Option<Vec<String>>,
    pub release: Option<Box<ProjectReleaseConfiguration>>,
    pub metadata: Option<Box<ProjectMetadata>>,
    /// Keys project.json files carry that the TS type does not declare,
    /// such as `$schema`.
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `Optional<ProjectConfiguration, 'root'>`, as plugins return it.
pub type OptionalRootProjectConfiguration = ProjectConfiguration<Option<String>>;

/// `ProjectConfiguration['root']`, required or not.
pub trait ProjectRoot: Sized {
    fn from_root(root: Option<String>) -> std::result::Result<Self, String>;
}

impl ProjectRoot for String {
    fn from_root(root: Option<String>) -> std::result::Result<Self, String> {
        root.ok_or_else(|| "missing field `root`".into())
    }
}

impl ProjectRoot for Option<String> {
    fn from_root(root: Option<String>) -> std::result::Result<Self, String> {
        Ok(root)
    }
}

impl<'de, R: ProjectRoot> Deserialize<'de> for ProjectConfiguration<R> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        Self::from_object(Object::deserialize(deserializer)?).map_err(serde::de::Error::custom)
    }
}

impl<R: ProjectRoot> ProjectConfiguration<R> {
    /// Reads a project as the TS merge does. Falsy values it skips read as
    /// absent, and one it would throw on is an error. So is a `root` that is
    /// not a string, which the TS merge accepts.
    fn from_object(object: Object) -> std::result::Result<Self, String> {
        let mut name = None;
        let mut targets = None;
        let mut root = None;
        let mut source_root = None;
        let mut project_type = None;
        let mut generators = None;
        let mut implicit_dependencies = None;
        let mut named_inputs = None;
        let mut tags = None;
        let mut release = None;
        let mut metadata = None;
        let mut rest = Object::new();
        for (key, value) in object {
            match key.as_str() {
                "name" => name = project_name(value),
                "root" => {
                    root = match value {
                        DaemonValue::Null => None,
                        DaemonValue::String(root) => Some(root),
                        _ => return Err("\"root\" must be a string".into()),
                    }
                }
                "sourceRoot" => place(&mut source_root, "sourceRoot", value, &mut rest),
                "projectType" => place(&mut project_type, "projectType", value, &mut rest),
                "release" => place(&mut release, "release", value, &mut rest),
                "targets"
                | "generators"
                | "implicitDependencies"
                | "namedInputs"
                | "tags"
                | "metadata"
                    if !is_truthy(&value) => {}
                "targets" => targets = Some(read_targets(value)?),
                "generators" => generators = Some(spread_object(value)),
                "implicitDependencies" => implicit_dependencies = Some(string_list(&key, value)?),
                "namedInputs" => named_inputs = Some(spread_object(value)),
                "tags" => tags = Some(string_list(&key, value)?),
                "metadata" => {
                    metadata = Some(Box::new(ProjectMetadata::from_object(spread_object(value))))
                }
                _ => {
                    rest.insert(key, value);
                }
            }
        }
        Ok(Self {
            name,
            targets,
            root: R::from_root(root)?,
            source_root,
            project_type,
            generators,
            implicit_dependencies,
            named_inputs,
            tags,
            release,
            metadata,
            rest,
        })
    }
}

/// An authored `name`. A falsy one reads as absent, which the TS treats the
/// same way; a truthy non-string becomes its `String()`.
pub fn project_name(name: DaemonValue) -> Option<String> {
    match name {
        DaemonValue::String(name) => Some(name),
        name if is_truthy(&name) => Some(js_to_string(Some(&name))),
        _ => None,
    }
}

fn read_targets(
    targets: DaemonValue,
) -> std::result::Result<IndexMap<String, TargetConfiguration>, String> {
    spread_object(targets)
        .into_iter()
        .map(|(name, target)| match Object::from_authored(target) {
            Ok(target) => Ok((name, TargetConfiguration::from_object(target))),
            Err(_) => Err(format!("The \"{name}\" target must be an object")),
        })
        .collect()
}

/// `tags` or `implicitDependencies`. TS concatenates any array. It compares
/// `tags` as strings, but throws on an implicit dependency that is not one,
/// which here names a project that does not exist.
fn string_list(key: &str, value: DaemonValue) -> std::result::Result<Vec<String>, String> {
    match value {
        DaemonValue::Array(items) => Ok(items
            .into_iter()
            .map(|item| match item {
                DaemonValue::String(item) => item,
                item => js_to_string(Some(&item)),
            })
            .collect()),
        _ => Err(format!("project.{key}.forEach is not a function")),
    }
}

/// `ProjectMetadata['js']` in config/workspace-json-project-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMetadataJs {
    pub package_name: Option<String>,
    pub package_version: Option<String>,
    /// Untyped: real `exports` nest conditions deeper than `PackageJson['exports']` declares.
    pub package_exports: Option<DaemonValue>,
    pub package_main: Option<String>,
    pub is_in_package_manager_workspaces: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `ProjectMetadata` in config/workspace-json-project-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMetadata {
    pub description: Option<String>,
    pub technologies: Option<Vec<String>>,
    pub target_groups: Option<IndexMap<String, Vec<String>>>,
    pub js: Option<ProjectMetadataJs>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `TargetMetadata['help']['example']` in config/workspace-json-project-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetMetadataHelpExample {
    pub options: Option<IndexMap<String, DaemonValue>>,
    pub args: Option<Vec<String>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `TargetMetadata['help']` in config/workspace-json-project-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetMetadataHelp {
    pub command: Option<String>,
    pub example: Option<TargetMetadataHelpExample>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `TargetMetadata` in config/workspace-json-project-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetMetadata {
    pub description: Option<String>,
    pub technologies: Option<Vec<String>>,
    pub non_atomized_target: Option<String>,
    pub help: Option<TargetMetadataHelp>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

tolerant_object!(ProjectMetadata, place, {
    description: "description",
    technologies: "technologies",
    target_groups: "targetGroups",
    js: "js",
});

tolerant_object!(TargetMetadata, place, {
    description: "description",
    technologies: "technologies",
    non_atomized_target: "nonAtomizedTarget",
    help: "help",
});

/// How a target's tasks participate in Ultracache. Nx Cloud only: nothing in
/// the OSS runner records or applies IO, so every mode behaves as `Off` without
/// it.
#[napi(string_enum = "lowercase")]
#[derive(Default, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UltracacheMode {
    /// Record IO and let the recording stand in for the target's declared
    /// inputs and outputs. The default.
    #[default]
    On,
    /// Record IO and report undeclared reads and writes, but hash and cache
    /// from what the target declared.
    Warn,
    /// Reserved for failing the task on an undeclared read or write. Nothing
    /// enforces that per target yet, so it behaves as `Warn` today.
    Error,
    /// Record nothing, so no report is produced and nothing is applied.
    Off,
}

/// Ultracache settings of a task's target
#[napi(object)]
#[skip_serializing_none]
#[derive(Default, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskUltracacheSettings {
    /// How this target's tasks participate. Defaults to `on`.
    #[napi(ts_type = "'on' | 'warn' | 'error' | 'off'")]
    pub mode: Option<UltracacheMode>,
    /// Collect successful stat metadata accesses as inputs. Defaults to `false`.
    /// Missing-path probes are tracked independently of this setting.
    pub collect_stats: Option<bool>,
    /// Workspace-relative glob patterns for reads that should be excluded
    /// from ultracache reports. The first path segment cannot contain `*`,
    /// and `?`, `!`, `[`, `]` and extglobs are not supported; anchor the
    /// pattern to a directory instead of leading with `**`.
    pub ignore_reads: Option<Vec<String>>,
    /// Workspace-relative glob patterns for writes that should be excluded
    /// from ultracache reports. The first path segment cannot contain `*`,
    /// and `?`, `!`, `[`, `]` and extglobs are not supported; anchor the
    /// pattern to a directory instead of leading with `**`.
    pub ignore_writes: Option<Vec<String>>,
    /// Hash recorded reads of unstable files too: those `.gitignore` or
    /// `.nxignore` exclude, such as dependency outputs. Defaults to the
    /// recording's setting, or `true` when the recording omits it.
    pub include_unstable_files: Option<bool>,
    /// Never hash the folder state of the task's project beside its
    /// Ultracache configuration, even when Nx Cloud asks for it. For projects
    /// where files come and go without changing what the task does. Defaults
    /// to `false`.
    pub exclude_folder_state_hash: Option<bool>,
}

/// `TargetUltracacheSettings` in config/workspace-json-project-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase", remote = "Self")]
pub struct TargetUltracacheSettings {
    #[serde(flatten)]
    pub settings: TaskUltracacheSettings,
    #[serde(rename = "...")]
    pub spread: Option<Spread>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

impl TolerantObject for TargetUltracacheSettings {
    const DECLARED: &'static [&'static str] = &[
        "mode",
        "collectStats",
        "ignoreReads",
        "ignoreWrites",
        "includeUnstableFiles",
        "excludeFolderStateHash",
    ];

    fn from_object(mut object: Object) -> Self {
        let spreads = object.get(Spread::KEY) == Some(&DaemonValue::Bool(true));
        let spread = spreads.then(|| take_spread(&mut object)).flatten();
        let mut settings = TaskUltracacheSettings::default();
        let TaskUltracacheSettings {
            mode,
            collect_stats,
            ignore_reads,
            ignore_writes,
            include_unstable_files,
            exclude_folder_state_hash,
        } = &mut settings;
        let mut rest = Object::new();
        for (key, value) in object {
            let rest = &mut rest;
            match key.as_str() {
                "mode" => place(mode, &key, value, rest),
                "collectStats" => place(collect_stats, &key, value, rest),
                "ignoreReads" => place(ignore_reads, &key, value, rest),
                "ignoreWrites" => place(ignore_writes, &key, value, rest),
                "includeUnstableFiles" => place(include_unstable_files, &key, value, rest),
                "excludeFolderStateHash" => place(exclude_folder_state_hash, &key, value, rest),
                _ => {
                    rest.insert(key, value);
                }
            }
        }
        Self {
            settings,
            spread,
            rest,
        }
    }

    fn rest(&self) -> &Object {
        &self.rest
    }
}

/// A `readyWhen` object with `"...": true`, in authored key order. A key's
/// position relative to `"..."` decides which side of a merge wins it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(transparent)]
pub struct ReadyWhenSpread(pub IndexMap<String, DaemonValue>);

impl<'de> Deserialize<'de> for ReadyWhenSpread {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        let object = IndexMap::<String, DaemonValue>::deserialize(deserializer)?;
        match object.get(Spread::KEY) {
            Some(DaemonValue::Bool(true)) => Ok(Self(object)),
            _ => Err(serde::de::Error::custom(r#"expected "...": true"#)),
        }
    }
}

/// `ReadyWhen` in config/workspace-json-project-json.ts, with `ReadyWhenOptions` inlined.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum ReadyWhen {
    /// Merges with the inherited check, so what it sets can be any part of one.
    Spread(ReadyWhenSpread),
    Url {
        url: String,
        timeout: Option<f64>,
        interval: Option<f64>,
    },
    Port {
        port: StringOrNumber,
        host: Option<String>,
        timeout: Option<f64>,
        interval: Option<f64>,
    },
    Command {
        command: String,
        timeout: Option<f64>,
        interval: Option<f64>,
    },
    LogMatches {
        log_matches: StringOrStrings,
        timeout: Option<f64>,
        interval: Option<f64>,
    },
    Signal {
        signal: True,
        timeout: Option<f64>,
    },
}

/// `readyWhen`, where `None` is an explicit `null`.
impl FromAuthored for Option<ReadyWhen> {
    fn from_authored(value: DaemonValue) -> std::result::Result<Self, DaemonValue> {
        // A check cannot hold a `null` key, which the merge has to keep.
        let has_null = value
            .as_object()
            .is_some_and(|check| check.values().any(DaemonValue::is_null));
        if has_null && value.get(Spread::KEY).is_none() {
            return Err(value);
        }
        from_authored_by_serde(value)
    }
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
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetDependencyConfig {
    pub projects: Option<StringOrStrings>,
    pub dependencies: Option<bool>,
    pub target: String,
    pub params: Option<ForwardMode>,
    pub options: Option<ForwardMode>,
    pub inputs: Option<bool>,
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

/// `InputDefinition` in config/workspace-json-project-json.ts. An object with
/// the keys of several variants reads as the first of them. Each variant
/// keeps keys it does not declare in `rest`, so a tolerated shape survives
/// a round trip.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    untagged,
    rename_all_fields = "camelCase",
    expecting = "expected a string or an object with one of these keys: input, fileset, runtime, env, externalDependencies, dependentTasksOutputFiles, workingDirectory, json, projects"
)]
pub enum InputDefinition {
    Input {
        input: String,
        projects: Option<StringOrStrings>,
        dependencies: Option<bool>,
        always: Option<bool>,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
    Fileset {
        fileset: String,
        dependencies: Option<bool>,
        include_ignored: Option<bool>,
        always: Option<bool>,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
    Runtime {
        runtime: String,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
    Env {
        env: String,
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
        transitive: Option<bool>,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
    WorkingDirectory {
        working_directory: String,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
    Json {
        json: String,
        fields: Option<Vec<String>>,
        exclude_fields: Option<Vec<String>>,
        always: Option<bool>,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    },
    /// An input object with `projects` and no other variant's key. TS
    /// declares `projects` only beside `input`, but resolves the project
    /// names of every input object that has it.
    Projects {
        projects: StringOrStrings,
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

/// A list of inputs as napi reads it, with one reader for all its objects.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct InputEntries(Vec<InputEntry>);

impl From<Vec<InputEntry>> for InputEntries {
    fn from(entries: Vec<InputEntry>) -> Self {
        Self(entries)
    }
}

impl FromIterator<InputEntry> for InputEntries {
    fn from_iter<I: IntoIterator<Item = InputEntry>>(entries: I) -> Self {
        Self(entries.into_iter().collect())
    }
}

impl Deref for InputEntries {
    type Target = [InputEntry];

    fn deref(&self) -> &[InputEntry] {
        &self.0
    }
}

impl TypeName for InputEntries {
    fn type_name() -> &'static str {
        "InputEntries"
    }

    fn value_type() -> ValueType {
        ValueType::Object
    }
}

impl ValidateNapiValue for InputEntries {
    unsafe fn validate(env: sys::napi_env, value: sys::napi_value) -> Result<sys::napi_value> {
        unsafe { Array::validate(env, value) }
    }
}

impl FromNapiValue for InputEntries {
    unsafe fn from_napi_value(env: sys::napi_env, value: sys::napi_value) -> Result<Self> {
        let mut len = 0;
        check_status!(
            unsafe { sys::napi_get_array_length(env, value, &mut len) },
            "Failed to get Array length"
        )?;
        let mut entries = Vec::with_capacity(len as usize);
        let mut reader = None;
        for index in 0..len {
            let mut item = ptr::null_mut();
            check_status!(unsafe { sys::napi_get_element(env, value, index, &mut item) })?;
            // Most inputs are strings, which need no serde reader.
            entries.push(
                if unsafe { type_of(env, item)? } == sys::ValueType::napi_string {
                    InputEntry::Named(unsafe { String::from_napi_value(env, item)? })
                } else {
                    let reader = reader.get_or_insert_with(|| JsReader::new(env));
                    InputEntry::Definition(unsafe { js::read(reader, item)? })
                },
            );
        }
        Ok(Self(entries))
    }
}

/// `TargetConfiguration` in config/workspace-json-project-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase", remote = "Self")]
pub struct TargetConfiguration {
    pub executor: Option<String>,
    pub command: Option<String>,
    pub outputs: Option<Vec<String>>,
    pub depends_on: Option<Vec<TargetDependency>>,
    pub inputs: Option<Vec<InputEntry>>,
    pub options: Option<DaemonValue>,
    pub configurations: Option<IndexMap<String, DaemonValue>>,
    pub default_configuration: Option<String>,
    pub cache: Option<bool>,
    pub ultracache: Option<Box<TargetUltracacheSettings>>,
    pub metadata: Option<Box<TargetMetadata>>,
    pub parallelism: Option<bool>,
    pub continuous: Option<bool>,
    /// `Some(None)` is an explicit `null`, which turns off an inherited check.
    pub ready_when: Option<Option<ReadyWhen>>,
    pub sync_generators: Option<Vec<String>>,
    #[serde(rename = "...")]
    pub spread: Option<Spread>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// Lists a target's keys once, for reading, writing and enumerating them.
/// The struct literal is exhaustive, so a new field has to be listed.
macro_rules! target_object {
    ($($field:ident: $key:literal),+ $(,)?) => {
        impl TolerantObject for TargetConfiguration {
            const DECLARED: &'static [&'static str] = &[$($key),+];

            fn from_object(mut object: Object) -> Self {
                // The merge skips these when they are falsy.
                for key in ["options", "configurations"] {
                    if object.get(key).is_some_and(|value| !is_truthy(value)) {
                        object.shift_remove(key);
                    }
                }
                let spread = take_spread(&mut object);
                $(let mut $field = None;)+
                let mut rest = Object::new();
                for (key, value) in object {
                    match key.as_str() {
                        $($key => place(&mut $field, $key, value, &mut rest),)+
                        _ => {
                            rest.insert(key, value);
                        }
                    }
                }
                Self { $($field,)+ spread, rest }
            }

            fn rest(&self) -> &Object {
                &self.rest
            }
        }

        impl TargetConfiguration {
            /// The keys that have a value, apart from `"..."`.
            pub fn present_keys(&self) -> impl Iterator<Item = &str> {
                [$(self.$field.is_some().then_some($key)),+]
                    .into_iter()
                    .flatten()
                    .chain(self.rest.keys().map(String::as_str))
            }

            /// `target[key]`, typed or not.
            pub fn get(&self, key: &str) -> Option<DaemonValue> {
                let typed = match key {
                    $($key => self.$field.as_ref().map(to_value),)+
                    _ => None,
                };
                match typed {
                    Some(value) => Some(value.expect("a target's value is a JS value")),
                    None => self.rest.get(key).cloned(),
                }
            }

            /// `target[key] = value`, typed when it can be.
            pub fn set(&mut self, key: &str, value: DaemonValue) {
                match key {
                    $($key => {
                        self.$field = None;
                        self.rest.shift_remove($key);
                        place(&mut self.$field, $key, value, &mut self.rest);
                    })+
                    _ => js_insert(&mut self.rest, key.to_string(), value),
                }
            }
        }
    };
}

target_object! {
    executor: "executor",
    command: "command",
    outputs: "outputs",
    depends_on: "dependsOn",
    inputs: "inputs",
    options: "options",
    configurations: "configurations",
    default_configuration: "defaultConfiguration",
    cache: "cache",
    ultracache: "ultracache",
    metadata: "metadata",
    parallelism: "parallelism",
    continuous: "continuous",
    ready_when: "readyWhen",
    sync_generators: "syncGenerators",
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
                    "ultracache": { "mode": "warn", "excludeFolderStateHash": true, "...": true },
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
            InputEntry::Definition(InputDefinition::Input {
                dependencies: Some(true),
                ..
            })
        ));
        assert!(matches!(
            targets["serve"].ready_when,
            Some(Some(ReadyWhen::Port { .. }))
        ));
        let ultracache = build.ultracache.as_ref().unwrap();
        assert_eq!(ultracache.settings.exclude_folder_state_hash, Some(true));
        assert!(ultracache.rest.is_empty());
        assert_eq!(targets["preview"].ready_when, Some(None));
        assert_eq!(targets["build"].ready_when, None);
    }

    #[test]
    fn round_trips_every_input() {
        for input in [
            json!("^production"),
            json!({ "input": "default", "projects": "app", "dependencies": false }),
            json!({ "input": "default", "projects": ["app", "lib"], "always": true }),
            json!({ "fileset": "{projectRoot}/**", "dependencies": true, "includeIgnored": true }),
            json!({ "runtime": "node -v" }),
            json!({ "env": "CI" }),
            json!({ "externalDependencies": ["vite"] }),
            json!({ "dependentTasksOutputFiles": "**/*.d.ts", "transitive": false }),
            json!({ "workingDirectory": "absolute" }),
            json!({ "json": "package.json", "fields": ["name"], "excludeFields": ["version"] }),
            json!({ "input": "production", "dependencies": true, "always": false }),
            json!({ "env": "CI", "pluginOwned": { "deep": [1] } }),
        ] {
            round_trip::<InputEntry>(input);
        }
    }

    #[test]
    fn keeps_projects_on_an_input_object_without_input() {
        let projects_only: InputEntry = round_trip(json!({ "projects": ["app"] }));
        assert!(matches!(
            projects_only,
            InputEntry::Definition(InputDefinition::Projects { .. })
        ));

        let fileset: InputEntry =
            round_trip(json!({ "fileset": "{projectRoot}/**/*", "projects": "app" }));
        let InputEntry::Definition(InputDefinition::Fileset { fileset, rest, .. }) = fileset else {
            panic!("expected a fileset input: {fileset:?}");
        };
        assert_eq!(fileset, "{projectRoot}/**/*");
        assert_eq!(rest["projects"].as_str(), Some("app"));
    }

    #[test]
    fn an_unknown_input_names_the_keys_it_can_have() {
        let error = serde_json::from_value::<InputDefinition>(json!({ "filesets": "src" }))
            .unwrap_err()
            .to_string();
        for key in [
            "input",
            "fileset",
            "runtime",
            "env",
            "externalDependencies",
            "dependentTasksOutputFiles",
            "workingDirectory",
            "json",
            "projects",
        ] {
            assert!(error.contains(key), "{key} is missing from: {error}");
        }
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
    }

    #[test]
    fn ready_when_signal_requires_true() {
        assert!(serde_json::from_value::<ReadyWhen>(json!({ "signal": false })).is_err());
        let _: ReadyWhen = round_trip(json!({ "signal": true, "timeout": 5.0 }));
        let _: ReadyWhen = round_trip(json!({ "logMatches": ["ready", "listening"] }));
    }

    #[test]
    fn writes_a_spread_where_it_was_authored() {
        for json in [
            r#"{"dependsOn":["^build"],"...":true,"cache":true,"executor":"x"}"#,
            r#"{"...":true,"executor":"x","cache":false}"#,
            r#"{"executor":"x","cache":true,"...":true}"#,
            r#"{"executor":"x","ultracache":{"mode":"off","...":true,"ignoreReads":["a"]}}"#,
            r#"{"executor":"x","ultracache":{"ignoreReads":["a"],"...":true}}"#,
        ] {
            let target: TargetConfiguration = serde_json::from_str(json).unwrap();
            assert_eq!(serde_json::to_string(&target).unwrap(), json);
        }
    }

    #[test]
    fn ready_when_spreads_over_an_inherited_check() {
        let _: ReadyWhen = round_trip(json!({ "...": true, "timeout": 1200000 }));
        let _: ReadyWhen = round_trip(json!({ "...": true, "port": 4200 }));
        assert!(
            serde_json::from_value::<ReadyWhen>(json!({ "...": false, "timeout": 5 })).is_err()
        );
    }

    #[test]
    fn keeps_a_value_its_type_cannot_hold() {
        let project: ProjectConfiguration = round_trip(json!({
            "root": "a",
            "projectType": "lib",
            "sourceRoot": null,
            "namedInputs": { "default": "{projectRoot}/**/*" },
            "metadata": { "description": 5, "technologies": ["ts"] },
            "targets": {
                "build": {
                    "cache": "true",
                    "outputs": "{projectRoot}/dist",
                    "dependsOn": null,
                    "inputs": [{ "foo": 1 }],
                    "ultracache": { "mode": "disabled", "collectStats": true },
                    "readyWhen": { "timeout": 5 }
                },
                "serve": { "ultracache": false, "readyWhen": { "url": "u", "port": 1 } }
            }
        }));
        let targets = project.targets.unwrap();
        assert_eq!(targets["build"].cache, None);
        let ultracache = targets["build"].ultracache.as_ref().unwrap();
        assert_eq!(ultracache.settings.collect_stats, Some(true));
        assert_eq!(ultracache.rest["mode"].as_str(), Some("disabled"));
    }

    #[test]
    fn names_what_the_merge_cannot_use() {
        for (json, message) in [
            (
                json!({ "root": "a", "targets": { "build": "x" } }),
                "\"build\" target",
            ),
            (
                json!({ "root": "a", "tags": "x" }),
                "project.tags.forEach is not a function",
            ),
            (json!({ "root": 7 }), "\"root\" must be a string"),
        ] {
            let error = serde_json::from_value::<ProjectConfiguration>(json).unwrap_err();
            assert!(error.to_string().contains(message), "{error}");
        }
    }

    #[test]
    fn a_target_is_read_and_written_by_key() {
        let mut target: TargetConfiguration = round_trip(json!({ "cache": "true", "x": 1 }));
        assert_eq!(target.present_keys().collect::<Vec<_>>(), ["cache", "x"]);
        target.set("cache", DaemonValue::Bool(true));
        assert_eq!(target.cache, Some(true));
        assert!(!target.rest.contains_key("cache"));
        target.set("cache", DaemonValue::Null);
        assert_eq!(target.cache, None);
        assert_eq!(target.get("cache"), Some(DaemonValue::Null));
    }
}
