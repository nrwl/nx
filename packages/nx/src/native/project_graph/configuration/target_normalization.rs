//! project-graph/utils/project-configuration/target-normalization.ts, with the
//! error classes it throws from project-graph/error-types.ts and
//! utils/git-worktrees.ts in [`git_worktrees`].

use std::fmt;
use std::path::Path;

use indexmap::IndexMap;
use jsonc_parser::{JsonValue, ParseOptions};

use super::source_maps::ConfigurationSourceMaps;
use super::target_merging::{
    TargetMergingError, resolve_command_syntactic_sugar, resolve_nx_tokens_in_options,
};
use super::utils::{NX_SPREAD_TOKEN, is_truthy};
use super::value::{Object, Value, is_typeof_object, js_insert};
use crate::native::config::project::{
    ProjectConfiguration, TargetConfiguration, TargetUltracacheSettings, project_name,
};
use crate::native::config::tolerant::TolerantObject;

pub use git_worktrees::{WorktreeConflictAdvice, analyze_worktree_conflicts};

/// `schema.continuous` of an executor's schema, or `None` when the executor
/// cannot be resolved or its schema leaves `continuous` unset.
pub type ExecutorContinuous<'a> = &'a dyn Fn(&str) -> Option<bool>;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("The project in {project_root} has no name provided.")]
pub struct ProjectWithNoNameError {
    pub project_root: String,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("The project \"{project_name}\" is defined in multiple locations.")]
pub struct ProjectWithExistingNameError {
    pub project_name: String,
    pub project_root: String,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ValidateProjectError {
    #[error(transparent)]
    NoName(#[from] ProjectWithNoNameError),
    #[error(transparent)]
    ExistingName(#[from] ProjectWithExistingNameError),
}

/// `projects` maps each validated name to its root; the configurations
/// themselves are the root map's entries.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error(
    "The projects in the following directories have no name provided:\n  - {}",
    project_roots.join("\n  - ")
)]
pub struct ProjectsWithNoNameError {
    pub project_roots: Vec<String>,
    pub projects: IndexMap<String, String>,
}

/// `projects` maps each validated name to its root; the configurations
/// themselves are the root map's entries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MultipleProjectsWithSameNameError {
    pub conflicts: IndexMap<String, Vec<String>>,
    pub projects: IndexMap<String, String>,
    pub worktree_advice: Option<WorktreeConflictAdvice>,
}

const RENAME_ADVICE: &str = "Set a unique name for each project in a project.json inside the project's root. If the project does not currently have a project.json, you can create one that contains only a name.";

impl fmt::Display for MultipleProjectsWithSameNameError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut lines =
            vec!["The following projects are defined in multiple locations:".to_string()];
        for (project, roots) in &self.conflicts {
            let mut entry = vec![format!("- {project}: ")];
            entry.extend(roots.iter().map(|root| format!("  - {root}")));
            lines.push(entry.join("\n"));
        }
        lines.push(String::new());
        match &self.worktree_advice {
            Some(advice) if !advice.ignore_targets.is_empty() => {
                lines.push("Some of these are inside git worktrees nested in this workspace. A worktree is a full checkout, so every project in it collides with the one it was checked out from.".into());
                lines.push(String::new());
                lines.push(
                    "To fix those, add the following to the .gitignore in the workspace root:"
                        .into(),
                );
                lines.extend(advice.ignore_targets.iter().map(|t| format!("  {t}")));
                if !advice.explains_all_conflicts {
                    lines.push(String::new());
                    lines.push(format!("The rest are not from worktrees. {RENAME_ADVICE}"));
                }
            }
            _ => lines.push(format!("To fix this, s{}", &RENAME_ADVICE[1..])),
        }
        f.write_str(&lines.join("\n"))
    }
}

impl std::error::Error for MultipleProjectsWithSameNameError {}

/// `message` is the TS constructor argument; the TS `message` property adds
/// the `[Configuration Error]:` line, as `Display` does.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("[Configuration Error]:\n{message}")]
pub struct WorkspaceValidityError {
    pub message: String,
}

/// An error inside the `AggregateError` that `validateAndNormalizeProjectRootMap` throws.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ProjectConfigurationError {
    #[error(transparent)]
    MultipleProjectsWithSameName(#[from] MultipleProjectsWithSameNameError),
    #[error(transparent)]
    ProjectsWithNoName(#[from] ProjectsWithNoNameError),
    #[error(transparent)]
    WorkspaceValidity(#[from] WorkspaceValidityError),
}

#[derive(Debug, thiserror::Error)]
pub enum ValidateAndNormalizeError {
    /// The TS `AggregateError`, whose message is empty.
    #[error("")]
    Aggregate(Vec<ProjectConfigurationError>),
    #[error(transparent)]
    TargetMerging(#[from] TargetMergingError),
}

/// What `{}[name]` finds on `Object.prototype`: a truthy value with no `root`.
const OBJECT_PROTOTYPE_KEYS: [&str; 12] = [
    "constructor",
    "__defineGetter__",
    "__defineSetter__",
    "hasOwnProperty",
    "__lookupGetter__",
    "__lookupSetter__",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toString",
    "valueOf",
    "__proto__",
    "toLocaleString",
];

/// `knownProjects[name]?.root` when `knownProjects[name]` is truthy.
fn known_root<'a>(
    known_projects: &'a IndexMap<String, String>,
    name: &str,
) -> Option<Option<&'a str>> {
    match known_projects.get(name) {
        Some(root) => Some(Some(root)),
        None if OBJECT_PROTOTYPE_KEYS.contains(&name) => Some(None),
        None => None,
    }
}

fn truthy_name(project: &ProjectConfiguration) -> Option<&str> {
    project.name.as_deref().filter(|name| !name.is_empty())
}

/// `known_projects` maps each known name to its root.
pub fn validate_project(
    project: &mut ProjectConfiguration,
    known_projects: &IndexMap<String, String>,
    workspace_root: &str,
) -> Result<(), ValidateProjectError> {
    if truthy_name(project).is_none() {
        let package_json = path_join(&[workspace_root, &project.root, "package.json"]);
        match read_json_name(Path::new(&package_json)).and_then(project_name) {
            Some(name) if !name.is_empty() => project.name = Some(name),
            _ => {
                return Err(ProjectWithNoNameError {
                    project_root: project.root.clone(),
                }
                .into());
            }
        }
    }
    let name = project.name.as_deref().unwrap_or_default();
    if known_root(known_projects, name).is_some_and(|root| root != Some(project.root.as_str())) {
        return Err(ProjectWithExistingNameError {
            project_name: name.to_string(),
            project_root: project.root.clone(),
        }
        .into());
    }
    Ok(())
}

/// Expands `command` syntactic sugar, replaces tokens in options, and defaults
/// `continuous` from the executor's schema. `target` is left untouched.
pub fn normalize_target(
    target: &TargetConfiguration,
    project: &ProjectConfiguration,
    executor_continuous: ExecutorContinuous<'_>,
    error_msg_key: &str,
) -> Result<TargetConfiguration, TargetMergingError> {
    let mut target = target.clone();
    target.configurations.get_or_insert_default();

    let mut target = resolve_command_syntactic_sugar(target, &project.root)?;

    target.options = Some(resolve_nx_tokens_in_options(
        target.options.as_ref(),
        project,
        error_msg_key,
    )?);

    if let Some(configurations) = &mut target.configurations {
        for (configuration, options) in configurations.iter_mut() {
            // The TS interpolates the target object itself into this key.
            let key = format!("{}:[object Object]:{configuration}", project.root);
            *options = resolve_nx_tokens_in_options(Some(&*options), project, &key)?;
        }
    }

    // `??=`, which keeps an off-type value but not `null`.
    if target
        .get("parallelism")
        .is_none_or(|value| value.is_null())
    {
        target.set("parallelism", Value::Bool(true));
    }

    if let Some(executor) = target.executor.as_deref().filter(|e| !e.is_empty())
        && target.get("continuous").is_none()
        && executor_continuous(executor) == Some(true)
    {
        target.continuous = Some(true);
    }

    Ok(target)
}

/// Where a target's messages say its config is and which source set it.
struct TargetPlace<'a> {
    project_name: &'a str,
    project_root: &'a str,
    target_name: &'a str,
    source_maps: &'a ConfigurationSourceMaps,
}

impl TargetPlace<'_> {
    /// `"<target>" in project "<project>"` and `describeOrigin` for `property`.
    fn describe(&self, property: &str) -> String {
        let key = format!("targets.{}", self.target_name);
        let source = self.source_maps.get(self.project_root).and_then(|map| {
            map.get(&format!("{key}.{property}"))
                .or_else(|| map.get(&key))
        });
        let origin = match source {
            Some((Some(file), _)) if !file.is_empty() => format!(" (defined in {file})"),
            Some((_, plugin)) if !plugin.is_empty() => format!(" (defined by {plugin})"),
            _ => String::new(),
        };
        format!(
            "\"{}\" in project \"{}\"{origin}",
            self.target_name, self.project_name
        )
    }
}

/// `describeUltracacheValue`.
fn describe_value(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Array(_) => "an array",
        Value::Object(_) => "a object",
        Value::Bool(_) => "a boolean",
        Value::Number(_) => "a number",
        Value::BigInt { .. } => "a bigint",
        Value::String(_) => "a string",
    }
}

const ULTRACACHE_MODES: [&str; 4] = ["on", "warn", "error", "off"];

fn validate_target_ultracache(
    target: &TargetConfiguration,
    place: &TargetPlace<'_>,
) -> Vec<String> {
    let Some(ultracache) = target.get("ultracache") else {
        return Vec::new();
    };
    let place = place.describe("ultracache");
    let Value::Object(ultracache) = &ultracache else {
        return vec![format!(
            "The \"ultracache\" configuration for target {place} must be an object, but it is {}.",
            describe_value(&ultracache)
        )];
    };

    let is_known =
        |key: &str| key == NX_SPREAD_TOKEN || TargetUltracacheSettings::DECLARED.contains(&key);
    let mut errors: Vec<String> = ultracache
        .keys()
        .filter(|key| !is_known(key))
        .map(|key| format!(
            "\"ultracache.{key}\" for target {place} is not an ultracache option. Supported options are \"mode\", \"collectStats\", \"ignoreReads\", \"ignoreWrites\", \"includeUnstableFiles\" and \"excludeFolderStateHash\"."
        ))
        .collect();

    if let Some(mode) = ultracache.get("mode")
        && !mode.as_str().is_some_and(|m| ULTRACACHE_MODES.contains(&m))
    {
        let supported = ULTRACACHE_MODES
            .map(|mode| format!("\"{mode}\""))
            .join(", ");
        let found = match mode {
            Value::String(mode) => format!("\"{mode}\""),
            mode => describe_value(mode).to_string(),
        };
        errors.push(format!(
            "\"ultracache.mode\" for target {place} must be one of {supported}, but it is {found}."
        ));
    }

    for key in [
        "collectStats",
        "includeUnstableFiles",
        "excludeFolderStateHash",
    ] {
        if let Some(value) = ultracache.get(key)
            && !matches!(value, Value::Bool(_))
        {
            errors.push(format!(
                "\"ultracache.{key}\" for target {place} must be a boolean, but it is {}.",
                describe_value(value)
            ));
        }
    }

    for key in ["ignoreReads", "ignoreWrites"] {
        match ultracache.get(key) {
            None => {}
            Some(Value::Array(globs)) => {
                if let Some((index, glob)) = globs
                    .iter()
                    .enumerate()
                    .find(|(_, glob)| glob.as_str().is_none())
                {
                    errors.push(format!(
                        "\"ultracache.{key}[{index}]\" for target {place} must be a glob pattern string, but it is {}.",
                        describe_value(glob)
                    ));
                }
            }
            Some(value) => errors.push(format!(
                "\"ultracache.{key}\" for target {place} must be an array of glob patterns, but it is {}.",
                describe_value(value)
            )),
        }
    }
    errors
}

fn validate_target_ready_when(
    target: &TargetConfiguration,
    place: &TargetPlace<'_>,
) -> Vec<String> {
    // Tasks of other targets never read it.
    if target.continuous != Some(true) {
        return Vec::new();
    }
    let Some(ready_when) = target.get("readyWhen").filter(|check| !check.is_null()) else {
        return Vec::new();
    };
    let reasons = ready_when_shape_errors(&ready_when);
    if reasons.is_empty() {
        return Vec::new();
    }
    let place = place.describe("readyWhen");
    reasons
        .into_iter()
        .map(|reason| format!("Target {place} has an invalid \"readyWhen\": {reason}."))
        .collect()
}

const PROBE_KEYS: [&str; 5] = ["url", "port", "command", "logMatches", "signal"];

/// `MAX_DURATION` in tasks-runner/readiness/ready-when-shape.ts.
const MAX_DURATION: f64 = 2_147_483_647.0;

/// `getReadyWhenShapeErrors` in tasks-runner/readiness/ready-when-shape.ts,
/// apart from an object with no probe, which `validateTargetReadyWhen` accepts:
/// it is a spread that found no check to extend.
fn ready_when_shape_errors(ready_when: &Value) -> Vec<String> {
    if !is_typeof_object(ready_when) {
        return vec!["expected an object".into()];
    }
    let get = |key: &str| ready_when.get(key).filter(|value| !value.is_null());
    let present: Vec<&str> = PROBE_KEYS
        .into_iter()
        .filter(|key| get(key).is_some())
        .collect();
    if present.is_empty() {
        return Vec::new();
    }

    let mut errors = Vec::new();
    if present.len() > 1 {
        errors.push(format!(
            "expected exactly one of {}",
            PROBE_KEYS.map(|key| format!("\"{key}\"")).join(", ")
        ));
    }
    for key in ["timeout", "interval"] {
        if get(key).is_some_and(|value| !is_integer_within(value, 1.0, MAX_DURATION)) {
            errors.push(format!(
                "\"{key}\" must be an integer from 1 to {MAX_DURATION}"
            ));
        }
    }
    let [probe] = present[..] else {
        return errors;
    };

    let value = get(probe).expect("the probe is present");
    match probe {
        "url" if !is_non_empty_string(value) => {
            errors.push("\"url\" must be an http or https URL".into());
        }
        "port" => {
            if value.as_str().is_none() && !is_integer_within(value, 0.0, 65535.0) {
                errors.push("\"port\" must be an integer from 0 to 65535, or \"auto\"".into());
            }
            if get("host").is_some_and(|host| !is_non_empty_string(host)) {
                errors.push("\"host\" must be a non-empty string".into());
            }
        }
        "command" if !is_non_empty_string(value) => {
            errors.push("\"command\" must be a non-empty string".into());
        }
        "logMatches" => {
            let valid = match value {
                Value::Array(matches) => {
                    !matches.is_empty() && matches.iter().all(is_non_empty_string)
                }
                value => is_non_empty_string(value),
            };
            if !valid {
                errors.push("\"logMatches\" must be a non-empty string or an array of them".into());
            }
        }
        "signal" => {
            if value != &Value::Bool(true) {
                errors.push("\"signal\" must be true".into());
            }
            if get("interval").is_some() {
                errors.push("\"interval\" is not used by \"signal\"".into());
            }
        }
        _ => {}
    }
    errors
}

fn is_integer_within(value: &Value, min: f64, max: f64) -> bool {
    matches!(value, Value::Number(n) if n.fract() == 0.0 && (min..=max).contains(n))
}

fn is_non_empty_string(value: &Value) -> bool {
    value.as_str().is_some_and(|text| !text.is_empty())
}

enum NormalizeTargetsError {
    WorkspaceValidity(WorkspaceValidityError),
    TargetMerging(TargetMergingError),
}

fn normalize_targets(
    project: &mut ProjectConfiguration,
    source_maps: &ConfigurationSourceMaps,
    executor_continuous: ExecutorContinuous<'_>,
) -> Result<(), NormalizeTargetsError> {
    let mut messages: Vec<String> = Vec::new();

    // Normalizing a target reads only the project's name and root.
    let Some(targets) = project.targets.take() else {
        return Ok(());
    };
    let display_name = project.name.clone().unwrap_or_else(|| project.root.clone());
    let mut normalized_targets = IndexMap::with_capacity(targets.len());
    let mut failure = None;

    for (target_name, target) in &targets {
        let mut target = match normalize_target(
            target,
            project,
            executor_continuous,
            &format!("{}:{target_name}", project.root),
        ) {
            Ok(target) => target,
            Err(e) => {
                failure = Some(e);
                break;
            }
        };

        let place = TargetPlace {
            project_name: &display_name,
            project_root: &project.root,
            target_name,
            source_maps,
        };
        messages.extend(
            validate_target_ultracache(&target, &place)
                .into_iter()
                .chain(validate_target_ready_when(&target, &place))
                .map(|message| format!("- {message}")),
        );

        let holds = |key: &str| target.get(key).as_ref().is_some_and(is_truthy);
        let names = |name: &Option<String>, key: &str| match name {
            Some(name) => !name.is_empty(),
            None => target.rest.get(key).is_some_and(is_truthy),
        };
        let does_nothing =
            !names(&target.executor, "executor") && !names(&target.command, "command");
        let has_dependencies = match (&target.depends_on, target.rest.get("dependsOn")) {
            (Some(dependencies), _) => !dependencies.is_empty(),
            (None, Some(Value::Array(dependencies))) => !dependencies.is_empty(),
            (None, Some(Value::String(dependency))) => !dependency.is_empty(),
            _ => false,
        };
        let caches_continuously = holds("cache") && holds("continuous");
        let keep = !does_nothing || has_dependencies;
        if does_nothing && keep {
            target.set("executor", Value::String("nx:noop".into()));
        }

        if caches_continuously {
            messages.push(format!(
                "- \"{target_name}\" has both \"cache\" and \"continuous\" set to true. Continuous targets cannot be cached. Please remove the \"cache\" property."
            ));
        }

        if keep {
            normalized_targets.insert(target_name.clone(), target);
        }
    }

    if let Some(e) = failure {
        project.targets = Some(targets);
        return Err(NormalizeTargetsError::TargetMerging(e));
    }
    project.targets = Some(normalized_targets);

    if !messages.is_empty() {
        messages.insert(
            0,
            format!(
                "Errors detected in targets of project \"{}\":",
                project.name.as_deref().unwrap_or("undefined")
            ),
        );
        return Err(NormalizeTargetsError::WorkspaceValidity(
            WorkspaceValidityError {
                message: messages.join("\n"),
            },
        ));
    }
    Ok(())
}

/// Names and validates every project, then normalizes its targets, in place.
pub fn validate_and_normalize_project_root_map(
    workspace_root: &str,
    project_root_map: &mut IndexMap<String, ProjectConfiguration>,
    source_maps: &ConfigurationSourceMaps,
    executor_continuous: ExecutorContinuous<'_>,
) -> Result<(), ValidateAndNormalizeError> {
    // Name -> root, used to validate that all projects have unique names.
    let mut projects: IndexMap<String, String> = IndexMap::new();
    let mut conflicts: IndexMap<String, Vec<String>> = IndexMap::new();
    let mut project_roots_with_no_name: Vec<String> = Vec::new();
    let mut validity_errors: Vec<WorkspaceValidityError> = Vec::new();

    for (root, project) in project_root_map.iter_mut() {
        if project.rest.get("// targets").is_some_and(is_truthy) {
            project.rest.shift_remove("// targets");
        }

        if truthy_name(project).is_none() {
            let project_json = path_join(&[workspace_root, &project.root, "project.json"]);
            if Path::new(&project_json).exists() {
                project.name =
                    match read_json_name(Path::new(&project_json)).filter(|name| !name.is_null()) {
                        Some(name) => project_name(name),
                        None => Some(to_project_name(&path_join(&[root, "project.json"]))),
                    };
            }
        }

        match validate_project(project, &projects, workspace_root) {
            Ok(()) => {
                let name = project
                    .name
                    .clone()
                    .expect("a validated project has a name");
                projects.insert(name, project.root.clone());
            }
            Err(ValidateProjectError::NoName(e)) => project_roots_with_no_name.push(e.project_root),
            Err(ValidateProjectError::ExistingName(e)) => {
                let first_root = known_root(&projects, &e.project_name)
                    .flatten()
                    .unwrap_or("undefined")
                    .to_string();
                conflicts
                    .entry(e.project_name)
                    .or_insert_with(|| vec![first_root])
                    .push(e.project_root);
            }
        }
    }

    for project in project_root_map.values_mut() {
        match normalize_targets(project, source_maps, executor_continuous) {
            Ok(()) => {}
            Err(NormalizeTargetsError::WorkspaceValidity(e)) => validity_errors.push(e),
            Err(NormalizeTargetsError::TargetMerging(e)) => return Err(e.into()),
        }
    }

    let mut errors: Vec<ProjectConfigurationError> = Vec::new();

    if !conflicts.is_empty() {
        let worktree_advice = analyze_worktree_conflicts(workspace_root, &conflicts);
        errors.push(
            MultipleProjectsWithSameNameError {
                conflicts,
                projects: projects.clone(),
                worktree_advice,
            }
            .into(),
        );
    }
    if !project_roots_with_no_name.is_empty() {
        errors.push(
            ProjectsWithNoNameError {
                project_roots: project_roots_with_no_name,
                projects,
            }
            .into(),
        );
    }
    errors.extend(validity_errors.into_iter().map(Into::into));
    if !errors.is_empty() {
        return Err(ValidateAndNormalizeError::Aggregate(errors));
    }
    Ok(())
}

/// `readJsonFile(path).name`, or `None` wherever the TS would throw or read
/// `undefined`. Accepts comments and trailing commas like `parseJson`.
fn read_json_name(path: &Path) -> Option<Value> {
    let bytes = std::fs::read(path).ok()?;
    let content = String::from_utf8_lossy(&bytes);
    let content = content.strip_prefix('\u{feff}').unwrap_or(&content);
    let options = ParseOptions {
        allow_comments: true,
        allow_trailing_commas: true,
        allow_loose_object_property_names: false,
        allow_missing_commas: false,
        allow_single_quoted_strings: false,
        allow_hexadecimal_numbers: false,
        allow_unary_plus_numbers: false,
    };
    match jsonc_parser::parse_to_value(content, &options).ok()?? {
        JsonValue::Object(mut object) => object.take("name").map(json_to_value),
        _ => None,
    }
}

pub(crate) fn json_to_value(value: JsonValue<'_>) -> Value {
    match value {
        JsonValue::Null => Value::Null,
        JsonValue::Boolean(b) => Value::Bool(b),
        JsonValue::Number(n) => Value::Number(n.parse().unwrap_or(f64::NAN)),
        JsonValue::String(s) => Value::String(s.into_owned()),
        JsonValue::Array(items) => {
            Value::Array(items.take_inner().into_iter().map(json_to_value).collect())
        }
        JsonValue::Object(object) => {
            let mut result = Object::new();
            for (key, value) in object.take_inner() {
                js_insert(&mut result, key, json_to_value(value));
            }
            Value::Object(result)
        }
    }
}

/// POSIX `path.normalize`.
fn normalize_path(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let absolute = path.starts_with('/');
    let trailing_separator = path.ends_with('/');
    let mut segments: Vec<&str> = Vec::new();
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if segments.last().is_some_and(|last| *last != "..") {
                    segments.pop();
                } else if !absolute {
                    segments.push("..");
                }
            }
            segment => segments.push(segment),
        }
    }
    let mut normalized = segments.join("/");
    if normalized.is_empty() {
        if absolute {
            return "/".into();
        }
        return if trailing_separator { "./" } else { "." }.into();
    }
    if trailing_separator {
        normalized.push('/');
    }
    if absolute {
        normalized.insert(0, '/');
    }
    normalized
}

/// POSIX `path.join`.
fn path_join(parts: &[&str]) -> String {
    let joined = parts
        .iter()
        .filter(|part| !part.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join("/");
    if joined.is_empty() {
        return ".".into();
    }
    normalize_path(&joined)
}

/// POSIX `path.dirname`.
fn dirname(path: &str) -> &str {
    if path.is_empty() {
        return ".";
    }
    let bytes = path.as_bytes();
    let has_root = bytes[0] == b'/';
    let mut end = None;
    let mut matched_slash = true;
    for i in (1..bytes.len()).rev() {
        if bytes[i] == b'/' {
            if !matched_slash {
                end = Some(i);
                break;
            }
        } else {
            matched_slash = false;
        }
    }
    match end {
        None if has_root => "/",
        None => ".",
        Some(1) if has_root => "//",
        Some(end) => &path[..end],
    }
}

/// `toProjectName` in config/to-project-name.ts.
fn to_project_name(file_name: &str) -> String {
    dirname(file_name)
        .split(['/', '\\'])
        .next_back()
        .unwrap_or_default()
        .to_lowercase()
}

/// utils/git-worktrees.ts: reads git's worktree registry from disk.
pub mod git_worktrees {
    use std::path::{Component, Path, PathBuf};

    use indexmap::IndexMap;

    const GITDIR_PREFIX: &str = "gitdir:";

    /// Advice for duplicate project names that come from nested git worktrees.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct WorktreeConflictAdvice {
        /// Paths to add to `.gitignore`.
        pub ignore_targets: Vec<String>,
        /// Whether ignoring them settles every duplicate.
        pub explains_all_conflicts: bool,
    }

    /// `String.prototype.trim`, whose whitespace set differs from Rust's.
    fn js_trim(s: &str) -> &str {
        s.trim_matches(|c: char| {
            matches!(
                c,
                '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
                    ..='\u{200a}'
                        | '\u{2028}'
                        | '\u{2029}'
                        | '\u{202f}'
                        | '\u{205f}'
                        | '\u{3000}'
                        | '\u{feff}'
            )
        })
    }

    /// `path.resolve` of a single path: absolute against the current
    /// directory, with `.` and `..` folded lexically.
    fn resolve(path: &Path) -> PathBuf {
        let absolute = if path.is_absolute() {
            path.to_path_buf()
        } else {
            std::env::current_dir().unwrap_or_default().join(path)
        };
        let mut components: Vec<Component<'_>> = Vec::new();
        for component in absolute.components() {
            match component {
                Component::CurDir => {}
                Component::ParentDir => {
                    if matches!(components.last(), Some(Component::Normal(_))) {
                        components.pop();
                    }
                }
                other => components.push(other),
            }
        }
        components.iter().collect()
    }

    fn read_recorded_path(file: &Path, base: &Path) -> Option<PathBuf> {
        let bytes = std::fs::read(file).ok()?;
        let contents = String::from_utf8_lossy(&bytes);
        let contents = js_trim(&contents);
        let raw = match contents.strip_prefix(GITDIR_PREFIX) {
            Some(rest) => js_trim(rest),
            None => contents,
        };
        (!raw.is_empty()).then(|| resolve(&base.join(raw)))
    }

    fn find_git_root(from: &Path) -> Option<PathBuf> {
        let mut current = resolve(from);
        while !current.join(".git").exists() {
            current = current.parent()?.to_path_buf();
        }
        Some(current)
    }

    fn worktree_registry(workspace_root: &Path) -> Option<PathBuf> {
        let git_root = find_git_root(workspace_root)?;
        let dot_git = git_root.join(".git");
        let git_dir = if std::fs::metadata(&dot_git).ok()?.is_dir() {
            dot_git
        } else {
            read_recorded_path(&dot_git, &git_root)?
        };
        // From inside a linked worktree, `commondir` names the real git dir.
        let common_dir =
            read_recorded_path(&git_dir.join("commondir"), &git_dir).filter(|dir| dir.is_dir());
        Some(common_dir.unwrap_or(git_dir).join("worktrees"))
    }

    fn same_component(a: &Component<'_>, b: &Component<'_>) -> bool {
        if cfg!(windows) {
            a.as_os_str().to_string_lossy().to_lowercase()
                == b.as_os_str().to_string_lossy().to_lowercase()
        } else {
            a == b
        }
    }

    /// `path.relative(from, to)` split on the separator, or `None` when it
    /// would be absolute or climb out of `from`.
    fn relative_inside(from: &Path, to: &Path) -> Option<Vec<String>> {
        let from = resolve(from);
        let to = resolve(to);
        let from: Vec<Component<'_>> = from.components().collect();
        let to: Vec<Component<'_>> = to.components().collect();
        let common = from
            .iter()
            .zip(&to)
            .take_while(|(a, b)| same_component(a, b))
            .count();
        if common == 0 || common < from.len() {
            return None;
        }
        Some(
            to[common..]
                .iter()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect(),
        )
    }

    /// Entries of a directory in the byte order libuv's `scandir` returns.
    fn read_dir_names(path: &Path) -> Option<Vec<String>> {
        let mut names: Vec<String> = std::fs::read_dir(path)
            .ok()?
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        Some(names)
    }

    /// Roots of the git linked worktrees inside `workspace_root`, relative to
    /// it and `/`-separated.
    pub fn nested_worktree_roots(workspace_root: &str) -> Vec<String> {
        let workspace_root = Path::new(workspace_root);
        let Some(registry) = worktree_registry(workspace_root) else {
            return Vec::new();
        };
        let Some(entries) = read_dir_names(&registry) else {
            return Vec::new();
        };

        let mut roots = Vec::new();
        for entry in entries {
            let entry_dir = registry.join(&entry);
            let Some(gitfile) = read_recorded_path(&entry_dir.join("gitdir"), &entry_dir) else {
                continue;
            };
            if !gitfile.exists() {
                continue;
            }
            let worktree = gitfile.parent().unwrap_or(&gitfile);
            match relative_inside(workspace_root, worktree) {
                Some(segments) if !segments.is_empty() => roots.push(segments.join("/")),
                _ => {}
            }
        }
        roots
    }

    /// Whether `path` sits inside `root`, comparing whole path segments.
    pub fn is_inside(path: &str, root: &str) -> bool {
        path == root
            || path
                .strip_prefix(root)
                .is_some_and(|rest| rest.starts_with('/'))
    }

    /// What to tell someone whose duplicate project names come from git
    /// worktrees nested in the workspace, or `None` when none of them do.
    pub fn analyze_worktree_conflicts(
        workspace_root: &str,
        conflicts: &IndexMap<String, Vec<String>>,
    ) -> Option<WorktreeConflictAdvice> {
        let worktrees = nested_worktree_roots(workspace_root);
        if worktrees.is_empty() {
            return None;
        }

        let mut offending: Vec<String> = Vec::new();
        let mut explains_all_conflicts = true;

        for roots in conflicts.values() {
            let from_worktrees: Vec<&String> = worktrees
                .iter()
                .filter(|worktree| roots.iter().any(|root| is_inside(root, worktree)))
                .collect();
            let remaining = roots
                .iter()
                .filter(|root| !worktrees.iter().any(|worktree| is_inside(root, worktree)))
                .count();

            for worktree in &from_worktrees {
                if !offending.contains(worktree) {
                    offending.push((*worktree).clone());
                }
            }

            if from_worktrees.is_empty() || remaining > 1 {
                explains_all_conflicts = false;
            }
        }

        if offending.is_empty() {
            return None;
        }

        Some(WorktreeConflictAdvice {
            ignore_targets: ignore_targets_for(workspace_root, offending, &worktrees),
            explains_all_conflicts,
        })
    }

    /// The worktree roots, or the one directory holding them when that saves
    /// lines and holds nothing else.
    fn ignore_targets_for(
        workspace_root: &str,
        offending: Vec<String>,
        worktrees: &[String],
    ) -> Vec<String> {
        if offending.len() < 2 {
            return offending.iter().map(|root| anchored(root)).collect();
        }
        match common_parent(&offending) {
            Some(parent) if holds_only_worktrees(workspace_root, &parent, worktrees) => {
                vec![anchored(&parent)]
            }
            _ => offending.iter().map(|root| anchored(root)).collect(),
        }
    }

    /// A gitignore pattern rooted at the workspace rather than matched anywhere.
    fn anchored(root: &str) -> String {
        format!("/{root}")
    }

    fn common_parent(roots: &[String]) -> Option<String> {
        let mut parents: Vec<String> = Vec::new();
        for root in roots {
            let segments: Vec<&str> = root.split('/').collect();
            let parent = segments[..segments.len() - 1].join("/");
            if !parents.contains(&parent) {
                parents.push(parent);
            }
        }
        match parents.as_slice() {
            [parent] if !parent.is_empty() => Some(parent.clone()),
            _ => None,
        }
    }

    fn holds_only_worktrees(workspace_root: &str, directory: &str, worktrees: &[String]) -> bool {
        let Some(entries) = read_dir_names(&Path::new(workspace_root).join(directory)) else {
            return false;
        };
        !entries.is_empty()
            && entries
                .iter()
                .all(|entry| worktrees.contains(&format!("{directory}/{entry}")))
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    fn project(json: &str) -> ProjectConfiguration {
        serde_json::from_str(json).unwrap()
    }

    fn target(json: &str) -> TargetConfiguration {
        serde_json::from_str(json).unwrap()
    }

    fn root_map(json: &str) -> IndexMap<String, ProjectConfiguration> {
        serde_json::from_str(json).unwrap()
    }

    fn json(value: &impl serde::Serialize) -> serde_json::Value {
        serde_json::to_value(value).unwrap()
    }

    fn not_found(_: &str) -> Option<bool> {
        None
    }

    fn write(dir: &Path, path: &str, contents: &str) {
        let path = dir.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, contents).unwrap();
    }

    fn validate(
        dir: &Path,
        map: &mut IndexMap<String, ProjectConfiguration>,
    ) -> Vec<ProjectConfigurationError> {
        match validate_and_normalize_project_root_map(
            dir.to_str().unwrap(),
            map,
            &ConfigurationSourceMaps::new(),
            &not_found,
        ) {
            Ok(()) => Vec::new(),
            Err(ValidateAndNormalizeError::Aggregate(errors)) => errors,
            Err(e) => panic!("unexpected error: {e}"),
        }
    }

    fn name_of<'a>(map: &'a IndexMap<String, ProjectConfiguration>, root: &str) -> Option<&'a str> {
        map[root].name.as_deref()
    }

    #[test]
    fn keeps_targets_with_removed_executors_loadable_for_migrations() {
        let project = project(r#"{"name":"app","root":"apps/app"}"#);
        let target =
            target(r#"{"executor":"@nx/next:build","options":{"outputPath":"dist/apps/app"}}"#);
        let normalized = normalize_target(&target, &project, &not_found, "").unwrap();
        assert_eq!(normalized.executor, target.executor);
        assert_eq!(normalized.options, target.options);
    }

    #[test]
    fn supports_project_root_workspace_root_and_project_name_tokens() {
        let project = project(r#"{"name":"project","root":"libs/project"}"#);
        let target = target(r#"{"command":"echo {projectRoot}"}"#);
        let normalized = normalize_target(&target, &project, &not_found, "").unwrap();
        assert_eq!(
            json(&normalized),
            serde_json::json!({
                "configurations": {},
                "executor": "nx:run-commands",
                "options": { "command": "echo libs/project" },
                "parallelism": true
            })
        );
    }

    #[test]
    fn does_not_mutate_the_target() {
        let config = project(
            r#"{
              "name": "project",
              "root": "libs/project",
              "targets": {
                "foo": {
                  "executor": "nx:noop",
                  "options": { "config": "{projectRoot}/config.json" },
                  "configurations": { "prod": { "config": "{projectRoot}/config.json" } }
                },
                "bar": {
                  "command": "echo {projectRoot}",
                  "options": { "config": "{projectRoot}/config.json" },
                  "configurations": { "prod": { "config": "{projectRoot}/config.json" } }
                }
              }
            }"#,
        );
        let original = config.clone();
        let targets = config.targets.as_ref().unwrap();
        let foo = normalize_target(&targets["foo"], &config, &not_found, "").unwrap();
        normalize_target(&targets["bar"], &config, &not_found, "").unwrap();
        assert_eq!(config, original);
        assert_eq!(
            foo.configurations.unwrap()["prod"].get("config"),
            Some(&Value::String("libs/project/config.json".into()))
        );
    }

    #[test]
    fn names_unnamed_projects_from_project_json_rather_than_the_folder_name() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "libs/a/ui/project.json", r#"{"name":"a-ui"}"#);
        write(dir.path(), "libs/b/ui/project.json", r#"{"name":"b-ui"}"#);
        let mut map =
            root_map(r#"{"libs/a/ui":{"root":"libs/a/ui"},"libs/b/ui":{"root":"libs/b/ui"}}"#);

        assert!(validate(dir.path(), &mut map).is_empty());
        assert_eq!(name_of(&map, "libs/a/ui"), Some("a-ui"));
        assert_eq!(name_of(&map, "libs/b/ui"), Some("b-ui"));
    }

    #[test]
    fn reads_project_json_with_comments_trailing_commas_and_a_bom() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "libs/a/ui/project.json",
            "\u{feff}{\n  // comment\n  \"name\": \"a-ui\",\n}",
        );
        let mut map = root_map(r#"{"libs/a/ui":{"root":"libs/a/ui"}}"#);

        assert!(validate(dir.path(), &mut map).is_empty());
        assert_eq!(name_of(&map, "libs/a/ui"), Some("a-ui"));
    }

    #[test]
    fn falls_back_to_the_folder_name_when_project_json_has_no_name() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "libs/a/ui/project.json", "{}");
        let mut map = root_map(r#"{"libs/a/ui":{"root":"libs/a/ui"}}"#);

        assert!(validate(dir.path(), &mut map).is_empty());
        assert_eq!(name_of(&map, "libs/a/ui"), Some("ui"));
    }

    #[test]
    fn falls_back_to_the_folder_name_when_project_json_cannot_be_parsed() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "libs/a/ui/project.json", "not json");
        let mut map = root_map(r#"{"libs/a/ui":{"root":"libs/a/ui"}}"#);

        assert!(validate(dir.path(), &mut map).is_empty());
        assert_eq!(name_of(&map, "libs/a/ui"), Some("ui"));
    }

    #[test]
    fn names_a_project_from_package_json_or_reports_it_unnamed() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "libs/a/package.json", r#"{"name":"@scope/a"}"#);
        write(dir.path(), "libs/b/package.json", r#"{"name":""}"#);
        let mut map = root_map(
            r#"{"libs/a":{"root":"libs/a"},"libs/b":{"root":"libs/b"},"libs/c":{"root":"libs/c"}}"#,
        );

        let errors = validate(dir.path(), &mut map);
        assert_eq!(name_of(&map, "libs/a"), Some("@scope/a"));
        let [ProjectConfigurationError::ProjectsWithNoName(error)] = errors.as_slice() else {
            panic!("expected one ProjectsWithNoNameError: {errors:?}");
        };
        assert_eq!(
            error.to_string(),
            "The projects in the following directories have no name provided:\n  - libs/b\n  - libs/c"
        );
        assert_eq!(error.projects["@scope/a"], "libs/a");
    }

    #[test]
    fn still_reports_projects_whose_project_json_files_declare_the_same_name() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "libs/a/ui/project.json", r#"{"name":"ui"}"#);
        write(dir.path(), "libs/b/ui/project.json", r#"{"name":"ui"}"#);
        let mut map =
            root_map(r#"{"libs/a/ui":{"root":"libs/a/ui"},"libs/b/ui":{"root":"libs/b/ui"}}"#);

        let errors = validate(dir.path(), &mut map);
        let [ProjectConfigurationError::MultipleProjectsWithSameName(error)] = errors.as_slice()
        else {
            panic!("expected one MultipleProjectsWithSameNameError: {errors:?}");
        };
        assert_eq!(error.conflicts["ui"], ["libs/a/ui", "libs/b/ui"]);
        assert_eq!(
            error.to_string(),
            format!(
                "The following projects are defined in multiple locations:\n- ui: \n  - libs/a/ui\n  - libs/b/ui\n\nTo fix this, set a unique name{}",
                &RENAME_ADVICE["Set a unique name".len()..]
            )
        );
    }

    #[test]
    fn treats_names_inherited_from_object_prototype_as_taken() {
        let dir = tempfile::tempdir().unwrap();
        let mut map = root_map(r#"{"libs/a":{"name":"toString","root":"libs/a"}}"#);

        let errors = validate(dir.path(), &mut map);
        let [ProjectConfigurationError::MultipleProjectsWithSameName(error)] = errors.as_slice()
        else {
            panic!("expected one MultipleProjectsWithSameNameError: {errors:?}");
        };
        assert_eq!(error.conflicts["toString"], ["undefined", "libs/a"]);
    }

    fn nest_worktree(dir: &Path) {
        let metadata_dir = dir.join(".git/worktrees/wt");
        let checkout = dir.join(".claude/worktrees/wt");
        fs::create_dir_all(&metadata_dir).unwrap();
        fs::create_dir_all(&checkout).unwrap();
        fs::write(
            metadata_dir.join("gitdir"),
            format!("{}\n", checkout.join(".git").display()),
        )
        .unwrap();
        fs::write(
            checkout.join(".git"),
            format!("gitdir: {}\n", metadata_dir.display()),
        )
        .unwrap();
    }

    fn first_message(errors: &[ProjectConfigurationError]) -> String {
        errors.first().expect("an error").to_string()
    }

    #[test]
    fn points_a_duplicate_from_a_worktree_at_the_directory_to_ignore() {
        let dir = tempfile::tempdir().unwrap();
        nest_worktree(dir.path());
        let mut map = root_map(
            r#"{
              "libs/ui": { "name": "ui", "root": "libs/ui" },
              ".claude/worktrees/wt/libs/ui": { "name": "ui", "root": ".claude/worktrees/wt/libs/ui" }
            }"#,
        );

        let message = first_message(&validate(dir.path(), &mut map));
        assert!(message.contains(
            "add the following to the .gitignore in the workspace root:\n  /.claude/worktrees/wt"
        ));
        assert!(message.contains("git worktrees nested in this workspace"));
        assert!(!message.contains("Set a unique name"));
    }

    #[test]
    fn still_asks_for_a_rename_for_duplicates_a_worktree_does_not_explain() {
        let dir = tempfile::tempdir().unwrap();
        nest_worktree(dir.path());
        let mut map = root_map(
            r#"{
              "libs/ui": { "name": "ui", "root": "libs/ui" },
              ".claude/worktrees/wt/libs/ui": { "name": "ui", "root": ".claude/worktrees/wt/libs/ui" },
              "apps/a": { "name": "dup", "root": "apps/a" },
              "apps/b": { "name": "dup", "root": "apps/b" }
            }"#,
        );

        let message = first_message(&validate(dir.path(), &mut map));
        assert!(message.contains("git worktrees nested in this workspace"));
        assert!(message.contains("The rest are not from worktrees."));
        assert!(message.contains("Set a unique name"));
    }

    #[test]
    fn collapses_worktrees_into_the_directory_that_holds_only_them() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["wt1", "wt2"] {
            let metadata_dir = dir.path().join(".git/worktrees").join(name);
            let checkout = dir.path().join("trees").join(name);
            fs::create_dir_all(&metadata_dir).unwrap();
            fs::create_dir_all(&checkout).unwrap();
            fs::write(
                metadata_dir.join("gitdir"),
                checkout.join(".git").display().to_string(),
            )
            .unwrap();
            fs::write(checkout.join(".git"), "gitdir: x").unwrap();
        }
        let conflicts: IndexMap<String, Vec<String>> = [(
            "ui".to_string(),
            vec![
                "libs/ui".to_string(),
                "trees/wt1/libs/ui".to_string(),
                "trees/wt2/libs/ui".to_string(),
            ],
        )]
        .into_iter()
        .collect();

        let advice = analyze_worktree_conflicts(dir.path().to_str().unwrap(), &conflicts).unwrap();
        assert_eq!(advice.ignore_targets, ["/trees"]);
        assert!(advice.explains_all_conflicts);
    }

    fn ultracache_target(ultracache: Option<&str>) -> String {
        match ultracache {
            Some(ultracache) => {
                format!(r#"{{"executor":"nx:run-commands","ultracache":{ultracache}}}"#)
            }
            None => r#"{"executor":"nx:run-commands"}"#.to_string(),
        }
    }

    fn ultracache_errors(ultracache: Option<&str>) -> Vec<String> {
        let dir = tempfile::tempdir().unwrap();
        let mut map = root_map(&format!(
            r#"{{"libs/a/ui":{{"root":"libs/a/ui","name":"a-ui","targets":{{"build":{}}}}}}}"#,
            ultracache_target(ultracache)
        ));

        validate(dir.path(), &mut map)
            .into_iter()
            .map(|error| match error {
                ProjectConfigurationError::WorkspaceValidity(e) => e.to_string(),
                other => panic!("expected a WorkspaceValidityError: {other:?}"),
            })
            .collect()
    }

    fn assert_one_error_containing(ultracache: &str, needles: &[&str]) {
        let errors = ultracache_errors(Some(ultracache));
        assert_eq!(errors.len(), 1, "{ultracache}: {errors:?}");
        for needle in needles {
            assert!(
                errors[0].contains(needle),
                "{ultracache}: {:?} lacks {needle}",
                errors[0]
            );
        }
    }

    #[test]
    fn names_the_target_and_source_of_an_ultracache_that_is_not_an_object() {
        for (ultracache, kind) in [("false", "a boolean"), ("[]", "an array"), ("null", "null")] {
            assert_one_error_containing(
                ultracache,
                &[&format!(
                    "The \"ultracache\" configuration for target \"build\" in project \"a-ui\" must be an object, but it is {kind}."
                )],
            );
        }

        let mut source_maps = ConfigurationSourceMaps::new();
        source_maps.entry("libs/a".into()).or_default().insert(
            "targets.build".into(),
            (
                Some("libs/a/project.json".into()),
                "nx/core/project-json".into(),
            ),
        );
        let messages = validate_target_ultracache(
            &target(&ultracache_target(Some("[]"))),
            &TargetPlace {
                project_name: "a",
                project_root: "libs/a",
                target_name: "build",
                source_maps: &source_maps,
            },
        );
        assert_eq!(
            messages,
            [
                "The \"ultracache\" configuration for target \"build\" in project \"a\" (defined in libs/a/project.json) must be an object, but it is an array."
            ]
        );
    }

    #[test]
    fn reports_a_glob_list_that_is_not_all_strings() {
        assert_one_error_containing(
            r#"{"ignoreReads":"tmp/**"}"#,
            &[
                "\"ultracache.ignoreReads\"",
                "must be an array of glob patterns, but it is a string",
            ],
        );
        assert_one_error_containing(
            r#"{"ignoreWrites":["ok/**",7]}"#,
            &[
                "\"ultracache.ignoreWrites[1]\"",
                "must be a glob pattern string, but it is a number",
            ],
        );
    }

    #[test]
    fn reports_a_mode_that_is_not_one_of_the_four() {
        for (mode, found) in [
            (r#""enabled""#, "\"enabled\""),
            ("false", "a boolean"),
            ("null", "null"),
        ] {
            assert_one_error_containing(
                &format!(r#"{{"mode":{mode}}}"#),
                &[&format!(
                    "\"ultracache.mode\" for target \"build\" in project \"a-ui\" must be one of \"on\", \"warn\", \"error\", \"off\", but it is {found}."
                )],
            );
        }
    }

    fn ready_when_errors(target: &str) -> Vec<String> {
        validate_target_ready_when(
            &self::target(target),
            &TargetPlace {
                project_name: "a-ui",
                project_root: "libs/a/ui",
                target_name: "serve",
                source_maps: &ConfigurationSourceMaps::new(),
            },
        )
    }

    #[test]
    fn reports_every_invalid_ready_when() {
        for (check, reasons) in [
            (
                r#"{"url":"http://localhost:4200","port":4200}"#,
                vec![
                    "expected exactly one of \"url\", \"port\", \"command\", \"logMatches\", \"signal\"",
                ],
            ),
            (
                r#"{"port":70000,"host":""}"#,
                vec![
                    "\"port\" must be an integer from 0 to 65535, or \"auto\"",
                    "\"host\" must be a non-empty string",
                ],
            ),
            (
                r#"{"port":1,"timeout":"5","interval":0}"#,
                vec![
                    "\"timeout\" must be an integer from 1 to 2147483647",
                    "\"interval\" must be an integer from 1 to 2147483647",
                ],
            ),
            (
                r#"{"signal":false,"interval":5}"#,
                vec![
                    "\"signal\" must be true",
                    "\"interval\" is not used by \"signal\"",
                ],
            ),
            (
                r#"{"command":["x"]}"#,
                vec!["\"command\" must be a non-empty string"],
            ),
            (
                r#"{"url":""}"#,
                vec!["\"url\" must be an http or https URL"],
            ),
            (
                r#"{"logMatches":[]}"#,
                vec!["\"logMatches\" must be a non-empty string or an array of them"],
            ),
            (r#""port""#, vec!["expected an object"]),
        ] {
            let expected: Vec<String> = reasons
                .iter()
                .map(|reason| {
                    format!(
                        "Target \"serve\" in project \"a-ui\" has an invalid \"readyWhen\": {reason}."
                    )
                })
                .collect();
            let target = format!(r#"{{"command":"x","continuous":true,"readyWhen":{check}}}"#);
            assert_eq!(ready_when_errors(&target), expected, "{check}");
        }
    }

    #[test]
    fn accepts_a_ready_when_nothing_would_misread() {
        for target in [
            r#"{"continuous":true}"#,
            r#"{"continuous":true,"readyWhen":null}"#,
            r#"{"continuous":true,"readyWhen":{"port":0}}"#,
            r#"{"continuous":true,"readyWhen":{"port":"{options.port}","url":null}}"#,
            r#"{"continuous":true,"readyWhen":{"logMatches":["a","b"],"timeout":5}}"#,
            r#"{"continuous":true,"readyWhen":{"timeout":1200000}}"#,
            // Not continuous, so no task reads it.
            r#"{"readyWhen":{"url":"u","port":70000}}"#,
        ] {
            assert!(ready_when_errors(target).is_empty(), "{target}");
        }
    }

    #[test]
    fn accepts_each_mode() {
        for mode in ["on", "warn", "error", "off"] {
            assert!(ultracache_errors(Some(&format!(r#"{{"mode":"{mode}"}}"#))).is_empty());
        }
    }

    #[test]
    fn accepts_boolean_or_absent_flags_and_rejects_the_rest() {
        let cases: [(&str, &[&str]); 3] = [
            (
                "collectStats",
                &[r#""true""#, r#""false""#, "0", "1", "null", "[]", "{}"],
            ),
            ("includeUnstableFiles", &[r#""true""#, "0", "null", "[]"]),
            ("excludeFolderStateHash", &[r#""true""#, "0", "null"]),
        ];
        for (key, rejected) in cases {
            for accepted in ["true", "false"] {
                assert!(ultracache_errors(Some(&format!(r#"{{"{key}":{accepted}}}"#))).is_empty());
            }
            assert!(ultracache_errors(Some("{}")).is_empty());
            for bad in rejected {
                let ultracache = format!(r#"{{"{key}":{bad}}}"#);
                assert_one_error_containing(&ultracache, &[key, "must be a boolean"]);
            }
        }
    }

    #[test]
    fn rejects_a_key_that_is_not_an_ultracache_option() {
        assert_one_error_containing(
            r#"{"ignoredReads":["tmp/**"]}"#,
            &[
                "\"ultracache.ignoredReads\" for target \"build\" in project \"a-ui\" is not an ultracache option",
            ],
        );
    }

    #[test]
    fn accepts_the_spread_token_as_a_key() {
        assert!(ultracache_errors(Some(r#"{"...":true,"mode":"warn"}"#)).is_empty());
    }

    #[test]
    fn reports_every_malformed_key_in_one_error() {
        assert_one_error_containing(
            r#"{"mode":"enabled","ignoredReads":["tmp/**"],"ignoreReads":"tmp/**","ignoreWrites":["ok/**",7],"excludeFolderStateHash":"yes"}"#,
            &[
                "ultracache.mode",
                "ultracache.ignoredReads",
                "ultracache.ignoreReads",
                "ultracache.ignoreWrites[1]",
                "ultracache.excludeFolderStateHash",
            ],
        );
        assert_one_error_containing(
            r#"{"ignoredReads":["tmp/**"],"bogus":1}"#,
            &[
                "\"ultracache.ignoredReads\" for target \"build\" in project \"a-ui\" is not an ultracache option",
                "\"ultracache.bogus\"",
            ],
        );
    }

    #[test]
    fn accepts_a_well_formed_ultracache_or_none() {
        assert!(
            ultracache_errors(Some(
                r#"{"mode":"warn","ignoreReads":["tmp/**"],"ignoreWrites":["scratch/**"]}"#
            ))
            .is_empty()
        );
        assert!(ultracache_errors(None).is_empty());
    }

    fn normalize(
        target: &str,
        target_name: &str,
        continuous: ExecutorContinuous<'_>,
    ) -> TargetConfiguration {
        let dir = tempfile::tempdir().unwrap();
        let mut map = root_map(&format!(
            r#"{{"libs/project":{{"name":"project","root":"libs/project","targets":{{"{target_name}":{target}}}}}}}"#
        ));
        validate_and_normalize_project_root_map(
            dir.path().to_str().unwrap(),
            &mut map,
            &ConfigurationSourceMaps::new(),
            continuous,
        )
        .unwrap();
        map["libs/project"].targets.as_ref().unwrap()[target_name].clone()
    }

    #[test]
    fn does_not_invent_cache() {
        let target = normalize(
            r#"{"executor":"@nx/angular:webpack-browser","inputs":["production"]}"#,
            "build",
            &not_found,
        );
        assert_eq!(target.cache, None);

        let target = normalize(
            r#"{"executor":"@nx/angular:webpack-browser"}"#,
            "build",
            &not_found,
        );
        assert_eq!(target.cache, None);
    }

    #[test]
    fn keeps_the_cache_that_resolution_decided() {
        let target = normalize(
            r#"{"executor":"@nx/angular:webpack-browser","cache":true}"#,
            "build",
            &not_found,
        );
        assert_eq!(target.cache, Some(true));
    }

    #[test]
    fn takes_continuous_from_the_executor_schema() {
        let target = normalize(
            r#"{"executor":"@nx/js:verdaccio"}"#,
            "local-registry",
            &|executor| (executor == "@nx/js:verdaccio").then_some(true),
        );
        assert_eq!(target.continuous, Some(true));
    }

    #[test]
    fn lets_a_target_opt_out_of_the_schema_flag() {
        let target = normalize(
            r#"{"executor":"@nx/js:verdaccio","continuous":false}"#,
            "local-registry",
            &|_| panic!("a target with `continuous` skips the schema lookup"),
        );
        assert_eq!(target.continuous, Some(false));
    }

    #[test]
    fn makes_a_noop_of_a_target_with_only_dependencies_and_drops_an_empty_one() {
        let dir = tempfile::tempdir().unwrap();
        let mut map = root_map(
            r#"{"libs/a":{"name":"a","root":"libs/a","targets":{"empty":{},"deps":{"dependsOn":["^build"]},"run":{"command":"echo"}}}}"#,
        );
        assert!(validate(dir.path(), &mut map).is_empty());
        let targets = map["libs/a"].targets.as_ref().unwrap();
        assert_eq!(targets.keys().collect::<Vec<_>>(), ["deps", "run"]);
        assert_eq!(targets["deps"].executor.as_deref(), Some("nx:noop"));
    }

    #[test]
    fn rejects_a_cached_continuous_target() {
        let dir = tempfile::tempdir().unwrap();
        let mut map = root_map(
            r#"{"libs/a":{"name":"a","root":"libs/a","targets":{"serve":{"command":"x","cache":true,"continuous":true}}}}"#,
        );
        let errors = validate(dir.path(), &mut map);
        assert_eq!(
            first_message(&errors),
            "[Configuration Error]:\nErrors detected in targets of project \"a\":\n- \"serve\" has both \"cache\" and \"continuous\" set to true. Continuous targets cannot be cached. Please remove the \"cache\" property."
        );
    }

    #[test]
    fn joins_paths_like_node() {
        assert_eq!(
            path_join(&["/ws", "libs/a/", "project.json"]),
            "/ws/libs/a/project.json"
        );
        assert_eq!(path_join(&["", "project.json"]), "project.json");
        assert_eq!(path_join(&["libs/../a", "./b"]), "a/b");
        assert_eq!(
            to_project_name(&path_join(&["libs/My-Lib", "project.json"])),
            "my-lib"
        );
        assert_eq!(to_project_name(&path_join(&["", "project.json"])), ".");
    }
}
