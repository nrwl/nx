//! project-graph/utils/project-configuration/target-defaults.ts.

use std::collections::{BTreeMap, HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};

use super::source_maps::{
    ConfigurationSourceMaps, TARGET_DEFAULTS_PLUGIN_NAME, target_source_map_key,
};
use super::target_merging::{
    TargetMergingError, is_compatible_target, merge_target_configurations, names_runner,
    resolve_command_syntactic_sugar,
};
use super::utils::{NX_SPREAD_TOKEN, get_property, own_keys};
use super::value::{Object, Value, js_insert};
use crate::native::config::nx_json::{
    TargetDefaultArrayEntry, TargetDefaultFilter, TargetDefaultValue, TargetDefaults,
};
use crate::native::config::project::{
    OptionalRootProjectConfiguration, ProjectConfiguration, TargetConfiguration,
};
use crate::native::ipc::relayed::Relayed;
use crate::native::plugins::public_api::{CreateNodesResult, CreateNodesResultArray};
use crate::native::utils::{MatchRules, MatchableProjects, find_matching_projects};

#[derive(Debug, thiserror::Error)]
pub enum TargetDefaultsError {
    #[error(transparent)]
    TargetMerging(#[from] TargetMergingError),
    #[error(transparent)]
    FindMatchingProjects(anyhow::Error),
    #[error(transparent)]
    Relay(#[from] crate::native::ipc::message_pack::Error),
}

type Result<T> = std::result::Result<T, TargetDefaultsError>;

/// `NormalizedTargetDefaults`: every key's entries, borrowed from nx.json's
/// `targetDefaults`.
pub type NormalizedTargetDefaults<'a> = IndexMap<&'a str, &'a [TargetDefaultArrayEntry]>;

/// `MatcherProjectNode`: the parts of a project node `findMatchingProjects`
/// reads.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct MatcherProjectNode {
    pub root: String,
    pub tags: Vec<String>,
}

/// The `opts` of `readTargetDefaultsForTarget`. Like the TS, `command` is
/// accepted and ignored.
#[derive(Debug, Clone, Default)]
pub struct TargetDefaultsLookup<'a> {
    pub project_name: Option<&'a str>,
    pub project_node: Option<&'a MatcherProjectNode>,
    pub source_plugin: Option<&'a str>,
    pub command: Option<&'a str>,
}

/// `resolveApplicableTargetDefaults`' result.
#[derive(Debug, Clone, PartialEq)]
pub struct ApplicableTargetDefaults {
    pub key: String,
    pub config: TargetConfiguration,
}

/// By file and root, the targets of the synthetic results whose array or
/// object executor or command came from the target they merge over.
pub type SharedIdentities = HashMap<String, HashMap<String, HashSet<String>>>;

#[derive(Debug, Default)]
pub struct SynthesizedDefaults {
    pub results: CreateNodesResultArray,
    pub shared: SharedIdentities,
}

/// Builds synthetic `createNodes` results from nx.json's `targetDefaults`,
/// layered between specified-plugin and default-plugin results during
/// merging. Each matching entry becomes its own `[file, result]`, its file
/// naming the entry's nx.json location; every result belongs to
/// `TARGET_DEFAULTS_PLUGIN_NAME`.
pub fn create_target_defaults_results(
    specified_plugin_root_map: &IndexMap<String, ProjectConfiguration>,
    default_plugin_root_map: &IndexMap<String, ProjectConfiguration>,
    target_defaults_config: Option<&TargetDefaults>,
    specified_source_maps: Option<&ConfigurationSourceMaps>,
) -> Result<SynthesizedDefaults> {
    let Some(target_defaults_config) = target_defaults_config else {
        return Ok(SynthesizedDefaults::default());
    };

    let target_defaults = normalize_target_defaults(Some(target_defaults_config));
    if target_defaults.is_empty() {
        return Ok(SynthesizedDefaults::default());
    }
    let source_file = |key: &str, index| {
        let is_array_form = matches!(
            target_defaults_config.get(key),
            Some(TargetDefaultValue::Entries(_))
        );
        target_default_source_file(key, is_array_form.then_some(index))
    };

    let needs_project_nodes =
        any_entry_filter(&target_defaults, |filter| filter.projects.is_some());
    let needs_source_plugin = any_entry_filter(&target_defaults, |filter| filter.plugin.is_some());
    let project_nodes = needs_project_nodes.then(|| {
        build_project_nodes_and_root_to_name(specified_plugin_root_map, default_plugin_root_map)
    });

    let mut synthetic_projects_by_key_index: IndexMap<
        &str,
        BTreeMap<usize, IndexMap<String, OptionalRootProjectConfiguration>>,
    > = IndexMap::new();
    let mut shared = SharedIdentities::new();

    let all_roots: IndexSet<&String> = specified_plugin_root_map
        .keys()
        .chain(default_plugin_root_map.keys())
        .collect();

    let no_targets = IndexMap::new();
    for root in all_roots {
        let specified_targets =
            targets_of(specified_plugin_root_map.get(root)).unwrap_or(&no_targets);
        let default_targets = targets_of(default_plugin_root_map.get(root)).unwrap_or(&no_targets);
        let project_name = project_nodes
            .as_ref()
            .and_then(|nodes| nodes.root_to_name.get(root.as_str()))
            .filter(|name| !name.is_empty())
            .map(String::as_str);
        let project_node = project_name.and_then(|name| {
            project_nodes
                .as_ref()
                .and_then(|nodes| nodes.project_nodes_by_name.get(name))
        });

        let target_names: IndexSet<&String> = specified_targets
            .keys()
            .chain(default_targets.keys())
            .collect();
        for target_name in target_names {
            let default_target = default_targets.get(target_name);
            let Some(effective) = effective_target_for_lookup(
                specified_targets.get(target_name),
                default_target,
                root,
            )?
            else {
                continue;
            };

            let source_plugin = if needs_source_plugin {
                resolve_source_plugin(root, target_name, default_target, specified_source_maps)
            } else {
                None
            };

            let synthetic_targets = build_synthetic_targets_for_root(
                root,
                &effective,
                &target_defaults,
                target_name,
                project_name,
                project_node,
                source_plugin,
            )?;

            for SyntheticTarget {
                key,
                index,
                target,
                shares_identity,
            } in synthetic_targets
            {
                if shares_identity {
                    shared
                        .entry(source_file(key, index))
                        .or_default()
                        .entry(root.clone())
                        .or_default()
                        .insert(target_name.clone());
                }
                let project = synthetic_projects_by_key_index
                    .entry(key)
                    .or_default()
                    .entry(index)
                    .or_default()
                    .entry(root.clone())
                    .or_insert_with(|| OptionalRootProjectConfiguration {
                        root: Some(root.clone()),
                        targets: Some(IndexMap::new()),
                        ..Default::default()
                    });
                project
                    .targets
                    .get_or_insert_default()
                    .insert(target_name.clone(), target);
            }
        }
    }

    let mut results = Vec::new();
    for (key, by_index) in synthetic_projects_by_key_index {
        for (index, projects) in by_index {
            results.push((
                source_file(key, index),
                CreateNodesResult {
                    projects: Some(
                        projects
                            .iter()
                            .map(|(root, project)| Ok((root.clone(), Relayed::of(project)?)))
                            .collect::<Result<_>>()?,
                    ),
                    ..Default::default()
                },
            ));
        }
    }
    Ok(SynthesizedDefaults { results, shared })
}

fn targets_of(
    config: Option<&ProjectConfiguration>,
) -> Option<&IndexMap<String, TargetConfiguration>> {
    config.and_then(|config| config.targets.as_ref())
}

/// Whether some entry has a filter satisfying `has`.
fn any_entry_filter(
    target_defaults: &NormalizedTargetDefaults<'_>,
    has: impl Fn(&TargetDefaultFilter) -> bool,
) -> bool {
    target_defaults
        .values()
        .flat_map(|entries| entries.iter())
        .any(|entry| entry.filter.as_ref().is_some_and(&has))
}

fn target_default_source_file(key: &str, index: Option<usize>) -> String {
    match index {
        Some(index) => format!("nx.json#targetDefaults.{key}[{index}]"),
        None => format!("nx.json#targetDefaults.{key}"),
    }
}

/// The executor and command the real merge lands on at `(root, targetName)`.
/// It predicts `merge_target_configurations` gated by `is_compatible_target`,
/// so a change to either must change this too.
struct EffectiveTarget {
    executor: Option<Value>,
    command: Option<Value>,
    /// The winner's `options.command`/`options.commands` when it runs
    /// `nx:run-commands`, which run-commands compatibility keys off (#36067).
    options: Option<Object>,
    /// The layers are incompatible, so the default layer replaces the
    /// specified one.
    replaces_specified: bool,
}

impl EffectiveTarget {
    /// Whether JS compares the executor or command by reference.
    fn is_held_by_reference(&self) -> bool {
        let command = self.options.as_ref().and_then(|o| o.get("command"));
        [self.executor.as_ref(), command]
            .into_iter()
            .flatten()
            .any(|value| matches!(value, Value::Object(_) | Value::Array(_)))
    }
}

fn effective_target_for_lookup(
    specified_target: Option<&TargetConfiguration>,
    default_target: Option<&TargetConfiguration>,
    root: &str,
) -> Result<Option<EffectiveTarget>> {
    let resolved_specified = specified_target
        .map(|t| resolve_command_syntactic_sugar(t.clone(), root))
        .transpose()?;
    let resolved_default = default_target
        .map(|t| resolve_command_syntactic_sugar(t.clone(), root))
        .transpose()?;

    Ok(match (resolved_specified, resolved_default) {
        (Some(specified), Some(default)) => {
            if !is_compatible_target(&specified, &default)? {
                Some(effective_from_winner(default, true))
            } else {
                // `default[key] ?? specified[key]`
                let either = |key| {
                    default
                        .get(key)
                        .filter(|value| !value.is_null())
                        .or_else(|| specified.get(key))
                };
                Some(EffectiveTarget {
                    options: run_commands_command_identity(&default)
                        .or_else(|| run_commands_command_identity(&specified)),
                    executor: either("executor"),
                    command: either("command"),
                    replaces_specified: false,
                })
            }
        }
        (Some(specified), None) => Some(effective_from_winner(specified, false)),
        (None, Some(default)) => Some(effective_from_winner(default, false)),
        (None, None) => None,
    })
}

fn effective_from_winner(target: TargetConfiguration, replaces_specified: bool) -> EffectiveTarget {
    EffectiveTarget {
        options: run_commands_command_identity(&target),
        executor: target.get("executor"),
        command: target.get("command"),
        replaces_specified,
    }
}

/// `options.command`/`options.commands`, whichever are present, of an
/// `nx:run-commands` target.
fn run_commands_command_identity(target: &TargetConfiguration) -> Option<Object> {
    if target.executor.as_deref() != Some("nx:run-commands") {
        return None;
    }
    let command = option(target, "command");
    let commands = option(target, "commands");
    if command.is_none() && commands.is_none() {
        return None;
    }
    let mut identity = Object::new();
    if let Some(command) = command {
        js_insert(&mut identity, "command".into(), command);
    }
    if let Some(commands) = commands {
        js_insert(&mut identity, "commands".into(), commands);
    }
    Some(identity)
}

/// Whether an entry states what the target runs.
fn authors_command_identity(target: &TargetConfiguration) -> bool {
    option(target, "command").is_some() || option(target, "commands").is_some()
}

/// Whether merging `target` replaces its base's `options.command`, which a
/// later `'...'` keeps.
fn overwrites_command(target: &TargetConfiguration) -> bool {
    let Some(Value::Object(options)) = &target.options else {
        return false;
    };
    let spread = options
        .get(NX_SPREAD_TOKEN)
        .filter(|value| **value == Value::Bool(true))
        .and_then(|_| options.get_index_of(NX_SPREAD_TOKEN));
    options
        .get_index_of("command")
        .is_some_and(|command| spread.is_none_or(|spread| spread < command))
}

/// `target.options?.[key]`.
fn option(target: &TargetConfiguration, key: &str) -> Option<Value> {
    let options = target.options.as_ref().filter(|o| !o.is_null())?;
    get_property(options, key).map(|value| value.into_owned())
}

/// Forgets where `key` was authored around a `'...'`, so a key set again
/// after being removed follows the spread, as JS appends it.
fn forget_key_position(target: &mut TargetConfiguration, key: &str) {
    if let Some(spread) = target.spread.as_mut() {
        spread.before.retain(|k| k != key);
        spread.after.retain(|k| k != key);
    }
}

struct SyntheticTarget<'a> {
    key: &'a str,
    index: usize,
    target: TargetConfiguration,
    shares_identity: bool,
}

/// One synthetic target per matching `targetDefaults` entry for
/// `target_name` at `root`. A synthetic is stamped with the effective
/// executor and command so neither merge neighbor replaces it, unless the
/// entry names its own command (#36700).
fn build_synthetic_targets_for_root<'a>(
    root: &str,
    effective: &EffectiveTarget,
    target_defaults: &NormalizedTargetDefaults<'a>,
    target_name: &str,
    project_name: Option<&str>,
    project_node: Option<&MatcherProjectNode>,
    source_plugin: Option<&str>,
) -> Result<Vec<SyntheticTarget<'a>>> {
    let ctx = MatchContext {
        executor: effective.executor.as_ref().and_then(Value::as_str),
        project_name,
        project_node,
        source_plugin,
    };
    let Some(resolved) = resolve_target_default_matches(target_defaults, target_name, &ctx)? else {
        return Ok(vec![]);
    };

    let mut effective_shape = TargetConfiguration::default();
    if let Some(executor) = &effective.executor {
        effective_shape.set("executor", executor.clone());
    }

    let identity_shape = TargetConfiguration {
        options: effective.options.clone().map(Value::Object),
        ..effective_shape.clone()
    };
    let held_by_reference = effective.is_held_by_reference();
    // Whether the target the next entry merges over has the effective identity.
    let mut base_has_identity = !effective.replaces_specified;
    let mut synthetics = Vec::new();
    for (index, config) in resolved.matches {
        let authored_executor = config.executor.is_some() || config.rest.contains_key("executor");
        let desugared = names_runner(config, "command");
        let mut synthetic = resolve_command_syntactic_sugar(config.clone(), root)?;

        // An incompatible entry would replace the target in the real merge.
        if !is_compatible_target(&effective_shape, &synthetic)? {
            continue;
        }

        let would_overwrite_authored_command =
            effective.options.is_some() && authors_command_identity(&synthetic);

        let stamped = effective.replaces_specified || !would_overwrite_authored_command;
        if stamped {
            if let Some(executor) = &effective.executor {
                synthetic.set("executor", executor.clone());
            }
            if let Some(command) = &effective.command {
                if desugared {
                    forget_key_position(&mut synthetic, "command");
                }
                synthetic.set("command", command.clone());
            }
            // Both keys are cleared, since `is_compatible_target` prefers
            // `command` over `commands`.
            if let Some(identity) = &effective.options {
                let mut options = object_rest(
                    synthetic.options.as_ref().filter(|o| !o.is_null()),
                    &["command", "commands"],
                );
                for (key, value) in identity {
                    js_insert(&mut options, key.clone(), value.clone());
                }
                synthetic.options = Some(Value::Object(options));
            }
        } else if !authored_executor {
            // Unstamped, the executor desugaring gave `command` reads as a
            // rival run-commands target.
            synthetic.executor = None;
        }

        let keeps_base_command = held_by_reference
            && is_compatible_target(&identity_shape, &synthetic)?
            && !overwrites_command(&synthetic);
        synthetics.push(SyntheticTarget {
            key: resolved.key,
            index,
            target: synthetic,
            shares_identity: held_by_reference && stamped && base_has_identity,
        });
        base_has_identity = stamped || (base_has_identity && keeps_base_command);
    }
    Ok(synthetics)
}

/// `readTargetDefaultsForTarget`: the merged target defaults for a target.
/// Without project or plugin context, entries filtered by `projects` or
/// `plugin` cannot match.
pub fn read_target_defaults_for_target(
    target_name: &str,
    target_defaults: Option<&TargetDefaults>,
    executor: Option<&str>,
    opts: &TargetDefaultsLookup<'_>,
) -> Result<Option<TargetConfiguration>> {
    let Some(target_defaults) = target_defaults else {
        return Ok(None);
    };
    resolve_target_default(
        &normalize_target_defaults(Some(target_defaults)),
        target_name,
        &MatchContext {
            executor,
            project_name: opts.project_name,
            project_node: opts.project_node,
            source_plugin: opts.source_plugin,
        },
    )
}

/// `resolveApplicableTargetDefaults`: the target defaults graph construction
/// applies to a target running `executor`, with the key they resolve from.
/// Entries incompatible with the target are dropped, so `config` is empty
/// when none of the key's entries apply.
pub fn resolve_applicable_target_defaults(
    target_name: &str,
    target_defaults: Option<&TargetDefaults>,
    executor: Option<&str>,
    opts: &TargetDefaultsLookup<'_>,
) -> Result<Option<ApplicableTargetDefaults>> {
    let Some(target_defaults) = target_defaults else {
        return Ok(None);
    };
    let normalized = normalize_target_defaults(Some(target_defaults));
    let Some(resolved) = resolve_target_default_matches(
        &normalized,
        target_name,
        &MatchContext {
            executor,
            project_name: opts.project_name,
            project_node: opts.project_node,
            source_plugin: opts.source_plugin,
        },
    )?
    else {
        return Ok(None);
    };

    let executor_shape = TargetConfiguration {
        executor: executor.map(str::to_string),
        ..Default::default()
    };
    let sugar_key = opts
        .project_node
        .map_or(target_name, |node| node.root.as_str());

    let mut config: Option<TargetConfiguration> = None;
    for (_, match_config) in resolved.matches {
        let synthetic = resolve_command_syntactic_sugar(match_config.clone(), sugar_key)?;
        if !is_compatible_target(&executor_shape, &synthetic)? {
            continue;
        }
        config = Some(match config {
            None => match_config.clone(),
            Some(mut base) => {
                merge_target_configurations(match_config, Some(&mut base), None, None, None, true)?
            }
        });
    }
    Ok(Some(ApplicableTargetDefaults {
        key: resolved.key.to_string(),
        config: config.unwrap_or_default(),
    }))
}

struct MatchContext<'a> {
    executor: Option<&'a str>,
    project_name: Option<&'a str>,
    project_node: Option<&'a MatcherProjectNode>,
    source_plugin: Option<&'a str>,
}

/// The merged target default for `target_name`. The first key in
/// `ordered_matching_keys` with any matching entry wins, even if its merge is
/// empty; within that key, matching entries merge in document order.
fn resolve_target_default(
    normalized: &NormalizedTargetDefaults<'_>,
    target_name: &str,
    ctx: &MatchContext<'_>,
) -> Result<Option<TargetConfiguration>> {
    for key in ordered_matching_keys(normalized, target_name, ctx.executor) {
        if let Some(merged) = merge_matching_entries(normalized[key], ctx)? {
            return Ok(Some(merged));
        }
    }
    Ok(None)
}

struct TargetDefaultMatches<'a> {
    key: &'a str,
    matches: Vec<(usize, &'a TargetConfiguration)>,
}

/// The matching entries, with their array indices, of the first key with any
/// match. They are not merged, so each can be attributed to its own element.
fn resolve_target_default_matches<'a>(
    normalized: &NormalizedTargetDefaults<'a>,
    target_name: &str,
    ctx: &MatchContext<'_>,
) -> Result<Option<TargetDefaultMatches<'a>>> {
    for key in ordered_matching_keys(normalized, target_name, ctx.executor) {
        let mut matches = Vec::new();
        for (index, entry) in normalized[key].iter().enumerate() {
            if entry_filter_matches(entry.filter.as_ref(), ctx)? {
                matches.push((index, &entry.config));
            }
        }
        if !matches.is_empty() {
            return Ok(Some(TargetDefaultMatches { key, matches }));
        }
    }
    Ok(None)
}

/// The candidate keys for `target_name`, highest precedence first: the
/// executor key, the exact name key, then glob keys longest first. Globs are
/// only matched once the first two are exhausted.
fn ordered_matching_keys<'a, 'b>(
    normalized: &'b NormalizedTargetDefaults<'a>,
    target_name: &'b str,
    executor: Option<&'b str>,
) -> impl Iterator<Item = &'a str> + 'b {
    let executor_key = executor
        .filter(|e| !e.is_empty())
        .and_then(|e| normalized.get_key_value(e))
        .map(|(key, _)| *key);
    let name_key = normalized
        .get_key_value(target_name)
        .map(|(key, _)| *key)
        .filter(|_| executor != Some(target_name));

    let glob_keys = std::iter::once(()).flat_map(move |_| {
        let mut keys: Vec<&'a str> = normalized
            .keys()
            .copied()
            .filter(|key| {
                *key != target_name
                    && executor != Some(*key)
                    && is_glob_pattern(key)
                    && minimatch(target_name, key)
            })
            .collect();
        keys.sort_by_key(|key| std::cmp::Reverse(key.encode_utf16().count()));
        keys
    });

    executor_key.into_iter().chain(name_key).chain(glob_keys)
}

/// `minimatch(name, pattern)`, through the glob engine `find_matching_projects`
/// uses. A pattern it cannot parse matches nothing.
fn minimatch(name: &str, pattern: &str) -> bool {
    crate::native::glob::build_glob_set(&[pattern]).is_ok_and(|glob| glob.is_match(name))
}

/// `isGlobPattern` in utils/globs.ts.
fn is_glob_pattern(pattern: &str) -> bool {
    pattern
        .chars()
        .any(|c| matches!(c, '*' | '|' | '{' | '}' | '(' | ')' | '['))
}

/// Merges every entry whose `filter` matches, later entries winning. An
/// unresolvable `'...'` is kept for the merge onto the plugin's target.
fn merge_matching_entries(
    entries: &[TargetDefaultArrayEntry],
    ctx: &MatchContext<'_>,
) -> Result<Option<TargetConfiguration>> {
    let mut acc: Option<TargetConfiguration> = None;
    for entry in entries {
        if !entry_filter_matches(entry.filter.as_ref(), ctx)? {
            continue;
        }
        acc = Some(match acc {
            None => entry.config.clone(),
            Some(mut base) => {
                merge_target_configurations(&entry.config, Some(&mut base), None, None, None, true)?
            }
        });
    }
    Ok(acc)
}

/// Whether an entry's `filter` matches: a missing filter always does,
/// otherwise every present criterion must agree.
fn entry_filter_matches(
    filter: Option<&TargetDefaultFilter>,
    ctx: &MatchContext<'_>,
) -> Result<bool> {
    let Some(filter) = filter else {
        return Ok(true);
    };

    if let Some(projects) = &filter.projects {
        let (Some(project_name), Some(project_node)) =
            (ctx.project_name.filter(|n| !n.is_empty()), ctx.project_node)
        else {
            return Ok(false);
        };
        let patterns: Vec<&str> = projects.iter().map(String::as_str).collect();
        let project = SingleProject {
            name: project_name,
            node: project_node,
        };
        let matched = find_matching_projects(&patterns, &project, MatchRules::TypeScript)
            .map_err(TargetDefaultsError::FindMatchingProjects)?;
        if matched.is_empty() {
            return Ok(false);
        }
    }

    if let Some(plugin) = filter.plugin.as_deref().filter(|p| !p.is_empty())
        && ctx.source_plugin != Some(plugin)
    {
        return Ok(false);
    }

    if let Some(executor) = filter.executor.as_deref().filter(|e| !e.is_empty())
        && ctx.executor != Some(executor)
    {
        return Ok(false);
    }

    Ok(true)
}

/// `{ [name]: node }`, the one project a `filter.projects` is matched against.
struct SingleProject<'a> {
    name: &'a str,
    node: &'a MatcherProjectNode,
}

impl MatchableProjects for SingleProject<'_> {
    fn names(&self) -> Vec<&str> {
        vec![self.name]
    }

    fn key(&self, name: &str) -> Option<&str> {
        (name == self.name).then_some(self.name)
    }

    fn root(&self, name: &str) -> Option<&str> {
        (name == self.name).then_some(self.node.root.as_str())
    }

    fn tags(&self, name: &str) -> &[String] {
        if name == self.name {
            &self.node.tags
        } else {
            &[]
        }
    }
}

/// `const { <excluded>, ...rest } = value ?? {}`.
fn object_rest(value: Option<&Value>, excluded: &[&str]) -> Object {
    let mut rest = Object::new();
    let Some(value) = value else {
        return rest;
    };
    for key in own_keys(value) {
        if excluded.contains(&key.as_str()) {
            continue;
        }
        if let Some(property) = get_property(value, &key) {
            js_insert(&mut rest, key, property.into_owned());
        }
    }
    rest
}

/// `normalizeTargetDefaults`: every key's value as a list of entries, a bare
/// object becoming a single entry.
pub fn normalize_target_defaults(raw: Option<&TargetDefaults>) -> NormalizedTargetDefaults<'_> {
    let Some(raw) = raw else {
        return NormalizedTargetDefaults::new();
    };
    raw.iter()
        .map(|(key, value)| {
            let entries = match value {
                TargetDefaultValue::Entries(entries) => entries.as_slice(),
                TargetDefaultValue::Config(entry) => std::slice::from_ref(entry.as_ref()),
            };
            (key.as_str(), entries)
        })
        .collect()
}

/// The plugin from nx.json's `plugins` that wrote the target's executor or
/// command. A default-layer executor or command means a default plugin
/// authored it, and those have no matchable name.
fn resolve_source_plugin<'a>(
    root: &str,
    target_name: &str,
    default_target: Option<&TargetConfiguration>,
    specified_source_maps: Option<&'a ConfigurationSourceMaps>,
) -> Option<&'a str> {
    if default_target.is_some_and(|t| {
        ["executor", "command"]
            .iter()
            .any(|key| t.get(key).is_some())
    }) {
        return None;
    }

    let source_map = specified_source_maps?.get(root)?;
    for identity_key in ["executor", "command"] {
        let key = format!("{}.{identity_key}", target_source_map_key(target_name));
        if let Some((_, plugin)) = source_map.get(&key)
            && !plugin.is_empty()
            && plugin != TARGET_DEFAULTS_PLUGIN_NAME
        {
            return Some(plugin);
        }
    }
    None
}

struct ProjectNodes {
    project_nodes_by_name: IndexMap<String, MatcherProjectNode>,
    root_to_name: IndexMap<String, String>,
}

/// A name-to-node view across both root maps, tags unioned across layers.
/// Synthesis runs before name inference, so an unnamed `project.json` gets
/// the name normalization will give it.
fn build_project_nodes_and_root_to_name(
    specified_plugin_root_map: &IndexMap<String, ProjectConfiguration>,
    default_plugin_root_map: &IndexMap<String, ProjectConfiguration>,
) -> ProjectNodes {
    let mut project_nodes_by_name: IndexMap<String, MatcherProjectNode> = IndexMap::new();
    let mut root_to_name = IndexMap::new();
    let roots: IndexSet<&String> = specified_plugin_root_map
        .keys()
        .chain(default_plugin_root_map.keys())
        .collect();
    for root in roots {
        let specified_cfg = specified_plugin_root_map.get(root);
        let default_cfg = default_plugin_root_map.get(root);
        let name = default_cfg
            .and_then(|c| c.name.clone())
            .or_else(|| specified_cfg.and_then(|c| c.name.clone()))
            .unwrap_or_else(|| to_project_name(&path_join(root, "project.json")));

        let tags: IndexSet<&String> = [specified_cfg, default_cfg]
            .into_iter()
            .flatten()
            .flat_map(|c| c.tags.iter().flatten())
            .collect();

        match project_nodes_by_name.get_mut(&name) {
            Some(existing) => {
                for tag in tags {
                    if !existing.tags.contains(tag) {
                        existing.tags.push(tag.clone());
                    }
                }
            }
            None => {
                project_nodes_by_name.insert(
                    name.clone(),
                    MatcherProjectNode {
                        root: root.clone(),
                        tags: tags.into_iter().cloned().collect(),
                    },
                );
            }
        }
        root_to_name.insert(root.clone(), name);
    }
    ProjectNodes {
        project_nodes_by_name,
        root_to_name,
    }
}

/// `toProjectName` in config/to-project-name.ts.
fn to_project_name(file_name: &str) -> String {
    path_dirname(file_name)
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .to_lowercase()
}

/// POSIX `path.join(a, b)`.
fn path_join(a: &str, b: &str) -> String {
    let joined = [a, b]
        .iter()
        .filter(|part| !part.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join("/");
    path_normalize(&joined)
}

/// POSIX `path.normalize` for a path that does not end in a separator.
fn path_normalize(path: &str) -> String {
    let is_absolute = path.starts_with('/');
    let mut segments: Vec<&str> = Vec::new();
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if segments.last().is_some_and(|last| *last != "..") {
                    segments.pop();
                } else if !is_absolute {
                    segments.push("..");
                }
            }
            segment => segments.push(segment),
        }
    }
    let joined = segments.join("/");
    if is_absolute {
        format!("/{joined}")
    } else if joined.is_empty() {
        ".".to_string()
    } else {
        joined
    }
}

/// POSIX `path.dirname` for a normalized path.
fn path_dirname(path: &str) -> &str {
    match path.rfind('/') {
        None => ".",
        Some(0) => "/",
        Some(index) => &path[..index],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(json: &str) -> Value {
        serde_json::from_str(json).unwrap()
    }

    fn tc(json: &str) -> TargetConfiguration {
        serde_json::from_str(json).unwrap()
    }

    fn td(json: &str) -> TargetDefaults {
        serde_json::from_str(json).unwrap()
    }

    fn root_map(json: &str) -> IndexMap<String, ProjectConfiguration> {
        serde_json::from_str(json).unwrap()
    }

    fn source_maps(json: &str) -> ConfigurationSourceMaps {
        let parsed: IndexMap<String, IndexMap<String, (String, String)>> =
            serde_json::from_str(json).unwrap();
        parsed
            .into_iter()
            .map(|(root, map)| {
                let map = map
                    .into_iter()
                    .map(|(key, (file, plugin))| (key, (Some(file), plugin)))
                    .collect();
                (root, map)
            })
            .collect()
    }

    fn node(name: &str, tags: &[&str]) -> MatcherProjectNode {
        MatcherProjectNode {
            root: name.to_string(),
            tags: tags.iter().map(|t| t.to_string()).collect(),
        }
    }

    fn read(
        target_name: &str,
        target_defaults: &str,
        executor: Option<&str>,
        opts: &TargetDefaultsLookup<'_>,
    ) -> Option<TargetConfiguration> {
        read_target_defaults_for_target(target_name, Some(&td(target_defaults)), executor, opts)
            .unwrap()
    }

    fn no_opts() -> TargetDefaultsLookup<'static> {
        TargetDefaultsLookup::default()
    }

    /// `result?.projects?.[root]?.targets?.[target]`.
    fn synthetic(
        result: &CreateNodesResult,
        root: &str,
        target: &str,
    ) -> Option<TargetConfiguration> {
        result
            .projects
            .as_ref()?
            .get(root)?
            .read()
            .unwrap()
            .targets?
            .shift_remove(target)
    }

    fn first_synthetic(
        results: &CreateNodesResultArray,
        root: &str,
        target: &str,
    ) -> Option<TargetConfiguration> {
        synthetic(&results.first()?.1, root, target)
    }

    fn by_file(results: &CreateNodesResultArray) -> IndexMap<&str, &CreateNodesResult> {
        results.iter().map(|(file, r)| (file.as_str(), r)).collect()
    }

    fn sorted_files(results: &CreateNodesResultArray) -> Vec<&str> {
        let mut files: Vec<&str> = results.iter().map(|(file, _)| file.as_str()).collect();
        files.sort();
        files
    }

    // normalizeTargetDefaults

    #[test]
    fn normalize_returns_an_empty_map_for_undefined() {
        assert!(normalize_target_defaults(None).is_empty());
    }

    #[test]
    fn normalize_wraps_a_bare_object_into_a_single_catch_all_entry() {
        let raw = td(r#"{"build": {"cache": true}}"#);
        let normalized = normalize_target_defaults(Some(&raw));
        assert_eq!(normalized.len(), 1);
        assert_eq!(
            normalized["build"],
            [TargetDefaultArrayEntry {
                filter: None,
                config: tc(r#"{"cache": true}"#),
            }]
        );
    }

    #[test]
    fn normalize_passes_an_array_value_through_unchanged() {
        let input = td(
            r#"{"test": [{"cache": false}, {"filter": {"plugin": "@nx/vite"}, "inputs": ["a"]}]}"#,
        );
        let TargetDefaultValue::Entries(expected) = &input["test"] else {
            unreachable!()
        };
        assert_eq!(
            normalize_target_defaults(Some(&input))["test"],
            expected.as_slice()
        );
    }

    #[test]
    fn normalize_treats_object_and_single_element_array_as_equivalent() {
        let object = td(r#"{"test": {"cache": false}}"#);
        let array = td(r#"{"test": [{"cache": false}]}"#);
        assert_eq!(
            normalize_target_defaults(Some(&object)),
            normalize_target_defaults(Some(&array))
        );
    }

    // readTargetDefaultsForTarget (nested-array)

    #[test]
    fn reads_the_object_value_form_by_exact_target_name() {
        assert_eq!(
            read("build", r#"{"build": {"cache": true}}"#, None, &no_opts()),
            Some(tc(r#"{"cache": true}"#))
        );
    }

    #[test]
    fn returns_none_when_no_key_matches() {
        assert_eq!(
            read("lint", r#"{"build": {"cache": true}}"#, None, &no_opts()),
            None
        );
    }

    const ACCUMULATE: &str = r#"{"test": [
        {"cache": true, "inputs": ["default"]},
        {"filter": {"plugin": "@nx/vite"}, "inputs": ["vite.config.ts"]},
        {"filter": {"plugin": "@nx/jest"}, "inputs": ["jest.config.ts"]},
        {"cache": false}
    ]}"#;

    #[test]
    fn applies_only_the_catch_alls_without_plugin_context() {
        assert_eq!(
            read("test", ACCUMULATE, None, &no_opts()),
            Some(tc(r#"{"cache": false, "inputs": ["default"]}"#))
        );
    }

    #[test]
    fn layers_a_matching_plugin_filtered_entry_on_top_of_the_catch_alls() {
        let opts = TargetDefaultsLookup {
            source_plugin: Some("@nx/vite"),
            ..Default::default()
        };
        assert_eq!(
            read("test", ACCUMULATE, None, &opts),
            Some(tc(r#"{"cache": false, "inputs": ["vite.config.ts"]}"#))
        );
    }

    #[test]
    fn selects_the_jest_entry_for_a_jest_attributed_target() {
        let opts = TargetDefaultsLookup {
            source_plugin: Some("@nx/jest"),
            ..Default::default()
        };
        assert_eq!(
            read("test", ACCUMULATE, None, &opts),
            Some(tc(r#"{"cache": false, "inputs": ["jest.config.ts"]}"#))
        );
    }

    #[test]
    fn preserves_an_unresolvable_spread_token_when_merging_multiple_matching_entries() {
        assert_eq!(
            read(
                "test",
                r#"{"test": [{"cache": true}, {"inputs": ["...", "extra"]}]}"#,
                None,
                &no_opts()
            ),
            Some(tc(r#"{"cache": true, "inputs": ["...", "extra"]}"#))
        );
    }

    const PROJECTS_FILTERED: &str = r#"{"test": [
        {"cache": true},
        {"filter": {"projects": ["tag:test-runner:vite"]}, "inputs": ["vite.config.ts"]}
    ]}"#;

    #[test]
    fn matches_a_projects_filter_against_the_project_node() {
        let vite = node("app", &["test-runner:vite"]);
        let matched = read(
            "test",
            PROJECTS_FILTERED,
            None,
            &TargetDefaultsLookup {
                project_name: Some("app"),
                project_node: Some(&vite),
                ..Default::default()
            },
        );
        assert_eq!(
            matched,
            Some(tc(r#"{"cache": true, "inputs": ["vite.config.ts"]}"#))
        );

        let jest = node("app", &["test-runner:jest"]);
        let not_matched = read(
            "test",
            PROJECTS_FILTERED,
            None,
            &TargetDefaultsLookup {
                project_name: Some("app"),
                project_node: Some(&jest),
                ..Default::default()
            },
        );
        assert_eq!(not_matched, Some(tc(r#"{"cache": true}"#)));
    }

    #[test]
    fn skips_a_projects_filter_when_resolved_with_no_project_context() {
        assert_eq!(
            read("test", PROJECTS_FILTERED, None, &no_opts()),
            Some(tc(r#"{"cache": true}"#))
        );
    }

    #[test]
    fn returns_none_for_a_target_whose_only_entry_is_projects_filtered_with_no_project_context() {
        assert_eq!(
            read(
                "dev",
                r#"{"dev": [{"filter": {"projects": ["app"]}, "options": {"port": 5000}}]}"#,
                None,
                &no_opts()
            ),
            None
        );
    }

    #[test]
    fn matches_a_filter_executor_against_the_resolved_executor() {
        let target_defaults = r#"{"test": [
            {"cache": true},
            {"filter": {"executor": "@nx/jest:jest"}, "inputs": ["jest.config.ts"]}
        ]}"#;
        assert_eq!(
            read("test", target_defaults, Some("@nx/jest:jest"), &no_opts()),
            Some(tc(r#"{"cache": true, "inputs": ["jest.config.ts"]}"#))
        );
        assert_eq!(
            read("test", target_defaults, Some("@nx/vite:test"), &no_opts()),
            Some(tc(r#"{"cache": true}"#))
        );
    }

    #[test]
    fn prefers_the_executor_key_over_the_exact_name_key() {
        assert_eq!(
            read(
                "test",
                r#"{"test": {"cache": false}, "@nx/jest:jest": {"cache": true, "inputs": ["jest"]}}"#,
                Some("@nx/jest:jest"),
                &no_opts()
            ),
            Some(tc(r#"{"cache": true, "inputs": ["jest"]}"#))
        );
    }

    #[test]
    fn falls_back_to_the_exact_name_key_when_there_is_no_executor_key() {
        assert_eq!(
            read(
                "test",
                r#"{"test": {"cache": false}}"#,
                Some("@nx/jest:jest"),
                &no_opts()
            ),
            Some(tc(r#"{"cache": false}"#))
        );
    }

    #[test]
    fn matches_a_glob_key_and_prefers_the_longest_glob() {
        assert_eq!(
            read(
                "e2e-ci--file",
                r#"{"e2e-ci--*": {"cache": true}, "e2e-*": {"cache": false}}"#,
                None,
                &no_opts()
            ),
            Some(tc(r#"{"cache": true}"#))
        );
    }

    #[test]
    fn falls_through_to_a_glob_key_when_the_exact_key_has_no_matching_entry() {
        assert_eq!(
            read(
                "test",
                r#"{"test": [{"filter": {"plugin": "@nx/vite"}, "inputs": ["vite"]}], "t*": {"cache": true}}"#,
                None,
                &no_opts()
            ),
            Some(tc(r#"{"cache": true}"#))
        );
    }

    #[test]
    fn lets_a_matching_but_empty_entry_on_a_higher_precedence_key_win() {
        assert_eq!(
            read(
                "test",
                r#"{"@nx/jest:jest": {}, "test": {"cache": true}}"#,
                Some("@nx/jest:jest"),
                &no_opts()
            ),
            Some(TargetConfiguration::default())
        );
    }

    // readTargetDefaultsForTarget cases from target-merging.spec.ts

    const TARGET_MERGING_DEFAULTS: &str = r#"{
        "nx:run-commands": {"options": {"key": "default-value-for-executor"}},
        "build": {"options": {"key": "default-value-for-targetname"}},
        "e2e-ci--*": {"options": {"key": "default-value-for-e2e-ci"}},
        "e2e-ci--file-*": {"options": {"key": "default-value-for-e2e-ci-file"}}
    }"#;

    fn option_key(defaults: Option<TargetConfiguration>) -> Value {
        defaults
            .unwrap()
            .options
            .unwrap()
            .get("key")
            .unwrap()
            .clone()
    }

    #[test]
    fn target_merging_should_prefer_executor_key() {
        assert_eq!(
            option_key(read(
                "other-target",
                TARGET_MERGING_DEFAULTS,
                Some("nx:run-commands"),
                &no_opts()
            )),
            v(r#""default-value-for-executor""#)
        );
    }

    #[test]
    fn target_merging_should_fallback_to_target_key() {
        assert_eq!(
            option_key(read(
                "build",
                TARGET_MERGING_DEFAULTS,
                Some("other-executor"),
                &no_opts()
            )),
            v(r#""default-value-for-targetname""#)
        );
    }

    #[test]
    fn target_merging_should_return_none_if_not_found() {
        assert_eq!(
            read(
                "other-target",
                TARGET_MERGING_DEFAULTS,
                Some("other-executor"),
                &no_opts()
            ),
            None
        );
    }

    #[test]
    fn target_merging_should_return_longest_matching_target() {
        assert_eq!(
            option_key(read(
                "e2e-ci--file-foo",
                TARGET_MERGING_DEFAULTS,
                None,
                &no_opts()
            )),
            v(r#""default-value-for-e2e-ci-file""#)
        );
    }

    #[test]
    fn target_merging_should_return_longest_matching_target_even_if_executor_is_passed() {
        assert_eq!(
            option_key(read(
                "e2e-ci--file-foo",
                TARGET_MERGING_DEFAULTS,
                Some("other-executor"),
                &no_opts()
            )),
            v(r#""default-value-for-e2e-ci-file""#)
        );
    }

    // resolveApplicableTargetDefaults

    fn applicable(
        target_name: &str,
        target_defaults: &str,
        executor: &str,
    ) -> Option<ApplicableTargetDefaults> {
        resolve_applicable_target_defaults(
            target_name,
            Some(&td(target_defaults)),
            Some(executor),
            &no_opts(),
        )
        .unwrap()
    }

    #[test]
    fn applicable_drops_the_entries_that_run_another_executor_and_keeps_the_rest() {
        assert_eq!(
            applicable(
                "test",
                r#"{"test": [
                    {"executor": "nx:run-commands", "inputs": ["default"]},
                    {"cache": true},
                    {"executor": "@nx/jest:jest", "dependsOn": ["^build"]}
                ]}"#,
                "nx:run-commands"
            ),
            Some(ApplicableTargetDefaults {
                key: "test".into(),
                config: tc(
                    r#"{"executor": "nx:run-commands", "inputs": ["default"], "cache": true}"#
                ),
            })
        );
    }

    #[test]
    fn applicable_keeps_the_key_when_every_matching_entry_is_dropped() {
        assert_eq!(
            applicable(
                "test",
                r#"{"test": {"executor": "@nx/jest:jest", "dependsOn": ["^build"]}, "t*": {"cache": true}}"#,
                "nx:run-commands"
            ),
            Some(ApplicableTargetDefaults {
                key: "test".into(),
                config: TargetConfiguration::default(),
            })
        );
    }

    #[test]
    fn applicable_returns_none_when_no_key_matches() {
        assert_eq!(
            applicable("lint", r#"{"build": {"cache": true}}"#, "nx:run-commands"),
            None
        );
    }

    // createTargetDefaultsResults (plugin filter)

    const VITE_SPECIFIED: &str = r#"{"apps/app": {"root": "apps/app", "targets": {"build": {"executor": "@nx/vite:build", "options": {}}}}}"#;
    const VITE_SOURCE_MAPS: &str =
        r#"{"apps/app": {"targets.build.executor": ["vite.config.ts", "@nx/vite/plugin"]}}"#;

    fn create(
        specified: &str,
        default: &str,
        target_defaults: &str,
        source_maps_json: Option<&str>,
    ) -> CreateNodesResultArray {
        create_target_defaults_results(
            &root_map(specified),
            &root_map(default),
            Some(&td(target_defaults)),
            source_maps_json.map(source_maps).as_ref(),
        )
        .unwrap()
        .results
    }

    #[test]
    fn shares_an_array_command_only_with_the_entries_stamped_from_it() {
        const RUN: &str =
            r#""executor": "nx:run-commands", "options": {"command": ["echo", "hi"]}"#;
        let shared = |default: &str, entries: &str| {
            let plugin = format!(
                r#"{{"apps/app": {{"root": "apps/app", "targets": {{"build": {{{RUN}}}}}}}}}"#
            );
            let synthesized = create_target_defaults_results(
                &root_map(&plugin),
                &root_map(default),
                Some(&td(&format!(r#"{{"build": [{entries}]}}"#))),
                None,
            )
            .unwrap();
            let mut files: Vec<String> = synthesized.shared.into_keys().collect();
            files.sort();
            files
        };
        let file = |index| format!("nx.json#targetDefaults.build[{index}]");

        let stamped = r#"{"cache": true}"#;
        let authored = format!("{{{RUN}}}");
        assert_eq!(
            shared("{}", &format!("{stamped}, {stamped}")),
            [file(0), file(1)]
        );
        assert_eq!(
            shared(
                "{}",
                &format!("{stamped}, {authored}, {stamped}, {stamped}")
            ),
            [file(0), file(3)]
        );
        let beside = r#"{"options": {"commands": ["a"]}}"#;
        assert_eq!(shared("{}", &format!("{beside}, {stamped}")), [file(1)]);
        // The default layer's own array replaces the plugin's.
        let default =
            format!(r#"{{"apps/app": {{"root": "apps/app", "targets": {{"build": {{{RUN}}}}}}}}}"#);
        assert_eq!(
            shared(&default, &format!("{stamped}, {stamped}")),
            [file(1)]
        );
    }

    #[test]
    fn applies_a_plugin_filtered_default_when_the_target_is_attributed_to_that_plugin() {
        let results = create(
            VITE_SPECIFIED,
            "{}",
            r#"{"build": [
                {"filter": {"plugin": "@nx/vite/plugin"}, "options": {"foo": "bar"}},
                {"filter": {"plugin": "@nx/webpack/plugin"}, "options": {"foo": "baz"}}
            ]}"#,
            Some(VITE_SOURCE_MAPS),
        );
        let synthetic = first_synthetic(&results, "apps/app", "build").unwrap();
        assert_eq!(synthetic.options, Some(v(r#"{"foo": "bar"}"#)));
    }

    #[test]
    fn does_not_apply_a_plugin_filtered_default_when_the_plugin_does_not_match() {
        let results = create(
            VITE_SPECIFIED,
            "{}",
            r#"{"build": [{"filter": {"plugin": "@nx/webpack/plugin"}, "options": {"foo": "baz"}}]}"#,
            Some(VITE_SOURCE_MAPS),
        );
        assert!(results.is_empty());
    }

    #[test]
    fn does_not_match_a_plugin_filter_for_a_target_the_default_layer_created() {
        let results = create(
            "{}",
            VITE_SPECIFIED,
            r#"{"build": [{"filter": {"plugin": "@nx/vite/plugin"}, "options": {"foo": "bar"}}]}"#,
            None,
        );
        assert!(results.is_empty());
    }

    #[test]
    fn stops_matching_a_plugin_filter_when_the_default_layer_overrides_the_executor() {
        let results = create(
            VITE_SPECIFIED,
            r#"{"apps/app": {"root": "apps/app", "targets": {"build": {"executor": "@nx/js:tsc"}}}}"#,
            r#"{"build": [{"filter": {"plugin": "@nx/vite/plugin"}, "options": {"foo": "bar"}}]}"#,
            Some(VITE_SOURCE_MAPS),
        );
        assert!(results.is_empty());
    }

    // createTargetDefaultsResults (source attribution)

    #[test]
    fn emits_one_synthetic_result_per_resolving_key_with_a_key_specific_file() {
        let results = create(
            "{}",
            r#"{"apps/app": {"root": "apps/app", "targets": {
                "build": {"executor": "@nx/js:tsc", "options": {}},
                "test": {"executor": "@nx/jest:jest", "options": {}}
            }}}"#,
            r#"{"build": {"cache": true}, "@nx/jest:jest": {"cache": true}}"#,
            None,
        );
        assert_eq!(
            sorted_files(&results),
            [
                "nx.json#targetDefaults.@nx/jest:jest",
                "nx.json#targetDefaults.build"
            ]
        );
        let by_file = by_file(&results);
        let target = |file: &str, name: &str| synthetic(by_file[file], "apps/app", name).unwrap();
        assert_eq!(
            target("nx.json#targetDefaults.build", "build").cache,
            Some(true)
        );
        assert_eq!(
            target("nx.json#targetDefaults.@nx/jest:jest", "test").cache,
            Some(true)
        );
    }

    #[test]
    fn emits_one_result_per_matching_array_element_with_an_indexed_file() {
        let results = create(
            VITE_SPECIFIED,
            "{}",
            r#"{"build": [
                {"cache": true},
                {"filter": {"plugin": "@nx/vite/plugin"}, "inputs": ["vite.config.ts"]}
            ]}"#,
            Some(VITE_SOURCE_MAPS),
        );
        assert_eq!(
            sorted_files(&results),
            [
                "nx.json#targetDefaults.build[0]",
                "nx.json#targetDefaults.build[1]"
            ]
        );
        let by_file = by_file(&results);
        let build = |file: &str| {
            synthetic(by_file[file], "apps/app", "build")
                .unwrap()
                .clone()
        };
        assert_eq!(build("nx.json#targetDefaults.build[0]").cache, Some(true));
        assert_eq!(
            build("nx.json#targetDefaults.build[1]").inputs,
            tc(r#"{"inputs": ["vite.config.ts"]}"#).inputs
        );
    }

    // createTargetDefaultsResults (unnamed project.json)

    const UNNAMED_DEFAULT: &str = r#"{"apps/app": {
        "root": "apps/app",
        "tags": ["web"],
        "targets": {"build": {"executor": "@nx/vite:build", "options": {}}}
    }}"#;

    fn unnamed_results(target_defaults: &str) -> CreateNodesResultArray {
        create("{}", UNNAMED_DEFAULT, target_defaults, None)
    }

    #[test]
    fn applies_a_tag_filtered_default_to_an_unnamed_project_json() {
        let results = unnamed_results(
            r#"{"build": [{"filter": {"projects": ["tag:web"]}, "options": {"scoped": 1}}]}"#,
        );
        let synthetic = first_synthetic(&results, "apps/app", "build").unwrap();
        assert_eq!(synthetic.options, Some(v(r#"{"scoped": 1}"#)));
    }

    #[test]
    fn applies_a_default_filtered_by_the_derived_project_name() {
        let results = unnamed_results(
            r#"{"build": [{"filter": {"projects": ["app"]}, "options": {"scoped": 1}}]}"#,
        );
        let synthetic = first_synthetic(&results, "apps/app", "build").unwrap();
        assert_eq!(synthetic.options, Some(v(r#"{"scoped": 1}"#)));
    }

    #[test]
    fn does_not_apply_when_the_filter_matches_neither_tag_nor_derived_name() {
        let results = unnamed_results(
            r#"{"build": [{"filter": {"projects": ["tag:api"]}, "options": {"scoped": 1}}]}"#,
        );
        assert!(results.is_empty());
    }

    // Typed nx.json shapes

    #[test]
    fn honors_a_filter_on_the_object_value_form() {
        let defaults = r#"{"test": {"filter": {"plugin": "@nx/vite"}, "cache": true}}"#;
        assert_eq!(read("test", defaults, None, &no_opts()), None);
        let opts = TargetDefaultsLookup {
            source_plugin: Some("@nx/vite"),
            ..Default::default()
        };
        assert_eq!(
            read("test", defaults, None, &opts),
            Some(tc(r#"{"cache": true}"#))
        );
    }

    #[test]
    fn keeps_where_an_entry_authored_its_spread() {
        let defaults =
            td(r#"{"build": [{"filter": {}, "dependsOn": ["a"], "...": true, "cache": true}]}"#);
        let TargetDefaultValue::Entries(entries) = &defaults["build"] else {
            unreachable!()
        };
        let spread = entries[0].config.spread.as_ref().unwrap();
        assert_eq!(spread.before, ["dependsOn"]);
        assert_eq!(spread.after, ["cache"]);
        assert!(entries[0].config.rest.is_empty());
    }

    #[test]
    fn stamps_a_desugared_command_after_the_entry_spread() {
        let results = create(
            "{}",
            r#"{"apps/app": {"root": "apps/app", "targets": {"build": {"command": ""}}}}"#,
            r#"{"build": {"command": "echo", "...": true, "cache": true}}"#,
            None,
        );
        let build = first_synthetic(&results, "apps/app", "build").unwrap();
        assert_eq!(build.command.as_deref(), Some(""));
        let spread = build.spread.as_ref().unwrap();
        assert!(spread.before.is_empty());
        assert_eq!(spread.after[0], "cache");
        assert!(spread.after.iter().any(|key| key == "command"));
    }

    // Private helpers

    #[test]
    fn to_project_name_matches_node_path_join() {
        let name = |root: &str| to_project_name(&path_join(root, "project.json"));
        assert_eq!(name("apps/App"), "app");
        assert_eq!(name("apps/app/"), "app");
        assert_eq!(name(""), ".");
        assert_eq!(name("."), ".");
        assert_eq!(name("a/../b"), "b");
        assert_eq!(name("../x"), "x");
        assert_eq!(name(".."), "..");
        assert_eq!(name("a\\b"), "b");
    }

    /// TS throws a `TypeError` that names neither the key nor nx.json.
    #[test]
    fn a_null_entry_is_an_empty_one() {
        let defaults: TargetDefaults = serde_json::from_str(r#"{"test": [null]}"#).unwrap();
        let TargetDefaultValue::Entries(entries) = &defaults["test"] else {
            panic!("expected entries");
        };
        assert_eq!(entries[..], [TargetDefaultArrayEntry::default()]);
    }
}
