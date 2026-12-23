//! project-graph/utils/project-configuration/name-substitution-manager.ts.

use std::collections::HashMap;

use indexmap::IndexMap;
use thiserror::Error;

use crate::native::config::project::{
    InputDefinition, InputEntry, ProjectConfiguration, TargetConfiguration, TargetDependency,
};
use crate::native::config::ts_types::StringOrStrings;
use crate::native::ipc::serde_value::{from_value, to_value};

const NAME_REF_PREFIX: &str = "\0nxNameRef:";

/// Own properties of `Object.prototype`, which `in` and plain-object lookups
/// see on every project configuration object.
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

/// The `TypeError` V8 throws when `splitTargetFromConfigurations` reads a
/// fully quoted colon string.
#[derive(Debug, Clone, PartialEq, Error)]
pub enum NameSubstitutionError {
    #[error("Cannot read properties of undefined (reading 'length')")]
    UndefinedLength,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NameRefKind {
    /// `value` is the referenced project's root.
    Root,
    /// `value` is the name as written, not yet identified with a root.
    Usage,
}

#[derive(Debug, Clone, PartialEq)]
pub struct NameRef {
    pub kind: NameRefKind,
    pub value: String,
    pub target_part: Option<String>,
}

/// Replaces project-name refs in `inputs`/`dependsOn` with marker strings,
/// then resolves them after all merging is done.
///
/// A marker is `"\0nxNameRef:<id>"`, where `<id>` indexes `refs`. Merges copy
/// it like any other string, and every copy still names the same `NameRef`,
/// so promoting a ref reaches every copy, as the shared sentinel does in TS.
#[derive(Debug, Default)]
pub struct ProjectNameInNodePropsManager {
    refs: Vec<NameRef>,
    pending_by_name: HashMap<String, Vec<usize>>,
    name_history: HashMap<String, String>,
}

impl ProjectNameInNodePropsManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn name_ref(&self, value: &str) -> Option<&NameRef> {
        let id = value.strip_prefix(NAME_REF_PREFIX)?.parse::<usize>().ok()?;
        self.refs.get(id)
    }

    pub fn is_name_ref(&self, value: &str) -> bool {
        self.name_ref(value).is_some()
    }

    pub fn is_root_ref(&self, value: &str) -> bool {
        self.name_ref(value)
            .is_some_and(|r| r.kind == NameRefKind::Root)
    }

    pub fn is_usage_ref(&self, value: &str) -> bool {
        self.name_ref(value)
            .is_some_and(|r| r.kind == NameRefKind::Usage)
    }

    /// Marks the name references in the targets of each owner root in
    /// `root_map`. `name_map` maps each current project name to its root in
    /// `root_map`. Call after `identify_project_with_root` for the batch so
    /// same-batch forward refs resolve straight to root refs.
    pub fn register_name_refs<S: AsRef<str>>(
        &mut self,
        owner_roots: impl IntoIterator<Item = S>,
        root_map: &mut IndexMap<String, ProjectConfiguration>,
        name_map: &IndexMap<String, String>,
    ) -> Result<(), NameSubstitutionError> {
        for owner_root in owner_roots {
            let owner_root = owner_root.as_ref();
            let Some(project) = root_map.get(owner_root) else {
                continue;
            };
            let Some(targets) = &project.targets else {
                continue;
            };
            let owner_name = project.name.clone().filter(|name| !name.is_empty());
            let target_names: Vec<String> = targets.keys().cloned().collect();

            for target_name in target_names {
                if let Some(inputs) =
                    target_mut(root_map, owner_root, &target_name).and_then(|t| t.inputs.as_mut())
                {
                    self.process_inputs(inputs, name_map);
                }
                self.process_depends_on(
                    root_map,
                    owner_root,
                    &target_name,
                    owner_name.as_deref(),
                    name_map,
                )?;
            }
        }
        Ok(())
    }

    fn process_inputs(&mut self, inputs: &mut [InputEntry], name_map: &IndexMap<String, String>) {
        for entry in inputs {
            with_input_projects(entry, |projects| {
                self.process_projects(projects, &["self", "dependencies"], name_map)
            });
        }
    }

    /// Resolves each string entry against the whole root map before writing
    /// it back into the owner's `dependsOn`.
    fn process_depends_on(
        &mut self,
        root_map: &mut IndexMap<String, ProjectConfiguration>,
        owner_root: &str,
        target_name: &str,
        owner_name: Option<&str>,
        name_map: &IndexMap<String, String>,
    ) -> Result<(), NameSubstitutionError> {
        for i in 0.. {
            let Some(dep) = root_map
                .get(owner_root)
                .and_then(|project| project.targets.as_ref()?.get(target_name))
                .and_then(|target| target.depends_on.as_ref()?.get(i))
            else {
                break;
            };
            let cross_project = match dep {
                TargetDependency::Target(dep) if !self.is_name_ref(dep) => {
                    cross_project_parts(dep, root_map, owner_root, owner_name, name_map)?
                }
                _ => None,
            };

            let Some(dep) = target_mut(root_map, owner_root, target_name)
                .and_then(|target| target.depends_on.as_mut()?.get_mut(i))
            else {
                break;
            };
            match (cross_project, dep) {
                (Some((project, target_part)), dep) => {
                    *dep = TargetDependency::Target(self.create_ref(
                        &project,
                        Some(target_part),
                        name_map,
                    ));
                }
                (None, TargetDependency::Config(config)) => {
                    if let Some(projects) = &mut config.projects {
                        self.process_projects(projects, &["*", "self", "dependencies"], name_map);
                    }
                }
                (None, TargetDependency::Target(_)) => {}
            }
        }
        Ok(())
    }

    fn process_projects(
        &mut self,
        projects: &mut StringOrStrings,
        skipped: &[&str],
        name_map: &IndexMap<String, String>,
    ) {
        match projects {
            StringOrStrings::String(name) => {
                if !self.is_name_ref(name) && !skipped.contains(&name.as_str()) {
                    *name = self.create_ref(&name.clone(), None, name_map);
                }
            }
            StringOrStrings::Strings(names) => {
                for name in names {
                    if self.is_name_ref(name) || is_glob_pattern(name) {
                        continue;
                    }
                    *name = self.create_ref(&name.clone(), None, name_map);
                }
            }
        }
    }

    /// Falls back to the rename history: a batch may reference a project by a
    /// name that a project earlier in the same batch already renamed.
    fn create_ref(
        &mut self,
        referenced_name: &str,
        target_part: Option<String>,
        name_map: &IndexMap<String, String>,
    ) -> String {
        let referenced_root = name_map
            .get(referenced_name)
            .or_else(|| self.name_history.get(referenced_name))
            .cloned();
        let id = self.refs.len();
        let name_ref = match referenced_root {
            Some(root) => NameRef {
                kind: NameRefKind::Root,
                value: root,
                target_part,
            },
            None => {
                self.pending_by_name
                    .entry(referenced_name.to_string())
                    .or_default()
                    .push(id);
                NameRef {
                    kind: NameRefKind::Usage,
                    value: referenced_name.to_string(),
                    target_part,
                }
            }
        };
        self.refs.push(name_ref);
        format!("{NAME_REF_PREFIX}{id}")
    }

    /// Records `name` → `root` and promotes any usage refs waiting on `name`.
    /// If two roots use the same name over a graph construction, the later
    /// one wins.
    pub fn identify_project_with_root(&mut self, root: &str, name: &str) {
        self.name_history.insert(name.to_string(), root.to_string());

        let Some(pending) = self.pending_by_name.remove(name) else {
            return;
        };
        for id in pending {
            let name_ref = &mut self.refs[id];
            if name_ref.kind != NameRefKind::Usage {
                continue;
            }
            name_ref.kind = NameRefKind::Root;
            name_ref.value = root.to_string();
        }
    }

    /// Resolves every marker in `root_map` in place. Sweeping the final
    /// configurations covers markers that merges copied into arrays other
    /// than the one they were created in. Call once after all plugin results
    /// have been merged.
    ///
    /// A root ref to a root without a name keeps its marker, as TS keeps its
    /// sentinel object.
    pub fn apply_substitutions(
        &mut self,
        root_map: &mut IndexMap<String, ProjectConfiguration>,
        name_map: &IndexMap<String, String>,
    ) {
        let name_by_root: HashMap<String, Option<String>> = root_map
            .iter()
            .map(|(root, project)| (root.clone(), project.name.clone()))
            .collect();
        let resolver = Resolver {
            manager: self,
            name_map,
            name_by_root: &name_by_root,
        };

        for project in root_map.values_mut() {
            let Some(targets) = &mut project.targets else {
                continue;
            };
            for target in targets.values_mut() {
                for entry in target.inputs.iter_mut().flatten() {
                    with_input_projects(entry, |projects| resolver.substitute_projects(projects));
                }
                for dep in target.depends_on.iter_mut().flatten() {
                    match dep {
                        TargetDependency::Target(dep) => resolver.substitute_target_string(dep),
                        TargetDependency::Config(config) => {
                            if let Some(projects) = &mut config.projects {
                                resolver.substitute_projects(projects);
                            }
                        }
                    }
                }
            }
        }

        self.pending_by_name.clear();
        self.name_history.clear();
    }
}

struct Resolver<'a> {
    manager: &'a ProjectNameInNodePropsManager,
    name_map: &'a IndexMap<String, String>,
    name_by_root: &'a HashMap<String, Option<String>>,
}

impl Resolver<'_> {
    fn substitute_target_string(&self, dep: &mut String) {
        let Some(name_ref) = self.manager.name_ref(dep) else {
            return;
        };
        if let Some(final_name) = self.resolve_final_name(name_ref) {
            *dep = match &name_ref.target_part {
                Some(target_part) => format!("{final_name}:{target_part}"),
                None => final_name,
            };
        }
    }

    fn substitute_projects(&self, projects: &mut StringOrStrings) {
        match projects {
            StringOrStrings::String(name) => self.substitute_name(name),
            StringOrStrings::Strings(names) => {
                names.iter_mut().for_each(|n| self.substitute_name(n))
            }
        }
    }

    fn substitute_name(&self, name: &mut String) {
        if let Some(final_name) = self
            .manager
            .name_ref(name)
            .and_then(|r| self.resolve_final_name(r))
        {
            *name = final_name;
        }
    }

    fn resolve_final_name(&self, name_ref: &NameRef) -> Option<String> {
        if name_ref.kind == NameRefKind::Root {
            return self.name_by_root.get(&name_ref.value).cloned().flatten();
        }
        // An unpromoted forward ref falls back to the written name. TS reads
        // `nameMap[name].name`, which for `constructor` is `Object.name`.
        let current = self
            .name_map
            .get(&name_ref.value)
            .and_then(|root| self.name_by_root.get(root).cloned().flatten());
        Some(current.unwrap_or_else(|| {
            if name_ref.value == "constructor" {
                "Object".into()
            } else {
                name_ref.value.clone()
            }
        }))
    }
}

/// The `[project, target]` a `dependsOn` string names in another project, or
/// `None` for `^target`, an owner target, or a string without a project part.
fn cross_project_parts(
    dep: &str,
    root_map: &IndexMap<String, ProjectConfiguration>,
    owner_root: &str,
    owner_name: Option<&str>,
    name_map: &IndexMap<String, String>,
) -> Result<Option<(String, String)>, NameSubstitutionError> {
    let owner_targets = root_map
        .get(owner_root)
        .and_then(|project| project.targets.as_ref());
    if dep.starts_with('^') || owner_targets.is_some_and(|targets| js_in(targets, dep)) {
        return Ok(None);
    }
    let lookup = ConfigLookup { root_map, name_map };
    let parts = split_target_from_configurations(dep, &lookup, owner_name)?;
    Ok(match parts.split_first() {
        Some((project, rest)) if !rest.is_empty() => Some((project.clone(), rest.join(":"))),
        _ => None,
    })
}

/// `splitTargetFromConfigurations`' view of the name map. Every name-keyed
/// lookup in TS goes through a plain object, so `Object.prototype` keys exist.
struct ConfigLookup<'a> {
    root_map: &'a IndexMap<String, ProjectConfiguration>,
    name_map: &'a IndexMap<String, String>,
}

impl ConfigLookup<'_> {
    fn has(&self, name: &str) -> bool {
        self.name_map
            .get(name)
            .is_some_and(|root| self.root_map.contains_key(root))
            || OBJECT_PROTOTYPE_KEYS.contains(&name)
    }

    fn get_targets(&self, name: &str) -> Option<&IndexMap<String, TargetConfiguration>> {
        self.name_map
            .get(name)
            .and_then(|root| self.root_map.get(root))
            .and_then(|project| project.targets.as_ref())
    }
}

type TargetTuple = Vec<String>;

fn find_all_matching_segments(
    segments: &[String],
    lookup: &ConfigLookup,
    current_project: Option<&str>,
) -> Vec<TargetTuple> {
    let mut matches = Vec::new();

    if let Some(current_project) = current_project.filter(|p| !p.is_empty() && lookup.has(p)) {
        let targets = lookup.get_targets(current_project);
        push_target_matches(current_project, segments, targets, &mut matches);
    }

    for i in 1..=segments.len() {
        let candidate_project = segments[..i].join(":");
        if !lookup.has(&candidate_project) {
            continue;
        }
        let remaining = &segments[i..];
        if remaining.is_empty() {
            matches.push(vec![candidate_project]);
            continue;
        }
        let targets = lookup.get_targets(&candidate_project);
        push_target_matches(&candidate_project, remaining, targets, &mut matches);
    }

    matches
}

/// `targets` of `None` stands for the `{}` TS substitutes for missing targets.
fn push_target_matches(
    project: &str,
    segments: &[String],
    targets: Option<&IndexMap<String, TargetConfiguration>>,
    matches: &mut Vec<TargetTuple>,
) {
    for j in 1..=segments.len() {
        let candidate_target = segments[..j].join(":");
        let target_known = match targets {
            Some(targets) => js_in(targets, &candidate_target),
            None => OBJECT_PROTOTYPE_KEYS.contains(&candidate_target.as_str()),
        };
        if !target_known {
            continue;
        }
        let config_segments = &segments[j..];
        if config_segments.is_empty() {
            matches.push(vec![project.to_string(), candidate_target]);
            continue;
        }
        let candidate_config = config_segments.join(":");
        let configurations = targets
            .and_then(|t| t.get(&candidate_target))
            .and_then(|t| t.configurations.as_ref());
        if configurations.is_some_and(|c| js_in(c, &candidate_config)) {
            matches.push(vec![
                project.to_string(),
                candidate_target,
                candidate_config,
            ]);
        }
    }
}

fn is_higher_precedence(a: &TargetTuple, b: &TargetTuple, current_project: Option<&str>) -> bool {
    let is_bare = |m: &TargetTuple| current_project.is_some_and(|p| !p.is_empty() && m[0] == p);
    if is_bare(a) != is_bare(b) {
        return is_bare(a);
    }
    let len = |m: &TargetTuple, i: usize| m.get(i).map_or(0, |s| utf16_len(s));
    for i in 0..2 {
        if len(a, i) != len(b, i) {
            return len(a, i) > len(b, i);
        }
    }
    len(a, 2) > len(b, 2)
}

fn best_match(matches: &[TargetTuple], current_project: Option<&str>) -> TargetTuple {
    let mut best = &matches[0];
    for candidate in &matches[1..] {
        if is_higher_precedence(candidate, best, current_project) {
            best = candidate;
        }
    }
    best.clone()
}

/// `splitTargetFromConfigurations` with `silent: true`, so it never warns.
fn split_target_from_configurations(
    s: &str,
    lookup: &ConfigLookup,
    current_project: Option<&str>,
) -> Result<TargetTuple, NameSubstitutionError> {
    let segments = split_by_colons(s);
    let matches = find_all_matching_segments(&segments, lookup, current_project);
    if !matches.is_empty() {
        return Ok(best_match(&matches, current_project));
    }

    let has_separating_colon = match s.strip_prefix(':') {
        Some(after_first) => after_first.contains(':'),
        None => s.contains(':'),
    };
    if !has_separating_colon {
        return Ok(vec![s.to_string()]);
    }

    let mut project = segments[0].clone();
    let mut remaining = &segments[1..];
    if project.is_empty() && !remaining.is_empty() {
        let mut absorbed = 1;
        for k in (1..remaining.len()).rev() {
            if lookup.has(&format!(":{}", remaining[..k].join(":"))) {
                absorbed = k;
                break;
            }
        }
        project = format!(":{}", remaining[..absorbed].join(":"));
        remaining = &remaining[absorbed..];
    }

    let configuration = remaining
        .last()
        .ok_or(NameSubstitutionError::UndefinedLength)?;
    let s16: Vec<u16> = s.encode_utf16().collect();
    let rest_len = s16.len().saturating_sub(utf16_len(configuration) + 1);
    let rest = String::from_utf16_lossy(&s16[..rest_len]);
    let rest_matches = find_all_matching_segments(&split_by_colons(&rest), lookup, current_project);
    if !rest_matches.is_empty() {
        let mut best = best_match(&rest_matches, current_project);
        if best.len() == 2 {
            best.push(configuration.clone());
            return Ok(best);
        }
    }

    let valid_target_names: Vec<String> = lookup
        .get_targets(&project)
        .map(|targets| targets.keys().cloned().collect())
        .unwrap_or_default();
    let mut result = vec![project];
    result.extend(group_joint_segments(remaining, &valid_target_names));
    Ok(result)
}

fn group_joint_segments(segments: &[String], valid_target_names: &[String]) -> Vec<String> {
    for end in (1..=segments.len()).rev() {
        let potential_target_name = segments[..end].join(":");
        if valid_target_names.contains(&potential_target_name) {
            let configuration_name = segments[end..].join(":");
            return if configuration_name.is_empty() {
                vec![potential_target_name]
            } else {
                vec![potential_target_name, configuration_name]
            };
        }
    }
    segments.to_vec()
}

fn split_by_colons(s: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        match c {
            ':' => parts.push(std::mem::take(&mut current)),
            '"' => current.extend(chars.by_ref().take_while(|&c| c != '"')),
            _ => current.push(c),
        }
    }
    parts.push(current);
    parts
}

/// `isGlobPattern` from utils/globs.ts.
fn is_glob_pattern(pattern: &str) -> bool {
    pattern
        .chars()
        .any(|c| matches!(c, '*' | '|' | '{' | '}' | '(' | ')' | '['))
}

fn target_mut<'a>(
    root_map: &'a mut IndexMap<String, ProjectConfiguration>,
    root: &str,
    target_name: &str,
) -> Option<&'a mut TargetConfiguration> {
    root_map
        .get_mut(root)?
        .targets
        .as_mut()?
        .get_mut(target_name)
}

/// `key in object` for a plain object.
fn js_in<V>(object: &IndexMap<String, V>, key: &str) -> bool {
    object.contains_key(key) || OBJECT_PROTOTYPE_KEYS.contains(&key)
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Hands `f` the `projects` of an input object, declared or kept among its
/// undeclared keys, since TS resolves `projects` on any input object.
fn with_input_projects(entry: &mut InputEntry, f: impl FnOnce(&mut StringOrStrings)) {
    let InputEntry::Definition(definition) = entry else {
        return;
    };
    let rest = match definition {
        InputDefinition::Input {
            projects: Some(projects),
            ..
        }
        | InputDefinition::Projects { projects, .. } => return f(projects),
        InputDefinition::Input { rest, .. }
        | InputDefinition::Fileset { rest, .. }
        | InputDefinition::Runtime { rest, .. }
        | InputDefinition::Env { rest, .. }
        | InputDefinition::ExternalDependencies { rest, .. }
        | InputDefinition::DependentTasksOutputFiles { rest, .. }
        | InputDefinition::WorkingDirectory { rest, .. }
        | InputDefinition::Json { rest, .. } => rest,
    };
    let Some(value) = rest.get_mut("projects") else {
        return;
    };
    let Ok(mut projects) = from_value::<StringOrStrings>(value) else {
        return;
    };
    f(&mut projects);
    if let Ok(substituted) = to_value(&projects) {
        *value = substituted;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn value(json: &str) -> serde_json::Value {
        serde_json::from_str(json).unwrap()
    }

    fn s(text: &str) -> serde_json::Value {
        serde_json::Value::String(text.into())
    }

    fn dep(target: &str) -> TargetDependency {
        TargetDependency::Target(target.into())
    }

    fn projects(json: &str) -> Vec<ProjectConfiguration> {
        serde_json::from_str(json).unwrap()
    }

    /// Plays `ProjectNodesManager`: owns the root map and the name → root map
    /// the manager reads, and notifies it on every name change.
    #[derive(Default)]
    struct Harness {
        manager: ProjectNameInNodePropsManager,
        root_map: IndexMap<String, ProjectConfiguration>,
        name_map: IndexMap<String, String>,
    }

    impl Harness {
        fn roots(json: &str) -> Vec<String> {
            projects(json).into_iter().map(|p| p.root).collect()
        }

        /// Shallow-merges each project into the root map without naming it.
        /// Fixtures only set `name`, `root` and `targets`.
        fn put(&mut self, json: &str) -> Vec<String> {
            projects(json)
                .into_iter()
                .map(|project| {
                    let root = project.root.clone();
                    let entry =
                        self.root_map
                            .entry(root.clone())
                            .or_insert_with(|| ProjectConfiguration {
                                root: root.clone(),
                                ..Default::default()
                            });
                    if project.name.is_some() {
                        entry.name = project.name;
                    }
                    if project.targets.is_some() {
                        entry.targets = project.targets;
                    }
                    root
                })
                .collect()
        }

        /// The spec's `identifyProjects`, merging into the root map as well.
        fn merge(&mut self, json: &str) -> Vec<String> {
            let roots = self.put(json);
            for root in &roots {
                let Some(name) = self.root_map[root].name.clone() else {
                    continue;
                };
                let previous = self.name_of(root);
                if let Some(previous) = &previous
                    && *previous != name
                {
                    self.name_map.shift_remove(previous);
                }
                self.name_map.insert(name.clone(), root.clone());
                if previous.as_deref() != Some(name.as_str()) {
                    self.manager.identify_project_with_root(root, &name);
                }
            }
            roots
        }

        fn merge_and_register(&mut self, json: &str) {
            let roots = self.merge(json);
            self.register(&roots);
        }

        fn register(&mut self, roots: &[String]) {
            self.manager
                .register_name_refs(roots, &mut self.root_map, &self.name_map)
                .unwrap();
        }

        fn name_of(&self, root: &str) -> Option<String> {
            self.name_map
                .iter()
                .find(|(_, r)| r.as_str() == root)
                .map(|(name, _)| name.clone())
        }

        fn rename(&mut self, root: &str, new_name: &str) {
            if let Some(old) = self.name_of(root) {
                self.name_map.shift_remove(&old);
            }
            self.name_map.insert(new_name.into(), root.into());
            self.root_map
                .entry(root.into())
                .or_insert_with(|| ProjectConfiguration {
                    root: root.into(),
                    ..Default::default()
                })
                .name = Some(new_name.into());
            self.manager.identify_project_with_root(root, new_name);
        }

        fn apply(&mut self) {
            self.manager
                .apply_substitutions(&mut self.root_map, &self.name_map);
        }

        /// The value at a JSON pointer into the serialized project. Objects
        /// compare without regard to key order.
        fn at(&self, root: &str, pointer: &str) -> serde_json::Value {
            serde_json::to_value(&self.root_map[root])
                .unwrap()
                .pointer(pointer)
                .cloned()
                .unwrap_or(serde_json::Value::Null)
        }

        fn targets(&mut self, root: &str) -> &mut IndexMap<String, TargetConfiguration> {
            self.root_map[root].targets.as_mut().unwrap()
        }

        fn depends_on(&mut self, root: &str, target: &str) -> &mut Vec<TargetDependency> {
            self.targets(root)[target].depends_on.as_mut().unwrap()
        }

        fn rename_target(&mut self, root: &str, from: &str, to: &str) {
            let targets = self.targets(root);
            let target = targets.shift_remove(from).unwrap();
            targets.insert(to.into(), target);
        }
    }

    const INPUT_PATH: &str = "/targets/build/inputs/0/projects";
    const DEPENDS_ON_PATH: &str = "/targets/build/dependsOn/0/projects";

    fn input_target(projects: &str) -> String {
        format!(r#"{{"inputs":[{{"input":"default","projects":{projects}}}]}}"#)
    }

    fn depends_on_target(projects: &str) -> String {
        format!(r#"{{"dependsOn":[{{"target":"build","projects":{projects}}}]}}"#)
    }

    // ---- basic functionality ----

    #[test]
    fn handles_empty_plugin_results() {
        let mut h = Harness::default();
        h.register(&[]);
        h.apply();
    }

    // ---- inputs with projects reference ----

    #[test]
    fn substitutes_a_single_project_name_in_inputs_projects() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}},
                {{"name":"project-b","root":"libs/b"}}]"#,
            input_target(r#""project-b""#)
        ));
        h.rename("libs/b", "project-b-renamed");
        h.apply();
        assert_eq!(h.at("libs/a", INPUT_PATH), s("project-b-renamed"));
    }

    #[test]
    fn substitutes_multiple_project_names_in_inputs_projects() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}},
                {{"name":"project-b","root":"libs/b"}},
                {{"name":"project-c","root":"libs/c"}}]"#,
            input_target(r#"["project-b","project-c"]"#)
        ));
        h.rename("libs/b", "new-b");
        h.rename("libs/c", "new-c");
        h.apply();
        assert_eq!(h.at("libs/a", INPUT_PATH), value(r#"["new-b","new-c"]"#));
    }

    #[test]
    fn substitutes_projects_on_any_input_object() {
        for input in [
            r#"{"projects":"project-b"}"#,
            r#"{"fileset":"{projectRoot}/**/*","projects":"project-b"}"#,
            r#"{"env":"CI","projects":"project-b"}"#,
        ] {
            let mut h = Harness::default();
            h.merge_and_register(&format!(
                r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{{"inputs":[{input}]}}}}}},
                    {{"name":"project-b","root":"libs/b"}}]"#
            ));
            h.rename("libs/b", "project-b-renamed");
            h.apply();
            assert_eq!(
                h.at("libs/a", INPUT_PATH),
                s("project-b-renamed"),
                "{input}"
            );
        }
    }

    #[test]
    fn does_not_reintroduce_removed_entries_when_inputs_projects_shrinks() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}}]"#,
            input_target(r#"["project-b","project-c"]"#)
        ));
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}}]"#,
            input_target(r#"["project-b"]"#)
        ));
        h.rename("libs/c", "renamed-c");
        h.apply();
        assert_eq!(h.at("libs/a", INPUT_PATH), value(r#"["project-b"]"#));
    }

    #[test]
    fn does_not_substitute_self_or_dependencies_in_inputs_projects() {
        for keyword in ["self", "dependencies"] {
            let mut h = Harness::default();
            h.merge_and_register(&format!(
                r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}}]"#,
                input_target(&format!(r#""{keyword}""#))
            ));
            h.rename("libs/a", "renamed-a");
            h.apply();
            assert_eq!(h.at("libs/a", INPUT_PATH), s(keyword));
        }
    }

    // ---- dependsOn with projects reference ----

    #[test]
    fn substitutes_a_single_project_name_in_depends_on_projects() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}},
                {{"name":"project-b","root":"libs/b"}}]"#,
            depends_on_target(r#""project-b""#)
        ));
        h.rename("libs/b", "project-b-renamed");
        h.apply();
        assert_eq!(h.at("libs/a", DEPENDS_ON_PATH), s("project-b-renamed"));
    }

    #[test]
    fn substitutes_multiple_project_names_in_depends_on_projects() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}},
                {{"name":"project-b","root":"libs/b"}},
                {{"name":"project-c","root":"libs/c"}}]"#,
            depends_on_target(r#"["project-b","project-c"]"#)
        ));
        h.rename("libs/b", "new-b");
        h.rename("libs/c", "new-c");
        h.apply();
        assert_eq!(
            h.at("libs/a", DEPENDS_ON_PATH),
            value(r#"["new-b","new-c"]"#)
        );
    }

    #[test]
    fn does_not_substitute_keywords_in_depends_on_projects() {
        for keyword in ["*", "self", "dependencies"] {
            let mut h = Harness::default();
            h.merge_and_register(&format!(
                r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}}]"#,
                depends_on_target(&format!(r#""{keyword}""#))
            ));
            h.rename("libs/a", "renamed-a");
            h.apply();
            assert_eq!(h.at("libs/a", DEPENDS_ON_PATH), s(keyword));
        }
    }

    #[test]
    fn does_not_substitute_glob_patterns_in_depends_on_projects_array() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}},
                {{"name":"project-b","root":"libs/b"}}]"#,
            depends_on_target(r#"["lib-*","project-b"]"#)
        ));
        h.rename("libs/b", "new-b");
        h.apply();
        assert_eq!(
            h.at("libs/a", DEPENDS_ON_PATH),
            value(r#"["lib-*","new-b"]"#)
        );
    }

    #[test]
    fn does_not_reintroduce_removed_entries_when_depends_on_projects_shrinks() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}}]"#,
            depends_on_target(r#"["project-b","project-c"]"#)
        ));
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}}]"#,
            depends_on_target(r#"["project-b"]"#)
        ));
        h.rename("libs/c", "renamed-c");
        h.apply();
        assert_eq!(h.at("libs/a", DEPENDS_ON_PATH), value(r#"["project-b"]"#));
    }

    #[test]
    fn substitutes_references_for_targets_expanded_from_glob_keys() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build-*":{}}}}},
                {{"name":"project-b","root":"libs/b"}}]"#,
            depends_on_target(r#""project-b""#)
        ));
        h.rename("libs/b", "renamed-b");
        h.rename_target("libs/a", "build-*", "build-prod");
        h.apply();
        assert_eq!(
            h.at("libs/a", "/targets/build-prod/dependsOn/0/projects"),
            s("renamed-b")
        );
    }

    // ---- dependsOn with string-form target strings ----

    const DEP0: &str = "/targets/build/dependsOn/0";

    #[test]
    fn substitutes_a_project_name_in_a_project_target_string() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"project-a","root":"libs/a","targets":{"build":{"dependsOn":["project-b:compile"]}}},
                {"name":"project-b","root":"libs/b"}]"#,
        );
        h.rename("libs/b", "project-b-renamed");
        h.apply();
        assert_eq!(h.at("libs/a", DEP0), s("project-b-renamed:compile"));
    }

    #[test]
    fn does_not_substitute_caret_or_bare_target_strings() {
        for dep in ["^build", "compile"] {
            let mut h = Harness::default();
            h.merge_and_register(&format!(
                r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{{"dependsOn":["{dep}"]}}}}}}]"#
            ));
            h.rename("libs/a", "renamed-a");
            h.apply();
            assert_eq!(h.at("libs/a", DEP0), s(dep));
        }
    }

    #[test]
    fn handles_mixed_string_and_object_depends_on_entries() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"project-a","root":"libs/a","targets":{"build":{"dependsOn":[
                    "project-b:compile",{"target":"build","projects":"project-c"},"^lint"]}}},
                {"name":"project-b","root":"libs/b"},
                {"name":"project-c","root":"libs/c"}]"#,
        );
        h.rename("libs/b", "new-b");
        h.rename("libs/c", "new-c");
        h.apply();
        assert_eq!(
            h.at("libs/a", "/targets/build/dependsOn"),
            value(r#"["new-b:compile",{"target":"build","projects":"new-c"},"^lint"]"#)
        );
    }

    #[test]
    fn handles_a_project_target_string_from_a_separate_plugin_result() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"project-a","root":"proj-a","targets":{"build":{"dependsOn":["project-b-original:compile"]}}}]"#,
        );
        h.merge_and_register(r#"[{"name":"project-b-original","root":"proj-b"}]"#);
        h.rename("proj-b", "project-b-renamed");
        h.apply();
        assert_eq!(h.at("proj-a", DEP0), s("project-b-renamed:compile"));
    }

    #[test]
    fn handles_quoted_project_names_with_colons() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"@scope:pkg","root":"libs/scoped","targets":{"build":{}}},
                {"name":"project-a","root":"libs/a","targets":{"build":{"dependsOn":["\"@scope:pkg\":build"]}}}]"#,
        );
        h.rename("libs/scoped", "new-pkg");
        h.apply();
        assert_eq!(h.at("libs/a", DEP0), s("new-pkg:build"));
    }

    #[test]
    fn handles_a_final_name_with_colons() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"project-a","root":"libs/a","targets":{"build":{"dependsOn":["project-b:compile"]}}},
                {"name":"project-b","root":"libs/b","targets":{"compile":{}}}]"#,
        );
        h.rename("libs/b", "@scope:new-b");
        h.apply();
        assert_eq!(h.at("libs/a", DEP0), s("@scope:new-b:compile"));
    }

    #[test]
    fn disambiguates_colon_strings_using_known_projects() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"a:b","root":"libs/ab","targets":{"c":{}}},
                {"name":"project-a","root":"libs/a","targets":{"build":{"dependsOn":["a:b:c"]}}}]"#,
        );
        h.rename("libs/ab", "new-ab");
        h.apply();
        assert_eq!(h.at("libs/a", DEP0), s("new-ab:c"));
    }

    #[test]
    fn substitutes_a_colon_leading_project_name() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":":pkg","root":"libs/pkg"},
                {"name":"project-a","root":"libs/a","targets":{"build":{"dependsOn":[":pkg:compile"]}}}]"#,
        );
        h.rename("libs/pkg", "renamed-pkg");
        h.apply();
        assert_eq!(h.at("libs/a", DEP0), s("renamed-pkg:compile"));
    }

    #[test]
    fn substitutes_for_targets_expanded_from_glob_keys_with_string_depends_on() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"project-b","root":"libs/b","targets":{"compile":{}}},
                {"name":"project-a","root":"libs/a","targets":{"build-*":{"dependsOn":["project-b:compile"]}}}]"#,
        );
        h.rename("libs/b", "renamed-b");
        h.rename_target("libs/a", "build-*", "build-prod");
        h.apply();
        assert_eq!(
            h.at("libs/a", "/targets/build-prod/dependsOn/0"),
            s("renamed-b:compile")
        );
    }

    // ---- multiple plugin calls ----

    #[test]
    fn resolves_a_forward_ref_to_a_project_renamed_later() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a-original","root":"proj-a","targets":{{"build":{}}}}}]"#,
            depends_on_target(r#""project-b-original""#)
        ));
        h.merge_and_register(r#"[{"name":"project-b-original","root":"proj-b"}]"#);
        h.rename("proj-b", "project-b-renamed");
        h.apply();
        assert_eq!(h.at("proj-a", DEPENDS_ON_PATH), s("project-b-renamed"));
    }

    #[test]
    fn handles_registrations_from_multiple_plugin_calls() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}},
                {{"name":"project-b","root":"libs/b"}}]"#,
            input_target(r#""project-b""#)
        ));
        h.merge_and_register(&format!(
            r#"[{{"name":"project-c","root":"libs/c","targets":{{"test":{}}}}},
                {{"name":"project-d","root":"libs/d"}}]"#,
            input_target(r#""project-d""#)
        ));
        h.rename("libs/b", "renamed-b");
        h.rename("libs/d", "renamed-d");
        h.apply();
        assert_eq!(h.at("libs/a", INPUT_PATH), s("renamed-b"));
        assert_eq!(
            h.at("libs/c", "/targets/test/inputs/0/projects"),
            s("renamed-d")
        );
    }

    #[test]
    fn handles_cross_plugin_references_through_merged_configurations() {
        let mut h = Harness::default();
        h.merge_and_register(r#"[{"name":"project-b","root":"libs/b"}]"#);
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}}]"#,
            input_target(r#""project-b""#)
        ));
        h.rename("libs/b", "renamed-b");
        h.apply();
        assert_eq!(h.at("libs/a", INPUT_PATH), s("renamed-b"));
    }

    #[test]
    fn handles_sequential_registrations_with_overlapping_projects() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}},
                {{"name":"shared-lib","root":"libs/shared"}}]"#,
            input_target(r#""shared-lib""#)
        ));
        h.merge_and_register(&format!(
            r#"[{{"name":"project-b","root":"libs/b","targets":{{"test":{}}}}}]"#,
            depends_on_target(r#""shared-lib""#)
        ));
        h.rename("libs/shared", "renamed-shared");
        h.apply();
        assert_eq!(h.at("libs/a", INPUT_PATH), s("renamed-shared"));
        assert_eq!(
            h.at("libs/b", "/targets/test/dependsOn/0/projects"),
            s("renamed-shared")
        );
    }

    // ---- complex scenarios ----

    #[test]
    fn handles_multiple_targets_with_various_reference_types() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{
                    "build":{{
                        "inputs":[{{"input":"default","projects":"project-b"}},
                                  {{"input":"default","projects":["project-c","project-d"]}}],
                        "dependsOn":[{{"target":"build","projects":"project-b"}},
                                     {{"target":"compile","projects":["project-c","project-d"]}}]
                    }},
                    "test":{},
                    "lint":{}
                }}}},
                {{"name":"project-b","root":"libs/b"}},
                {{"name":"project-c","root":"libs/c"}},
                {{"name":"project-d","root":"libs/d"}}]"#,
            input_target(r#""project-b""#),
            depends_on_target(r#""project-c""#)
        ));
        h.rename("libs/b", "new-b");
        h.rename("libs/c", "new-c");
        h.rename("libs/d", "new-d");
        h.apply();
        assert_eq!(
            h.at("libs/a", "/targets"),
            value(
                r#"{
                    "build":{
                        "inputs":[{"input":"default","projects":"new-b"},
                                  {"input":"default","projects":["new-c","new-d"]}],
                        "dependsOn":[{"target":"build","projects":"new-b"},
                                     {"target":"compile","projects":["new-c","new-d"]}]
                    },
                    "test":{"inputs":[{"input":"default","projects":"new-b"}]},
                    "lint":{"dependsOn":[{"target":"build","projects":"new-c"}]}
                }"#
            )
        );
    }

    #[test]
    fn handles_a_project_renamed_multiple_times() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}},
                {{"name":"project-b-original","root":"libs/b"}}]"#,
            input_target(r#""project-b-original""#)
        ));
        h.merge_and_register(&format!(
            r#"[{{"name":"project-b-intermediate","root":"libs/b"}},
                {{"name":"project-c","root":"libs/c","targets":{{"build":{}}}}}]"#,
            input_target(r#""project-b-intermediate""#)
        ));
        h.rename("libs/b", "project-b-intermediate");
        h.rename("libs/b", "project-b-final");
        h.apply();
        assert_eq!(h.at("libs/a", INPUT_PATH), s("project-b-final"));
        assert_eq!(h.at("libs/c", INPUT_PATH), s("project-b-final"));
    }

    #[test]
    fn handles_circular_references() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}},
                {{"name":"project-b","root":"libs/b","targets":{{"build":{}}}}}]"#,
            input_target(r#""project-b""#),
            input_target(r#""project-a""#)
        ));
        h.rename("libs/a", "renamed-a");
        h.rename("libs/b", "renamed-b");
        h.apply();
        assert_eq!(h.at("libs/a", INPUT_PATH), s("renamed-b"));
        assert_eq!(h.at("libs/b", INPUT_PATH), s("renamed-a"));
    }

    #[test]
    fn handles_a_large_number_of_projects_and_references() {
        let count = 50;
        let projects: Vec<String> = (0..count)
            .map(|i| {
                format!(
                    r#"{{"name":"project-{i}","root":"libs/project-{i}","targets":{{"build":{}}}}}"#,
                    input_target(&format!(r#""project-{}""#, (i + 1) % count))
                )
            })
            .collect();
        let mut h = Harness::default();
        h.merge_and_register(&format!("[{}]", projects.join(",")));
        for i in 0..count {
            h.rename(&format!("libs/project-{i}"), &format!("renamed-{i}"));
        }
        h.apply();
        for i in 0..count {
            assert_eq!(
                h.at(&format!("libs/project-{i}"), INPUT_PATH),
                s(&format!("renamed-{}", (i + 1) % count))
            );
        }
    }

    #[test]
    fn only_substitutes_renamed_roots() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{},"test":{}}}}},
                {{"name":"project-b","root":"libs/b"}},
                {{"name":"project-c","root":"libs/c"}}]"#,
            input_target(r#""project-b""#),
            input_target(r#""project-c""#)
        ));
        h.rename("libs/b", "renamed-b");
        h.apply();
        assert_eq!(h.at("libs/a", INPUT_PATH), s("renamed-b"));
        assert_eq!(
            h.at("libs/a", "/targets/test/inputs/0/projects"),
            s("project-c")
        );
    }

    // ---- edge cases ----

    #[test]
    fn handles_projects_without_targets_or_references() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"project-a","root":"libs/a"},
                {"name":"project-x","root":"libs/x","targets":{"build":{
                    "executor":"nx:run-commands","options":{"command":"echo hello"}}}}]"#,
        );
        h.rename("libs/a", "renamed-a");
        h.rename("libs/x", "renamed-x");
        h.apply();
        assert_eq!(
            h.at("libs/x", "/targets"),
            value(r#"{"build":{"executor":"nx:run-commands","options":{"command":"echo hello"}}}"#)
        );
    }

    #[test]
    fn ignores_malformed_target_entries_during_registration() {
        // The typed model rejects a `null` target, so only the valid one reaches the manager.
        let malformed = format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":null,"test":{}}}}}]"#,
            input_target(r#""project-b""#)
        );
        assert!(serde_json::from_str::<Vec<ProjectConfiguration>>(&malformed).is_err());

        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"test":{}}}}},
                {{"name":"project-b","root":"libs/b"}}]"#,
            input_target(r#""project-b""#)
        ));
        h.rename("libs/b", "renamed-b");
        h.apply();
        assert_eq!(
            h.at("libs/a", "/targets/test/inputs/0/projects"),
            s("renamed-b")
        );
    }

    #[test]
    fn handles_inputs_with_non_projects_entries() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"project-a","root":"libs/a","targets":{"build":{"inputs":[
                    "default","{workspaceRoot}/.eslintrc.json",{"externalDependencies":["eslint"]},
                    {"input":"default","projects":"project-b"}]}}},
                {"name":"project-b","root":"libs/b"}]"#,
        );
        h.rename("libs/b", "renamed-b");
        h.apply();
        assert_eq!(
            h.at("libs/a", "/targets/build/inputs"),
            value(
                r#"["default","{workspaceRoot}/.eslintrc.json",{"externalDependencies":["eslint"]},
                    {"input":"default","projects":"renamed-b"}]"#
            )
        );
    }

    #[test]
    fn handles_depends_on_with_non_object_entries() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"project-a","root":"libs/a","targets":{"build":{"dependsOn":[
                    "^build",{"target":"compile","projects":"project-b"}]}}},
                {"name":"project-b","root":"libs/b"}]"#,
        );
        h.rename("libs/b", "renamed-b");
        h.apply();
        assert_eq!(
            h.at("libs/a", "/targets/build/dependsOn"),
            value(r#"["^build",{"target":"compile","projects":"renamed-b"}]"#)
        );
    }

    #[test]
    fn handles_depends_on_without_projects_property() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"project-a","root":"libs/a","targets":{"build":{"dependsOn":[{"target":"build"}]}}}]"#,
        );
        h.rename("libs/a", "renamed-a");
        h.apply();
        assert_eq!(h.at("libs/a", DEP0), value(r#"{"target":"build"}"#));
    }

    #[test]
    fn leaves_a_reference_to_a_non_existent_project_unchanged() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}}]"#,
            input_target(r#""non-existent""#)
        ));
        h.apply();
        assert_eq!(h.at("libs/a", INPUT_PATH), s("non-existent"));
    }

    #[test]
    fn handles_empty_arrays_in_projects_references() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"project-a","root":"libs/a","targets":{"build":{
                    "inputs":[{"input":"default","projects":[]}],
                    "dependsOn":[{"target":"build","projects":[]}]}}}]"#,
        );
        h.rename("libs/a", "renamed-a");
        h.apply();
        assert_eq!(h.at("libs/a", INPUT_PATH), value("[]"));
        assert_eq!(h.at("libs/a", DEPENDS_ON_PATH), value("[]"));
    }

    // ---- integration with merged configurations ----

    #[test]
    fn finds_projects_merged_by_an_earlier_plugin() {
        let mut h = Harness::default();
        h.merge_and_register(r#"[{"name":"existing-project","root":"libs/existing"}]"#);
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}}]"#,
            input_target(r#""existing-project""#)
        ));
        h.rename("libs/existing", "renamed-existing");
        h.apply();
        assert_eq!(h.at("libs/a", INPUT_PATH), s("renamed-existing"));
    }

    #[test]
    fn prefers_the_identified_project_over_another_with_the_same_name() {
        let mut h = Harness::default();
        h.merge_and_register(&format!(
            r#"[{{"name":"project-a","root":"libs/a","targets":{{"build":{}}}}},
                {{"name":"project-b","root":"libs/b-new"}}]"#,
            input_target(r#""project-b""#)
        ));
        h.rename("libs/b-new", "renamed-b");
        h.put(r#"[{"name":"project-b","root":"libs/b-old"}]"#);
        h.apply();
        assert_eq!(h.at("libs/a", INPUT_PATH), s("renamed-b"));
    }

    // ---- rename with new project reusing old name ----

    fn rename_and_reuse(c_build_target: &str, extra: &str) -> Harness {
        let mut h = Harness::default();
        h.merge_and_register(r#"[{"name":"A","root":"libs/a"}]"#);
        h.merge_and_register(&format!(
            r#"[{{"name":"B","root":"libs/a"}},
                {{"name":"A","root":"libs/new-a"}},
                {extra}
                {{"name":"C","root":"libs/c","targets":{{"build":{c_build_target}}}}}]"#
        ));
        h.rename("libs/a", "B");
        h.apply();
        h
    }

    #[test]
    fn does_not_redirect_depends_on_to_a_renamed_project_whose_old_name_was_reused() {
        let h = rename_and_reuse(&depends_on_target(r#""A""#), "");
        assert_eq!(h.at("libs/c", DEPENDS_ON_PATH), s("A"));
    }

    #[test]
    fn does_not_redirect_inputs_to_a_renamed_project_whose_old_name_was_reused() {
        let h = rename_and_reuse(&input_target(r#""A""#), "");
        assert_eq!(h.at("libs/c", INPUT_PATH), s("A"));
    }

    #[test]
    fn does_not_redirect_array_inputs_to_a_renamed_project_whose_old_name_was_reused() {
        let h = rename_and_reuse(
            &input_target(r#"["A","other"]"#),
            r#"{"name":"other","root":"libs/other"},"#,
        );
        assert_eq!(h.at("libs/c", INPUT_PATH), value(r#"["A","other"]"#));
    }

    // ---- same-project colon target names in dependsOn ----

    #[test]
    fn does_not_substitute_a_depends_on_string_naming_an_owner_target() {
        let mut h = Harness::default();
        h.merge_and_register(r#"[{"name":"nx","root":"root-dir"}]"#);
        h.merge_and_register(
            r#"[{"name":"nx","root":"packages/nx"},
                {"name":"devkit","root":"packages/devkit","targets":{
                    "nx:echo":{"command":"echo 'Hello'"},
                    "parent":{"dependsOn":["nx:echo"]}}}]"#,
        );
        h.rename("root-dir", "@nx/nx-source");
        h.apply();
        assert_eq!(
            h.at("packages/devkit", "/targets/parent/dependsOn/0"),
            s("nx:echo")
        );
    }

    #[test]
    fn substitutes_colon_prefixed_cross_project_strings_when_a_later_plugin_renames_all() {
        let plugin1 = r#"[
            {"name":":apps:ovm-compactor","root":"apps/ovm-compactor","targets":{
                "compileTestJava":{},"testClasses":{},"classes":{},"compileJava":{},
                "test":{"dependsOn":[
                    ":apps:ovm-compactor:compileTestJava",":apps:ovm-compactor:testClasses",
                    ":apps:ovm-compactor:classes",":apps:ovm-compactor:compileJava",
                    ":libs:java:kafka-stream:jar",":libs:java:split-client:jar"]}}},
            {"name":":libs:java:kafka-stream","root":"libs/java/kafka-stream","targets":{"jar":{}}},
            {"name":":libs:java:split-client","root":"libs/java/split-client","targets":{"jar":{}}}]"#;
        let mut h = Harness::default();
        let roots = h.put(plugin1);
        h.rename("apps/ovm-compactor", ":apps:ovm-compactor");
        h.rename("libs/java/kafka-stream", ":libs:java:kafka-stream");
        h.rename("libs/java/split-client", ":libs:java:split-client");
        h.register(&roots);

        h.rename("apps/ovm-compactor", "ovm-compactor");
        h.rename("libs/java/kafka-stream", "kafka-stream");
        h.rename("libs/java/split-client", "split-client");
        h.register(&Harness::roots(
            r#"[{"root":"apps/ovm-compactor"},{"root":"libs/java/kafka-stream"},{"root":"libs/java/split-client"}]"#,
        ));
        h.apply();

        assert_eq!(
            h.at("apps/ovm-compactor", "/targets/test/dependsOn"),
            value(
                r#"["ovm-compactor:compileTestJava","ovm-compactor:testClasses",
                    "ovm-compactor:classes","ovm-compactor:compileJava",
                    "kafka-stream:jar","split-client:jar"]"#
            )
        );
    }

    #[test]
    fn still_substitutes_genuine_cross_project_references() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"project-a","root":"libs/a","targets":{"build":{"dependsOn":["project-b:compile"]}}},
                {"name":"project-b","root":"libs/b","targets":{"compile":{}}}]"#,
        );
        h.rename("libs/b", "renamed-b");
        h.apply();
        assert_eq!(h.at("libs/a", DEP0), s("renamed-b:compile"));
    }

    // ---- spread tokens in arrays with cross-project references ----

    const DEPENDS_ON: &str = "/targets/build/dependsOn";

    #[test]
    fn substitutes_a_reference_after_an_expanded_spread() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"project-a","root":"libs/a","targets":{"build":{"dependsOn":["^build","^test"]}}}]"#,
        );
        h.merge_and_register(
            r#"[{"name":"project-a","root":"libs/a","targets":{"build":{
                    "dependsOn":["...",{"target":"build","projects":"project-b"}]}}},
                {"name":"project-b","root":"libs/b"}]"#,
        );
        h.rename("libs/b", "project-b-renamed");

        let reference = h.depends_on("libs/a", "build")[1].clone();
        *h.depends_on("libs/a", "build") = vec![dep("^build"), dep("^test"), reference];
        h.apply();

        assert_eq!(
            h.at("libs/a", DEPENDS_ON),
            value(r#"["^build","^test",{"target":"build","projects":"project-b-renamed"}]"#)
        );
    }

    #[test]
    fn resolves_a_string_sentinel_a_later_spread_merge_copied_into_a_fresh_array() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"project-a","root":"libs/a","targets":{"build":{"dependsOn":["project-b:build"]}}},
                {"name":"project-b","root":"libs/b"}]"#,
        );
        let sentinel = h.depends_on("libs/a", "build")[0].clone();
        let TargetDependency::Target(marker) = &sentinel else {
            panic!("expected a marker string");
        };
        assert!(h.manager.is_root_ref(marker));

        *h.depends_on("libs/a", "build") = vec![sentinel, dep("^build")];
        h.register(&["libs/a".to_string()]);
        h.rename("libs/b", "renamed-b");
        h.apply();

        assert_eq!(
            h.at("libs/a", DEPENDS_ON),
            value(r#"["renamed-b:build","^build"]"#)
        );
    }

    #[test]
    fn replaces_every_copy_of_a_sentinel() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"project-a","root":"libs/a","targets":{"build":{"dependsOn":["project-b:build"]}}},
                {"name":"project-b","root":"libs/b"}]"#,
        );
        let sentinel = h.depends_on("libs/a", "build")[0].clone();
        *h.depends_on("libs/a", "build") = vec![sentinel.clone(), sentinel];
        h.register(&["libs/a".to_string()]);
        h.rename("libs/b", "renamed-b");
        h.apply();

        assert_eq!(
            h.at("libs/a", DEPENDS_ON),
            value(r#"["renamed-b:build","renamed-b:build"]"#)
        );
    }

    #[test]
    fn resolves_sentinels_copied_into_arrays_that_are_never_re_registered() {
        let mut h = Harness::default();
        h.merge_and_register(
            r#"[{"name":"project-a","root":"libs/a","targets":{"e2e-ci--**/**":{"dependsOn":["project-b:build"]}}},
                {"name":"project-b","root":"libs/b"}]"#,
        );
        let sentinel = h.depends_on("libs/a", "e2e-ci--**/**")[0].clone();
        h.targets("libs/a").insert(
            "e2e-ci--src/a.test.ts".into(),
            TargetConfiguration {
                depends_on: Some(vec![sentinel]),
                ..Default::default()
            },
        );
        h.apply();

        assert_eq!(
            h.at("libs/a", "/targets/e2e-ci--src~1a.test.ts/dependsOn/0"),
            s("project-b:build")
        );
        assert_eq!(
            h.at("libs/a", "/targets/e2e-ci--**~1**/dependsOn/0"),
            s("project-b:build")
        );
    }

    // ---- refs registered after a rename (name history) ----

    #[test]
    fn binds_a_ref_to_a_stale_name_through_the_name_history() {
        let mut h = Harness::default();
        h.merge(r#"[{"name":"b-old","root":"libs/b","targets":{"build":{}}}]"#);
        h.rename("libs/b", "b-new");
        h.merge_and_register(
            r#"[{"name":"project-a","root":"libs/a","targets":{"test":{"dependsOn":["b-old:build"]}}}]"#,
        );
        h.apply();
        assert_eq!(
            h.at("libs/a", "/targets/test/dependsOn"),
            value(r#"["b-new:build"]"#)
        );
    }

    // ---- split-target quirks the TS throws on ----

    #[test]
    fn a_fully_quoted_colon_string_fails_like_ts() {
        let mut h = Harness::default();
        h.merge(r#"[{"name":"project-a","root":"libs/a","targets":{"build":{"dependsOn":["\"x:y\""]}}}]"#);
        let error = h
            .manager
            .register_name_refs(["libs/a"], &mut h.root_map, &h.name_map)
            .unwrap_err();
        assert_eq!(
            error.to_string(),
            "Cannot read properties of undefined (reading 'length')"
        );
    }

    #[test]
    fn string_configurations_are_rejected_by_the_typed_model() {
        // TS throws "Cannot use 'in' operator to search for 'x' in prod" while
        // registering; the typed model rejects string `configurations` first.
        assert!(
            serde_json::from_str::<Vec<ProjectConfiguration>>(
                r#"[{"name":"b","root":"libs/b","targets":{"build":{"configurations":"prod"}}}]"#,
            )
            .is_err()
        );
    }
}
