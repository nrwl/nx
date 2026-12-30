//! `ProcessTasks` of `tasks-runner/create-task-graph.ts`: start from the tasks
//! asked for and follow each one's `dependsOn`. Tasks and edges come out in the
//! order JS creates them, which decides the roots and scheduler ties.

use std::cell::Cell;
use std::rc::Rc;
use std::sync::Arc;

use hashbrown::HashMap;
use indexmap::IndexMap;
use nx_js_value::{JsObject, JsValue, assign};

use super::depends_on::{DepConfig, Plan, Planner, Scope, Warning};
use super::{Context, PLACEHOLDER_SUFFIX};

/// A task, or a placeholder for one a project does not have. A placeholder
/// keeps the target of the task that created it.
pub(super) struct Node {
    pub id: String,
    pub project: usize,
    pub target: usize,
    pub configuration: Option<String>,
    pub continuous: bool,
    /// The overrides the task was created with; `None` for a placeholder
    pub overrides: Option<Arc<JsValue>>,
    /// How many tasks were created before this one
    pub created: usize,
}

impl Node {
    pub fn is_placeholder(&self) -> bool {
        self.overrides.is_none()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Edge {
    pub to: usize,
    pub wait_for_ready: bool,
    pub inputs_off: bool,
}

impl Edge {
    fn plain(to: usize) -> Self {
        Edge {
            to,
            wait_for_ready: false,
            inputs_off: false,
        }
    }
}

/// `{ from, overrides }` of `DependencyOverrides`
pub(super) struct RecordedEdge {
    pub from: String,
    pub overrides: Arc<JsValue>,
}

struct TargetInfo {
    target: usize,
    id: String,
    configuration: Option<String>,
    continuous: bool,
    has_executor: bool,
    /// The task with this id, once found. An id keeps its task for the whole walk.
    node: Cell<Option<usize>>,
}

/// One `processTask` call
struct Frame {
    node: usize,
    /// The project whose dependencies a `^target` entry reads
    project_used: usize,
    plan: Rc<Plan>,
    /// The projects `project_used` depends on, once an entry reads them
    dependencies: Option<Rc<[usize]>>,
    entry: usize,
    config: usize,
    item: usize,
    /// A task this frame created and walked, still to be linked to
    created: Option<usize>,
    /// `createTaskOverrides` with the options forwarded, by `params`
    forwarded: [Option<Arc<JsValue>>; 2],
}

enum Step {
    Enter(usize, usize),
    Next,
    Leave,
}

pub(super) struct Walk<'a> {
    cx: &'a Context<'a>,
    pub planner: Planner<'a>,
    pub nodes: Vec<Node>,
    /// Tasks asked for that a later one with the same id replaced. JS still
    /// created them, so their errors still count.
    pub replaced: Vec<Node>,
    /// How many tasks were created so far
    pub created: usize,
    index: HashMap<String, usize>,
    pub dependencies: Vec<Vec<Edge>>,
    pub continuous: Vec<Vec<Edge>>,
    walked: Vec<bool>,
    /// By project and target name; `None` where the project lacks the target
    targets: HashMap<(usize, usize), Option<Rc<TargetInfo>>>,
    /// By the creating task's project and target, the project stood in for and the target
    placeholders: HashMap<(usize, usize, usize, usize), usize>,
    /// Each project's dependencies in the graph, without external nodes
    project_dependencies: Vec<Option<Rc<[usize]>>>,
    /// Each with the number of tasks created before it
    pub warnings: Vec<(usize, Warning)>,
    /// By the task an edge leads to; `None` unless the caller asked for them
    pub recorded: Option<IndexMap<usize, Vec<RecordedEdge>>>,
    no_overrides: Arc<JsValue>,
}

impl<'a> Walk<'a> {
    pub fn new(cx: &'a Context<'a>, record_dependency_overrides: bool) -> Self {
        let mut no_overrides = JsObject::default();
        no_overrides.set("__overrides_unparsed__", JsValue::Array(vec![]));
        Self {
            cx,
            planner: Planner::new(cx),
            nodes: vec![],
            replaced: vec![],
            created: 0,
            index: HashMap::new(),
            dependencies: vec![],
            continuous: vec![],
            walked: vec![],
            targets: HashMap::new(),
            placeholders: HashMap::new(),
            project_dependencies: vec![None; cx.graph.nodes.len()],
            warnings: vec![],
            recorded: record_dependency_overrides.then(IndexMap::new),
            no_overrides: Arc::new(JsValue::Object(no_overrides)),
        }
    }

    /// The tasks asked for, then everything they depend on.
    /// @returns the tasks asked for
    pub fn run(
        &mut self,
        project_names: &[String],
        targets: &[String],
    ) -> Result<Vec<usize>, String> {
        let cx = self.cx;
        let mut initial = vec![];
        for project_name in project_names {
            for target in targets {
                let Some(project) = cx.graph.nodes.get_index_of(project_name) else {
                    return Err(format!(
                        "Cannot find project \"{project_name}\" in the project graph"
                    ));
                };
                let target_id = self.planner.target_id(target);
                let info = self.target_info(project, target_id);
                if targets.len() != 1 && info.is_none() {
                    continue;
                }
                let task = self.new_task(project, target, info, Arc::clone(&cx.overrides))?;
                // A target `build:prod` and target `build` under `prod` share an id
                match self.index.get(&task.id) {
                    Some(&existing) => {
                        let replaced = std::mem::replace(&mut self.nodes[existing], task);
                        self.replaced.push(replaced);
                    }
                    None => initial.push(self.add_node(task)),
                }
            }
        }
        for node in &initial {
            self.process(*node, self.nodes[*node].project)?;
        }
        Ok(initial)
    }

    fn target_info(&mut self, project: usize, target_id: usize) -> Option<Rc<TargetInfo>> {
        if let Some(info) = self.targets.get(&(project, target_id)) {
            return info.clone();
        }
        let info = self.read_target(project, target_id).map(Rc::new);
        self.targets.insert((project, target_id), info.clone());
        info
    }

    fn read_target(&self, project: usize, target_id: usize) -> Option<TargetInfo> {
        let cx = self.cx;
        let target_name = self.planner.target_name(target_id);
        let (project_name, node) = cx.project(project);
        let (target, _, config) = node.targets.get_full(target_name)?;
        let default = config.default_configuration.as_deref();
        let configuration = match cx.configuration.as_deref().or(default) {
            Some(asked) if cx.has_configuration(project, target, asked) => Some(asked),
            _ => default,
        };
        // An empty configuration is none, as `createTaskId` drops it
        let configuration = configuration.filter(|c| !c.is_empty());
        Some(TargetInfo {
            target,
            id: match configuration {
                Some(configuration) => format!("{project_name}:{target_name}:{configuration}"),
                None => format!("{project_name}:{target_name}"),
            },
            configuration: configuration.map(str::to_string),
            continuous: config.continuous.unwrap_or(false),
            has_executor: config.executor.as_deref().is_some_and(|e| !e.is_empty()),
            node: Cell::new(None),
        })
    }

    /// The task with the target's id, which another target may have created
    fn task_of(&self, info: &TargetInfo) -> Option<usize> {
        if info.node.get().is_none() {
            info.node.set(self.index.get(&info.id).copied());
        }
        info.node.get()
    }

    fn create_task(
        &mut self,
        project: usize,
        target_name: &str,
        info: Option<Rc<TargetInfo>>,
        overrides: Arc<JsValue>,
    ) -> Result<usize, String> {
        let task = self.new_task(project, target_name, info, overrides)?;
        Ok(self.add_node(task))
    }

    fn new_task(
        &mut self,
        project: usize,
        target_name: &str,
        info: Option<Rc<TargetInfo>>,
        overrides: Arc<JsValue>,
    ) -> Result<Node, String> {
        let (project_name, _) = self.cx.project(project);
        let Some(info) = info else {
            return Err(format!(
                "Cannot find configuration for task {project_name}:{target_name}"
            ));
        };
        if !info.has_executor {
            return Err(format!(
                "Target \"{project_name}:{target_name}\" does not have an executor configured"
            ));
        }
        self.created += 1;
        Ok(Node {
            id: info.id.clone(),
            project,
            target: info.target,
            configuration: info.configuration.clone(),
            continuous: info.continuous,
            overrides: Some(overrides),
            created: self.created - 1,
        })
    }

    fn add_node(&mut self, node: Node) -> usize {
        let index = self.nodes.len();
        self.index.insert(node.id.clone(), index);
        self.nodes.push(node);
        self.dependencies.push(vec![]);
        self.continuous.push(vec![]);
        self.walked.push(false);
        index
    }

    /// `processTask`, without recursion: a chain of projects can be deeper
    /// than the stack
    fn process(&mut self, node: usize, project_used: usize) -> Result<(), String> {
        let mut stack = vec![];
        stack.extend(self.enter(node, project_used)?);
        while let Some(frame) = stack.last_mut() {
            match self.step(frame)? {
                Step::Enter(node, project_used) => stack.extend(self.enter(node, project_used)?),
                Step::Next => {}
                Step::Leave => {
                    stack.pop();
                }
            }
        }
        Ok(())
    }

    /// A task is walked once, from its own project; a placeholder once, from
    /// the project it stands in
    fn enter(&mut self, node: usize, project_used: usize) -> Result<Option<Frame>, String> {
        if std::mem::replace(&mut self.walked[node], true) {
            return Ok(None);
        }
        let Node {
            project, target, ..
        } = self.nodes[node];
        Ok(Some(Frame {
            node,
            project_used,
            plan: self.planner.plan(project, target)?,
            dependencies: None,
            entry: 0,
            config: 0,
            item: 0,
            created: None,
            forwarded: [None, None],
        }))
    }

    fn step(&mut self, frame: &mut Frame) -> Result<Step, String> {
        let plan = Rc::clone(&frame.plan);
        let entry = match plan.entries.get(frame.entry) {
            Some(Ok(entry)) => entry,
            Some(Err(error)) => return Err(error.clone()),
            None => return Ok(Step::Leave),
        };
        let Some(config) = entry.configs.get(frame.config) else {
            if let Some(warning) = &entry.warning {
                let warning = Warning {
                    title: warning.title.clone(),
                    body: warning.body.clone(),
                };
                self.warnings.push((self.created, warning));
            }
            frame.entry += 1;
            frame.config = 0;
            return Ok(Step::Next);
        };
        if let Some(created) = frame.created.take() {
            self.link(frame, created, config);
            return Ok(Step::Next);
        }
        let next_config = |frame: &mut Frame| {
            frame.config += 1;
            frame.item = 0;
            Ok(Step::Next)
        };

        match &config.scope {
            Scope::Projects(projects) => {
                let Some(&project) = projects.get(frame.item) else {
                    return next_config(frame);
                };
                frame.item += 1;
                let Some(info) = self.target_info(project, config.target_id) else {
                    return Ok(Step::Next);
                };
                match self.task_of(&info) {
                    Some(existing) => {
                        if existing != frame.node {
                            self.link(frame, existing, config);
                        }
                        Ok(Step::Next)
                    }
                    None => {
                        let overrides = self.task_overrides(frame, config);
                        let created =
                            self.create_task(project, &config.target, Some(info), overrides)?;
                        // Linked once the new task has been walked, as JS does
                        frame.created = Some(created);
                        Ok(Step::Enter(created, project))
                    }
                }
            }
            Scope::Dependencies => {
                if frame.dependencies.is_none() {
                    frame.dependencies = Some(self.dependencies_of(frame.project_used));
                }
                let dependencies = frame.dependencies.as_ref().expect("set above");
                let Some(&project) = dependencies.get(frame.item) else {
                    return next_config(frame);
                };
                frame.item += 1;
                let Some(info) = self.target_info(project, config.target_id) else {
                    let placeholder = self.placeholder(frame.node, project, config);
                    self.dependencies[frame.node].push(Edge::plain(placeholder));
                    self.continuous[frame.node].push(Edge::plain(placeholder));
                    return Ok(Step::Enter(placeholder, project));
                };
                match self.task_of(&info) {
                    Some(existing) => {
                        if existing != frame.node {
                            // The target's own setting, which a task sharing its id may not have
                            self.link_to(frame, existing, info.continuous, config);
                        }
                        Ok(Step::Next)
                    }
                    None => {
                        let overrides = self.task_overrides(frame, config);
                        // The edge comes first here: the new task takes the next index
                        self.link_to(frame, self.nodes.len(), info.continuous, config);
                        let created =
                            self.create_task(project, &config.target, Some(info), overrides)?;
                        Ok(Step::Enter(created, project))
                    }
                }
            }
        }
    }

    /// The projects a project depends on. An external node has no tasks.
    fn dependencies_of(&mut self, project: usize) -> Rc<[usize]> {
        let cx = self.cx;
        let dependencies = self.project_dependencies[project].get_or_insert_with(|| {
            let (name, _) = cx.project(project);
            let dependencies = cx.graph.dependencies.get(name).into_iter().flatten();
            dependencies
                .filter_map(|dependency| cx.graph.nodes.get_index_of(dependency))
                .collect()
        });
        Rc::clone(dependencies)
    }

    /// The stand-in for a target on a project that lacks it, so the walk can
    /// carry on through that project's own dependencies
    fn placeholder(&mut self, from: usize, stands_in: usize, config: &DepConfig) -> usize {
        let Node {
            project,
            target: from_target,
            ..
        } = self.nodes[from];
        let key = (project, from_target, stands_in, config.target_id);
        if let Some(placeholder) = self.placeholders.get(&key) {
            return *placeholder;
        }
        let (project_name, _) = self.cx.project(stands_in);
        let (from_project, from_node) = self.cx.project(project);
        let (from_target_name, _) = from_node
            .targets
            .get_index(from_target)
            .expect("a task's target is one of its project's");
        let target = &config.target;
        let id = format!(
            "{project_name}:{from_project}{from_target_name}__{target}{PLACEHOLDER_SUFFIX}"
        );
        let placeholder = match self.index.get(&id) {
            Some(existing) => *existing,
            None => self.add_node(Node {
                id,
                project,
                target: from_target,
                configuration: self.nodes[from].configuration.clone(),
                continuous: false,
                overrides: None,
                created: self.created,
            }),
        };
        self.placeholders.insert(key, placeholder);
        placeholder
    }

    fn link(&mut self, frame: &mut Frame, to: usize, config: &DepConfig) {
        self.link_to(frame, to, self.nodes[to].continuous, config);
    }

    fn link_to(&mut self, frame: &mut Frame, to: usize, continuous: bool, config: &DepConfig) {
        if self.recorded.is_some() {
            let overrides = self.task_overrides(frame, config);
            let from = self.task_id_of(frame.node);
            let recorded = self.recorded.as_mut().expect("checked above");
            recorded
                .entry(to)
                .or_default()
                .push(RecordedEdge { from, overrides });
        }
        if continuous {
            self.continuous[frame.node].push(Edge {
                to,
                wait_for_ready: config.wait_for_ready,
                inputs_off: config.inputs_off,
            });
        } else {
            self.dependencies[frame.node].push(Edge::plain(to));
        }
    }

    /// The id of a task, or of the task a placeholder was created for
    fn task_id_of(&self, node: usize) -> String {
        let node = &self.nodes[node];
        if !node.is_placeholder() {
            return node.id.clone();
        }
        let (project_name, project) = self.cx.project(node.project);
        let (target_name, _) = project
            .targets
            .get_index(node.target)
            .expect("a task's target is one of its project's");
        match &node.configuration {
            Some(configuration) => format!("{project_name}:{target_name}:{configuration}"),
            None => format!("{project_name}:{target_name}"),
        }
    }

    /// `createTaskOverrides`
    fn task_overrides(&self, frame: &mut Frame, config: &DepConfig) -> Arc<JsValue> {
        if !config.options_forward {
            return Arc::clone(if config.params_forward {
                &self.cx.overrides
            } else {
                &self.no_overrides
            });
        }
        if let Some(forwarded) = &frame.forwarded[config.params_forward as usize] {
            return Arc::clone(forwarded);
        }
        let cx = self.cx;
        let source = &self.nodes[frame.node];
        let mut forwarded = JsObject::default();
        if let Some(options) = cx.options(source.project, source.target) {
            assign(&mut forwarded, options);
        }
        let of_configuration = source.configuration.as_deref().and_then(|configuration| {
            cx.configurations(source.project, source.target)?
                .get(configuration)?
                .as_object()
        });
        if let Some(options) = of_configuration {
            assign(&mut forwarded, options);
        }
        if config.params_forward {
            if let Some(overrides) = cx.overrides.as_object() {
                assign(&mut forwarded, overrides);
            }
        } else {
            forwarded.set("__overrides_unparsed__", JsValue::Array(vec![]));
        }
        let forwarded = Arc::new(JsValue::Object(forwarded));
        frame.forwarded[config.params_forward as usize] = Some(Arc::clone(&forwarded));
        forwarded
    }
}
