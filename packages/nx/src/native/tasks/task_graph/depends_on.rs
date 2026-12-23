//! A target's `dependsOn`, normalized as `tasks-runner/utils.ts` does: syntax
//! sugar, project patterns and wildcard targets.

use std::collections::HashMap;
use std::rc::Rc;

use indexmap::IndexSet;

use nx_js_value::{JsObject, JsValue};

use super::Context;
use super::split_target::split_target;
use crate::native::utils::{find_matching_projects_like_js, is_glob_pattern};

pub(super) struct Warning {
    pub title: String,
    pub body: String,
}

/// Whose tasks a `dependsOn` entry names
pub(super) enum Scope {
    Projects(Rc<[usize]>),
    /// The projects the task's project depends on
    Dependencies,
}

pub(super) struct DepConfig {
    pub target: String,
    /// `target` among the names the planner has seen
    pub target_id: usize,
    pub scope: Scope,
    pub params_forward: bool,
    pub options_forward: bool,
    pub wait_for_ready: bool,
    pub inputs_off: bool,
}

pub(super) struct PlanEntry {
    pub configs: Vec<DepConfig>,
    /// Set when the entry names a task that does not exist
    pub warning: Option<Warning>,
}

/// One target's `dependsOn` entries, in order. An entry JS would throw on
/// fails when the walk reaches it, after the entries before it.
pub(super) struct Plan {
    pub entries: Vec<Result<PlanEntry, String>>,
}

/// Builds each target's plan once: a placeholder task reads the plan of the
/// task that created it.
pub(super) struct Planner<'a> {
    cx: &'a Context<'a>,
    plans: HashMap<(usize, usize), Rc<Plan>>,
    matching_projects: HashMap<Vec<String>, Rc<[usize]>>,
    matching_targets: HashMap<String, Option<Rc<[String]>>>,
    target_names: IndexSet<String>,
    /// Target patterns the request did not say the matches of
    pub unknown_patterns: IndexSet<String>,
}

enum Projects<'e> {
    Absent,
    Patterns(Vec<&'e str>),
}

impl<'a> Planner<'a> {
    pub fn new(cx: &'a Context<'a>) -> Self {
        Self {
            cx,
            plans: HashMap::new(),
            matching_projects: HashMap::new(),
            matching_targets: HashMap::new(),
            target_names: IndexSet::new(),
            unknown_patterns: IndexSet::new(),
        }
    }

    /// A number for the target name, so the walk compares numbers
    pub fn target_id(&mut self, name: &str) -> usize {
        match self.target_names.get_index_of(name) {
            Some(id) => id,
            None => self.target_names.insert_full(name.to_string()).0,
        }
    }

    pub fn target_name(&self, id: usize) -> &str {
        &self.target_names[id]
    }

    pub fn plan(&mut self, project: usize, target: usize) -> Result<Rc<Plan>, String> {
        if let Some(plan) = self.plans.get(&(project, target)) {
            return Ok(Rc::clone(plan));
        }
        let cx = self.cx;
        let (project_name, node) = cx.project(project);
        let (target_name, config) = node
            .targets
            .get_index(target)
            .expect("a task's target is one of its project's");
        let task = format!("{project_name}:{target_name}");
        let own = match config.depends_on.as_deref() {
            Some(json) => serde_json::from_str::<JsValue>(json).map_err(|e| e.to_string())?,
            None => JsValue::Null,
        };
        let entries = match (&own, cx.extra.get(target_name.as_str())) {
            (JsValue::Array(entries), _) => entries.as_slice(),
            (JsValue::Null, Some(JsValue::Array(entries))) => entries.as_slice(),
            (JsValue::Null, None | Some(JsValue::Null)) => &[],
            _ => return Err(format!("The dependsOn of {task} is not an array")),
        };
        let entries = entries
            .iter()
            .map(|entry| self.entry(project, &task, entry))
            .collect();
        let plan = Rc::new(Plan { entries });
        self.plans.insert((project, target), Rc::clone(&plan));
        Ok(plan)
    }

    fn entry(&mut self, project: usize, task: &str, entry: &JsValue) -> Result<PlanEntry, String> {
        let cx = self.cx;
        let (current_project, _) = cx.project(project);
        let no_target = || format!("A dependsOn entry of {task} has no target");

        let mut config = DepConfig {
            target: String::new(),
            target_id: 0,
            scope: Scope::Dependencies,
            params_forward: false,
            options_forward: false,
            wait_for_ready: false,
            inputs_off: false,
        };
        let mut dependencies = false;
        let mut sugar_project = None;
        let projects = match entry {
            JsValue::String(s) => match s.strip_prefix('^') {
                Some(target) => {
                    config.target = target.to_string();
                    dependencies = true;
                    Projects::Absent
                }
                None => {
                    let mut split = split_target(cx, s, current_project)?;
                    if split.len() == 1 {
                        config.target = split.remove(0);
                    } else if cx.graph.nodes.contains_key(&split[0]) {
                        config.target = split[1..].join(":");
                        sugar_project = Some(split.remove(0));
                    } else {
                        config.target = s.clone();
                    }
                    Projects::Absent
                }
            },
            JsValue::Object(object) => {
                let is = |key: &str, value: &str| nx_js_value::is(object.get(key), value);
                config.target = match object.get("target") {
                    Some(JsValue::String(target)) => target.clone(),
                    _ => return Err(no_target()),
                };
                dependencies = object.get("dependencies").is_some_and(JsValue::truthy);
                config.params_forward = is("params", "forward");
                config.options_forward = is("options", "forward");
                config.wait_for_ready = is("waitFor", "ready");
                config.inputs_off = matches!(object.get("inputs"), Some(JsValue::Bool(false)));
                self.projects_of(current_project, object, entry)?
            }
            _ => return Err(no_target()),
        };

        config.scope = match (&sugar_project, projects) {
            (Some(project), _) => Scope::Projects(self.matching_projects(&[project.as_str()])?),
            (None, Projects::Patterns(patterns)) => {
                Scope::Projects(self.matching_projects(&patterns)?)
            }
            (None, Projects::Absent) if !dependencies => Scope::Projects(Rc::from([project])),
            (None, Projects::Absent) => Scope::Dependencies,
        };

        let names_projects = match entry {
            JsValue::String(s) => sugar_project
                .as_ref()
                .is_some_and(|project| s.starts_with(&format!("{project}:"))),
            JsValue::Object(object) => object.contains("projects"),
            _ => false,
        };
        let has_colon = config.target.contains(':');
        let mut configs = self.expand_wildcard_target(config);
        for config in &mut configs {
            config.target_id = self.target_id(&config.target);
        }
        let misconfigured = if names_projects {
            !configs.iter().any(|config| match &config.scope {
                Scope::Projects(projects) => projects
                    .iter()
                    .any(|p| cx.project(*p).1.targets.contains_key(&config.target)),
                Scope::Dependencies => false,
            })
        } else {
            !dependencies
                && has_colon
                && !configs
                    .iter()
                    .any(|c| cx.all_target_names().contains(c.target.as_str()))
        };
        let warning = misconfigured.then(|| Warning {
            title: format!("`dependsOn` is misconfigured for {task}"),
            body: match entry {
                JsValue::String(entry) => format!("\"{entry}\" does not match any task."),
                entry => format!("{} does not match any task.", entry.stringify()),
            },
        });
        Ok(PlanEntry { configs, warning })
    }

    fn projects_of<'e>(
        &self,
        current_project: &str,
        object: &'e JsObject<JsValue>,
        entry: &JsValue,
    ) -> Result<Projects<'e>, String> {
        Ok(match object.get("projects") {
            Some(JsValue::String(projects))
                if matches!(projects.as_str(), "self" | "dependencies")
                    && !self.cx.graph.nodes.contains_key(projects) =>
            {
                return Err(format!(
                    "{current_project} has a dependsOn entry using projects: '{projects}', which is no longer supported: {}\nPlease run \"nx repair\" to repair your configuration",
                    entry.stringify()
                ));
            }
            Some(JsValue::Array(patterns)) => Projects::Patterns(
                patterns
                    .iter()
                    .map(|pattern| {
                        pattern.as_str().ok_or_else(|| {
                            format!(
                                "{current_project} has a dependsOn entry whose projects are not strings: {}",
                                entry.stringify()
                            )
                        })
                    })
                    .collect::<Result<_, _>>()?,
            ),
            Some(JsValue::String(pattern)) => Projects::Patterns(vec![pattern]),
            Some(projects) if projects.truthy() => {
                return Err(format!(
                    "{current_project} has a dependsOn entry whose projects are neither a string nor an array: {}",
                    entry.stringify()
                ));
            }
            _ => Projects::Absent,
        })
    }

    fn matching_projects(&mut self, patterns: &[&str]) -> Result<Rc<[usize]>, String> {
        let key: Vec<String> = patterns.iter().map(|p| p.to_string()).collect();
        if let Some(matched) = self.matching_projects.get(&key) {
            return Ok(Rc::clone(matched));
        }
        let nodes = &self.cx.graph.nodes;
        let matched: Rc<[usize]> = find_matching_projects_like_js(patterns, self.cx.graph)
            .map_err(|e| e.to_string())?
            .into_iter()
            .filter_map(|name| nodes.get_index_of(name))
            .collect();
        self.matching_projects.insert(key, Rc::clone(&matched));
        Ok(matched)
    }

    /// `expandWildcardTargetConfiguration`
    fn expand_wildcard_target(&mut self, config: DepConfig) -> Vec<DepConfig> {
        if !is_glob_pattern(&config.target) {
            return vec![config];
        }
        let cx = self.cx;
        let matching = match cx.target_patterns.get(&config.target) {
            Some(matching) => Some(Rc::from(matching.as_slice())),
            None => self
                .matching_targets
                .entry(config.target.clone())
                .or_insert_with(|| matching_targets(&config.target, cx.all_target_names()))
                .clone(),
        };
        let Some(matching) = matching else {
            self.unknown_patterns.insert(config.target);
            return vec![];
        };
        matching
            .iter()
            .map(|target| DepConfig {
                target: target.clone(),
                scope: match &config.scope {
                    Scope::Projects(projects) => Scope::Projects(Rc::clone(projects)),
                    Scope::Dependencies => Scope::Dependencies,
                },
                ..config
            })
            .collect()
    }
}

/// The targets a pattern expands to, where Rust can match as minimatch does:
/// a pattern of plain text and single `*`s, without `/`. `None` leaves the
/// pattern to JS.
fn matching_targets(pattern: &str, names: &IndexSet<&str>) -> Option<Rc<[String]>> {
    let special = ['\\', '/', '?', '[', ']', '{', '}', '(', ')', '|'];
    if pattern.contains(special) || pattern.contains("**") || pattern.starts_with(['!', '#']) {
        return None;
    }
    let mut matching = vec![];
    for name in names {
        // minimatch reads `\` as a separator on Windows only
        if name.contains('\\') {
            return None;
        }
        if matches_star_pattern(pattern, name) {
            matching.push(name.to_string());
        }
    }
    // A pattern that matches nothing is the target it spells, when there is one
    if matching.is_empty() && names.contains(pattern) {
        matching.push(pattern.to_string());
    }
    Some(matching.into())
}

fn matches_star_pattern(pattern: &str, name: &str) -> bool {
    // A trailing slash is not part of the name, and `*` does not cross any other
    let name = name.trim_end_matches('/');
    if name.is_empty() || name.contains('/') || name == "." || name == ".." {
        return false;
    }
    // A leading `*` does not match a hidden name
    if pattern.starts_with('*') && name.starts_with('.') {
        return false;
    }
    let mut parts = pattern.split('*');
    let first = parts.next().unwrap_or_default();
    let Some(mut rest) = name.strip_prefix(first) else {
        return false;
    };
    let mut parts = parts.peekable();
    while let Some(part) = parts.next() {
        if parts.peek().is_none() {
            return rest.ends_with(part);
        }
        match rest.find(part) {
            Some(at) => rest = &rest[at + part.len()..],
            None => return false,
        }
    }
    rest.is_empty()
}
