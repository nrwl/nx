//! `nx/core/package-json` (plugins/package-json/create-nodes.ts).

use indexmap::IndexMap;
use std::collections::HashSet;
use std::path::Path;

use super::{CoreContext, CoreOutcome, dirname, read_json, to_value, typed};
use crate::native::config::project::{ProjectMetadata, TargetConfiguration};
use crate::native::project_graph::configuration::target_defaults::{
    TargetDefaultsLookup, read_target_defaults_for_target,
};
use crate::native::project_graph::configuration::target_merging::{
    merge_metadata, merge_target_configurations,
};
use crate::native::project_graph::configuration::utils::is_truthy;
use crate::native::project_graph::configuration::value::{Object, Value, js_insert};

pub const NAME: &str = "nx/core/package-json";

/// What the plugin reads from the environment, computed once per build by
/// JS: the package manager workspaces' patterns, its run command, and
/// whether `@nx/js` resolves from Nx's own require paths.
#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageJsonEnvironment {
    /// `buildPackageJsonPatterns(...).positive`.
    pub positive_patterns: Vec<String>,
    /// `buildPackageJsonPatterns(...).negative`, each with its `!`.
    pub negative_patterns: Vec<String>,
    /// `NX_INFER_ALL_PACKAGE_JSONS === 'true'`.
    pub infer_all_package_jsons: bool,
    /// `getPackageManagerCommand().run(script)` around the script name.
    pub run_command_prefix: String,
    pub run_command_suffix: String,
    pub nx_js_resolvable: bool,
}

pub fn create_nodes(context: &CoreContext, config_files: &[String]) -> CoreOutcome {
    let environment = &context.package_json;
    let mut package_jsons = Vec::new();
    let mut project_json_roots = HashSet::new();
    for file in config_files {
        if file.rsplit('/').next() == Some("package.json") {
            package_jsons.push(file);
        } else {
            project_json_roots.insert(dirname(file));
        }
    }
    let match_workspaces =
        !environment.infer_all_package_jsons || config_files.iter().any(|f| f == "package.json");
    let mut outcome = CoreOutcome::default();
    for file in package_jsons {
        let in_workspaces = !match_workspaces || in_package_json_workspaces(environment, file);
        if !in_workspaces && !project_json_roots.contains(dirname(file)) {
            continue;
        }
        match create_node(context, file, in_workspaces) {
            Ok(result) => outcome.results.push((file.clone(), result)),
            Err(message) => outcome.errors.push((file.clone(), message)),
        }
    }
    outcome
}

/// `buildPackageJsonWorkspacesMatcher`.
fn in_package_json_workspaces(environment: &PackageJsonEnvironment, path: &str) -> bool {
    let positive = environment
        .positive_patterns
        .iter()
        .any(|pattern| pattern == path || glob_match(pattern, path));
    let negated = |pattern: &str| pattern.strip_prefix('!').unwrap_or(pattern).to_string();
    positive
        && !environment
            .negative_patterns
            .iter()
            .any(|pattern| negated(pattern) == path || glob_match(&negated(pattern), path))
}

/// `minimatch`, through the glob engine the rest of the graph build uses.
/// Unlike minimatch, a wildcard matches a leading `.`.
fn glob_match(pattern: &str, path: &str) -> bool {
    crate::native::glob::build_glob_set(&[pattern]).is_ok_and(|glob| glob.is_match(path))
}

/// `createNodeFromPackageJson` without a cache.
fn create_node(
    context: &CoreContext,
    file: &str,
    in_workspaces: bool,
) -> Result<crate::native::plugins::public_api::CreateNodesResult, String> {
    let Value::Object(mut json) = read_json(&context.workspace_root.join(file), file)? else {
        return Err(format!("{file} is not an object"));
    };
    let normalized = file.replace('\\', "/");
    let root = dirname(&normalized).to_string();
    remove_scripts_replaced_by_project_json(&context.workspace_root, &root, &mut json);

    let nx = match json.get("nx") {
        Some(Value::Object(nx)) => Some(nx.clone()),
        _ => None,
    };
    let name_is_truthy = json.get("name").is_some_and(is_truthy);
    let nx_name_is_truthy = nx
        .as_ref()
        .and_then(|nx| nx.get("name"))
        .is_some_and(is_truthy);
    if !name_is_truthy && root == "." && !nx_name_is_truthy {
        return Err(
            "Nx requires the root package.json to specify a name if it is being used as an Nx project."
                .into(),
        );
    }
    let name = match json.get("name") {
        None | Some(Value::Null) => Value::String(to_project_name(&normalized)),
        Some(name) => name.clone(),
    };

    let mut project = Object::new();
    js_insert(&mut project, "root".into(), Value::String(root.clone()));
    js_insert(&mut project, "name".into(), name);
    for (key, value) in nx.iter().flatten() {
        js_insert(&mut project, key.clone(), value.clone());
    }
    let targets = read_targets(context, &json, nx.as_ref(), &root)?;
    js_insert(&mut project, "targets".into(), targets);
    js_insert(&mut project, "tags".into(), tags(&json, nx.as_ref()));
    js_insert(
        &mut project,
        "metadata".into(),
        metadata(&json, nx.as_ref(), in_workspaces)?,
    );
    if let Some(project_type) = project_type(context, &root) {
        js_insert(
            &mut project,
            "projectType".into(),
            Value::String(project_type.into()),
        );
    }

    let key = match project.get("root") {
        Some(Value::String(root)) => root.clone(),
        _ => root,
    };
    let mut projects = Object::new();
    js_insert(&mut projects, key, Value::Object(project));
    let mut result = Object::new();
    js_insert(&mut result, "projects".into(), Value::Object(projects));
    typed(&Value::Object(result))
}

/// Drops the scripts a sibling project.json runs some other way.
fn remove_scripts_replaced_by_project_json(workspace_root: &Path, root: &str, json: &mut Object) {
    let path = workspace_root.join(root).join("project.json");
    let Ok(Value::Object(sibling)) = read_json(&path, "project.json") else {
        return;
    };
    let Some(Value::Object(targets)) = sibling.get("targets") else {
        return;
    };
    let Some(Value::Object(scripts)) = json.get_mut("scripts") else {
        return;
    };
    for (target, config) in targets {
        let field = |key: &str| match config {
            Value::Object(config) => config.get(key),
            _ => None,
        };
        let executor = field("executor");
        let runs_script = match field("options") {
            Some(Value::Object(options)) => {
                options.get("script") == Some(&Value::String(target.clone()))
            }
            _ => false,
        };
        let different_executor = executor.is_some_and(is_truthy)
            && (executor != Some(&Value::String("nx:run-script".into())) || !runs_script);
        if field("command").is_some_and(is_truthy) || different_executor {
            scripts.shift_remove(target);
        }
    }
}

/// `nx.includedScripts || Object.keys(scripts ?? {})`.
fn included_scripts(json: &Object, nx: Option<&Object>) -> Vec<String> {
    if let Some(included) = nx
        .and_then(|nx| nx.get("includedScripts"))
        .filter(|v| is_truthy(v))
    {
        return match included {
            Value::Array(items) => items
                .iter()
                .map(|item| match item {
                    Value::String(s) => s.clone(),
                    other => serde_json::to_string(other).unwrap_or_default(),
                })
                .collect(),
            _ => Vec::new(),
        };
    }
    match json.get("scripts") {
        Some(Value::Object(scripts)) => scripts.keys().cloned().collect(),
        _ => Vec::new(),
    }
}

/// `readTargetsFromPackageJson`.
fn read_targets(
    context: &CoreContext,
    json: &Object,
    nx: Option<&Object>,
    root: &str,
) -> Result<Value, String> {
    let environment = &context.package_json;
    let scripts = match json.get("scripts") {
        Some(Value::Object(scripts)) => Some(scripts),
        _ => None,
    };
    let mut targets: IndexMap<String, TargetConfiguration> = IndexMap::new();
    for script in included_scripts(json, nx) {
        let mut options = Object::new();
        js_insert(&mut options, "script".into(), Value::String(script.clone()));
        let mut metadata = Object::new();
        if let Some(content) = scripts.and_then(|scripts| scripts.get(&script)) {
            js_insert(&mut metadata, "scriptContent".into(), content.clone());
        }
        js_insert(
            &mut metadata,
            "runCommand".into(),
            Value::String(format!(
                "{}{script}{}",
                environment.run_command_prefix, environment.run_command_suffix
            )),
        );
        let mut target = Object::new();
        js_insert(
            &mut target,
            "executor".into(),
            Value::String("nx:run-script".into()),
        );
        js_insert(&mut target, "options".into(), Value::Object(options));
        js_insert(&mut target, "metadata".into(), Value::Object(metadata));
        targets.insert(script, typed(&Value::Object(target))?);
    }

    if let Some(Value::Object(nx_targets)) = nx.and_then(|nx| nx.get("targets")) {
        for (name, nx_target) in nx_targets {
            let field = |key: &str| match nx_target {
                Value::Object(target) => target.get(key).is_some_and(is_truthy),
                _ => false,
            };
            let nx_target: TargetConfiguration = typed(nx_target)?;
            if targets.contains_key(name) && (field("executor") || field("command")) {
                targets.insert(name.clone(), nx_target);
            } else {
                let merged = merge_target_configurations(
                    &nx_target,
                    targets.get_mut(name),
                    None,
                    None,
                    None,
                    true,
                )
                .map_err(|e| e.to_string())?;
                targets.insert(name.clone(), merged);
            }
        }
    }

    let is_private = json.get("private").is_some_and(is_truthy);
    if !is_private && !targets.contains_key("nx-release-publish") && has_nx_js_plugin(context, root)
    {
        targets.insert(
            "nx-release-publish".into(),
            release_publish_target(context)?,
        );
    }

    let mut result = Object::new();
    for (name, target) in targets {
        js_insert(&mut result, name, to_value(&target)?);
    }
    Ok(Value::Object(result))
}

/// The implicit `nx-release-publish` target, over its target defaults.
fn release_publish_target(context: &CoreContext) -> Result<TargetConfiguration, String> {
    let defaults = read_target_defaults_for_target(
        "nx-release-publish",
        context.nx_json.target_defaults.as_ref(),
        Some("@nx/js:release-publish"),
        &TargetDefaultsLookup::default(),
    )
    .map_err(|e| e.to_string())?;
    let defaults = match defaults {
        Some(defaults) => to_value(&defaults)?,
        None => Value::Object(Object::new()),
    };
    let Value::Object(defaults) = defaults else {
        return Err("Target defaults are not an object".into());
    };
    let mut target = Object::new();
    js_insert(
        &mut target,
        "executor".into(),
        Value::String("@nx/js:release-publish".into()),
    );
    for (key, value) in &defaults {
        js_insert(&mut target, key.clone(), value.clone());
    }
    let mut depends_on = vec![Value::String("^nx-release-publish".into())];
    if let Some(Value::Array(existing)) = defaults.get("dependsOn") {
        depends_on.extend(existing.iter().cloned());
    }
    js_insert(&mut target, "dependsOn".into(), Value::Array(depends_on));
    let options = match defaults.get("options") {
        Some(Value::Object(options)) => options.clone(),
        _ => Object::new(),
    };
    js_insert(&mut target, "options".into(), Value::Object(options));
    typed(&Value::Object(target))
}

/// `hasNxJsPlugin`: `@nx/js` resolves from the project root or from Nx's
/// own require paths.
fn has_nx_js_plugin(context: &CoreContext, root: &str) -> bool {
    context.package_json.nx_js_resolvable
        || context
            .workspace_root
            .join(root)
            .ancestors()
            .any(|dir| dir.join("node_modules/@nx/js/package.json").is_file())
}

/// `getTagsFromPackageJson`.
fn tags(json: &Object, nx: Option<&Object>) -> Value {
    let mut tags = vec![Value::String(
        if json.get("private").is_some_and(is_truthy) {
            "npm:private"
        } else {
            "npm:public"
        }
        .into(),
    )];
    if let Some(Value::Array(keywords)) = json.get("keywords") {
        tags.extend(
            keywords
                .iter()
                .map(|keyword| Value::String(format!("npm:{}", js_string(keyword)))),
        );
    }
    if let Some(Value::Array(nx_tags)) = nx.and_then(|nx| nx.get("tags")) {
        tags.extend(nx_tags.iter().cloned());
    }
    Value::Array(tags)
}

/// `getMetadataFromPackageJson`.
fn metadata(json: &Object, nx: Option<&Object>, in_workspaces: bool) -> Result<Value, String> {
    let included = included_scripts(json, nx);
    let mut target_groups = Object::new();
    if !included.is_empty() {
        js_insert(
            &mut target_groups,
            "NPM Scripts".into(),
            Value::Array(included.into_iter().map(Value::String).collect()),
        );
    }
    let mut js = Object::new();
    for (from, to) in [
        ("name", "packageName"),
        ("version", "packageVersion"),
        ("exports", "packageExports"),
        ("main", "packageMain"),
    ] {
        if let Some(value) = json.get(from) {
            js_insert(&mut js, to.into(), value.clone());
        }
    }
    js_insert(
        &mut js,
        "isInPackageManagerWorkspaces".into(),
        Value::Bool(in_workspaces),
    );
    let mut computed = Object::new();
    js_insert(
        &mut computed,
        "targetGroups".into(),
        Value::Object(target_groups),
    );
    if let Some(description) = json.get("description") {
        js_insert(&mut computed, "description".into(), description.clone());
    }
    js_insert(&mut computed, "js".into(), Value::Object(js));
    let mut computed: ProjectMetadata = typed(&Value::Object(computed))?;
    let nx_metadata: ProjectMetadata = match nx.and_then(|nx| nx.get("metadata")) {
        Some(metadata) => typed(metadata)?,
        None => ProjectMetadata::default(),
    };
    let merged = merge_metadata(None, None, "metadata", &nx_metadata, Some(&mut computed))
        .map_err(|e| e.to_string())?;
    to_value(&merged)
}

/// The project type `workspaceLayout` gives the project root.
fn project_type(context: &CoreContext, root: &str) -> Option<&'static str> {
    let layout = context.nx_json.workspace_layout.as_ref();
    let apps_dir = layout.and_then(|layout| layout.apps_dir.as_deref());
    let libs_dir = layout.and_then(|layout| layout.libs_dir.as_deref());
    match (apps_dir, libs_dir) {
        (Some(apps), libs) if Some(apps) != libs && !apps.is_empty() && root.starts_with(apps) => {
            Some("application")
        }
        (_, Some(libs)) if root.starts_with(libs) => Some("library"),
        _ => None,
    }
}

/// `toProjectName`: the lowercased name of the file's directory.
fn to_project_name(file: &str) -> String {
    dirname(file)
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .to_lowercase()
}

/// `String(value)` for a primitive.
fn js_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}
