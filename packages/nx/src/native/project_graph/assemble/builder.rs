//! `ProjectGraphBuilder` in project-graph/project-graph-builder.ts.

use anyhow::{anyhow, bail};
use indexmap::{IndexMap, IndexSet};
use std::collections::{HashMap, HashSet};

use crate::native::models::graph::{
    DependencyType, FileData, FileDataDependency, FileMap, ProjectGraph, ProjectGraphDependency,
    ProjectGraphExternalNode, ProjectGraphProjectNode,
};
use crate::native::models::plugins::RawProjectGraphDependency;

pub struct GraphBuilder {
    graph: ProjectGraph,
    file_map: FileMap,
    removed_edges: HashMap<String, HashSet<String>>,
    project_file_index: HashMap<String, HashMap<String, usize>>,
    non_project_file_index: Option<HashMap<String, usize>>,
}

impl GraphBuilder {
    pub fn new(graph: ProjectGraph, file_map: FileMap) -> Self {
        Self {
            graph,
            file_map,
            removed_edges: HashMap::new(),
            project_file_index: HashMap::new(),
            non_project_file_index: None,
        }
    }

    pub fn empty(file_map: FileMap) -> Self {
        Self::new(
            ProjectGraph {
                external_nodes: Some(IndexMap::new()),
                ..Default::default()
            },
            file_map,
        )
    }

    pub fn into_parts(self) -> (ProjectGraph, FileMap) {
        (self.graph, self.file_map)
    }

    pub fn file_map_mut(&mut self) -> &mut FileMap {
        &mut self.file_map
    }

    pub fn set_version(&mut self, version: &str) {
        self.graph.version = Some(version.to_string());
    }

    fn external_nodes(&self) -> &IndexMap<String, ProjectGraphExternalNode> {
        static EMPTY: std::sync::OnceLock<IndexMap<String, ProjectGraphExternalNode>> =
            std::sync::OnceLock::new();
        self.graph
            .external_nodes
            .as_ref()
            .unwrap_or_else(|| EMPTY.get_or_init(IndexMap::new))
    }

    pub fn add_node(&mut self, node: ProjectGraphProjectNode) -> anyhow::Result<()> {
        if let Some(existing) = self.graph.nodes.get(&node.name) {
            if existing.kind != node.kind {
                bail!(
                    "Multiple projects are named \"{}\". One is of type \"{}\" and the other is of type \"{}\". Please resolve the conflicting project names.",
                    node.name,
                    project_type_name(node.kind),
                    project_type_name(existing.kind)
                );
            }
        }
        self.graph.nodes.insert(node.name.clone(), node);
        Ok(())
    }

    pub fn add_external_node(&mut self, node: ProjectGraphExternalNode) -> anyhow::Result<()> {
        let external_nodes = self.graph.external_nodes.get_or_insert_with(IndexMap::new);
        if let Some(existing) = external_nodes.get(&node.name) {
            bail!(
                "Multiple projects are named \"{}\". One has version \"{}\" and the other has version \"{}\". Please resolve the conflicting package names.",
                node.name,
                node.data.version,
                existing.data.version
            );
        }
        external_nodes.insert(node.name.clone(), node);
        Ok(())
    }

    pub fn add_implicit_dependency(&mut self, source: &str, target: &str) -> anyhow::Result<()> {
        self.add_dependency(&RawProjectGraphDependency::Implicit {
            source: source.to_string(),
            target: target.to_string(),
        })
    }

    pub fn remove_dependency(&mut self, source: &str, target: &str) -> anyhow::Result<()> {
        if source == target {
            return Ok(());
        }
        if !self.graph.nodes.contains_key(source) {
            bail!("Source project does not exist: {source}");
        }
        if !self.graph.nodes.contains_key(target) && !self.external_nodes().contains_key(target) {
            bail!("Target project does not exist: {target}");
        }
        self.removed_edges
            .entry(source.to_string())
            .or_default()
            .insert(target.to_string());
        Ok(())
    }

    pub fn add_dependency(&mut self, dependency: &RawProjectGraphDependency) -> anyhow::Result<()> {
        let (source, target, kind, source_file) = parts(dependency);
        if source == target {
            return Ok(());
        }
        self.validate_dependency(dependency)?;

        self.graph
            .dependencies
            .entry(source.to_string())
            .or_default();

        match source_file {
            Some(source_file) => {
                let is_project_file = self.project_file_position(source, source_file).is_some();
                let file = match self.project_file_position(source, source_file) {
                    Some(index) => self
                        .file_map
                        .project_file_map
                        .get_mut(source)
                        .and_then(|files| files.get_mut(index)),
                    None => {
                        let index =
                            self.non_project_file_position(source_file).ok_or_else(|| {
                                anyhow!(
                                    "Source file \"{source_file}\" does not exist in the workspace."
                                )
                            })?;
                        self.file_map.non_project_files.get_mut(index)
                    }
                }
                .ok_or_else(|| {
                    anyhow!("Source file \"{source_file}\" does not exist in the workspace.")
                })?;

                let deps = file.deps.get_or_insert_with(Vec::new);
                // A non-project file is shared, so its deps also record the source.
                let recorded = deps.iter().any(|dep| {
                    dep_target(dep) == target
                        && dep_type(dep) == kind
                        && (is_project_file
                            || matches!(dep, FileDataDependency::SourceTargetAndType(s, _, _) if s == source))
                });
                if !recorded {
                    deps.push(if !is_project_file {
                        FileDataDependency::SourceTargetAndType(
                            source.to_string(),
                            target.to_string(),
                            kind,
                        )
                    } else if kind == DependencyType::Static {
                        FileDataDependency::Target(target.to_string())
                    } else {
                        FileDataDependency::TargetAndType(target.to_string(), kind)
                    });
                }
            }
            None => {
                let kind_name = dependency_type_name(kind);
                let dependencies = self
                    .graph
                    .dependencies
                    .get_mut(source)
                    .expect("dependencies were created for the source above");
                if !dependencies
                    .iter()
                    .any(|d| d.target == target && d.kind == kind_name)
                {
                    dependencies.push(ProjectGraphDependency {
                        kind: kind_name.to_string(),
                        target: target.to_string(),
                        source: source.to_string(),
                    });
                }
            }
        }
        Ok(())
    }

    pub fn get_updated_project_graph(&mut self) -> anyhow::Result<ProjectGraph> {
        let node_names: Vec<String> = self.graph.nodes.keys().cloned().collect();
        for source in &node_names {
            let already_set = self.already_set_target_deps(source);
            let mut dependencies: Vec<ProjectGraphDependency> = already_set
                .values()
                .flat_map(|by_type| by_type.values().cloned())
                .collect();

            let removed = self.removed_edges.get(source);
            for (target, kinds) in self.target_deps_from_files(source) {
                if !self.graph.nodes.contains_key(&target)
                    && !self.external_nodes().contains_key(&target)
                {
                    continue;
                }
                for kind in kinds {
                    let kind_name = dependency_type_name(kind);
                    let set = already_set
                        .get(&target)
                        .is_some_and(|by_type| by_type.contains_key(kind_name));
                    if !set && !removed.is_some_and(|r| r.contains(&target)) {
                        dependencies.push(ProjectGraphDependency {
                            kind: kind_name.to_string(),
                            target: target.clone(),
                            source: source.clone(),
                        });
                    }
                }
            }
            self.graph.dependencies.insert(source.clone(), dependencies);
        }

        for file in &self.file_map.non_project_files {
            for dep in file.deps.iter().flatten() {
                let FileDataDependency::SourceTargetAndType(source, target, kind) = dep else {
                    bail!("Cached data on non project files should be a tuple");
                };
                if source.is_empty() || target.is_empty() {
                    bail!(
                        "Cached dependencies for non project files should be a tuple of length 3."
                    );
                }
                self.graph
                    .dependencies
                    .entry(source.clone())
                    .or_default()
                    .push(ProjectGraphDependency {
                        kind: dependency_type_name(*kind).to_string(),
                        target: target.clone(),
                        source: source.clone(),
                    });
            }
        }
        Ok(self.graph.clone())
    }

    fn validate_dependency(
        &mut self,
        dependency: &RawProjectGraphDependency,
    ) -> anyhow::Result<()> {
        let (source, target, _, source_file) = parts(dependency);
        let source_is_external = self.external_nodes().contains_key(source);
        match dependency {
            RawProjectGraphDependency::Implicit { .. } if source_is_external => {
                bail!("External projects can't have \"implicit\" dependencies")
            }
            RawProjectGraphDependency::Dynamic { source_file, .. } => {
                if source_is_external {
                    bail!("External projects can't have \"dynamic\" dependencies");
                }
                if source_file.is_empty() {
                    bail!("Source project file is required for \"dynamic\" dependencies");
                }
            }
            RawProjectGraphDependency::Static { source_file, .. } => {
                if self.graph.nodes.contains_key(source)
                    && source_file.as_deref().is_none_or(str::is_empty)
                {
                    bail!("Source project file is required");
                }
            }
            _ => {}
        }

        let source_is_project = self.graph.nodes.contains_key(source);
        if !source_is_project && !source_is_external {
            bail!("Source project does not exist: {source}");
        }
        let target_is_project = self.graph.nodes.contains_key(target);
        if !target_is_project
            && !self.external_nodes().contains_key(target)
            && source_file.is_none()
        {
            bail!("Target project does not exist: {target}");
        }
        if source_is_external && target_is_project {
            bail!("External projects can't depend on internal projects");
        }
        if let Some(source_file) = source_file {
            if source_is_project
                && self.project_file_position(source, source_file).is_none()
                && self.non_project_file_position(source_file).is_none()
            {
                bail!("Source file \"{source_file}\" does not exist in the workspace.");
            }
        }
        Ok(())
    }

    fn project_file_position(&mut self, project: &str, file: &str) -> Option<usize> {
        let files = self.file_map.project_file_map.get(project)?;
        let index = self
            .project_file_index
            .entry(project.to_string())
            .or_insert_with(|| {
                files
                    .iter()
                    .enumerate()
                    .map(|(i, f)| (f.file.clone(), i))
                    .collect()
            });
        index.get(file).copied()
    }

    fn non_project_file_position(&mut self, file: &str) -> Option<usize> {
        let files = &self.file_map.non_project_files;
        self.non_project_file_index
            .get_or_insert_with(|| {
                files
                    .iter()
                    .enumerate()
                    .map(|(i, f)| (f.file.clone(), i))
                    .collect()
            })
            .get(file)
            .copied()
    }

    fn target_deps_from_files(&self, source: &str) -> IndexMap<String, IndexSet<DependencyType>> {
        let mut file_deps: IndexMap<String, IndexSet<DependencyType>> = IndexMap::new();
        for file in self
            .file_map
            .project_file_map
            .get(source)
            .into_iter()
            .flatten()
        {
            for dep in file.deps.iter().flatten() {
                file_deps
                    .entry(dep_target(dep).to_string())
                    .or_default()
                    .insert(dep_type(dep));
            }
        }
        file_deps
    }

    fn already_set_target_deps(
        &self,
        source: &str,
    ) -> IndexMap<String, IndexMap<String, ProjectGraphDependency>> {
        let mut already_set: IndexMap<String, IndexMap<String, ProjectGraphDependency>> =
            IndexMap::new();
        let removed = self.removed_edges.get(source);
        for dep in self.graph.dependencies.get(source).into_iter().flatten() {
            // Static and dynamic edges of project files are rebuilt from the file deps.
            if dep.kind == "implicit" && !removed.is_some_and(|r| r.contains(&dep.target)) {
                already_set
                    .entry(dep.target.clone())
                    .or_default()
                    .insert(dep.kind.clone(), dep.clone());
            }
        }
        already_set
    }
}

fn parts(dependency: &RawProjectGraphDependency) -> (&str, &str, DependencyType, Option<&str>) {
    match dependency {
        RawProjectGraphDependency::Implicit { source, target } => {
            (source, target, DependencyType::Implicit, None)
        }
        RawProjectGraphDependency::Static {
            source,
            target,
            source_file,
        } => (
            source,
            target,
            DependencyType::Static,
            source_file.as_deref().filter(|f| !f.is_empty()),
        ),
        RawProjectGraphDependency::Dynamic {
            source,
            target,
            source_file,
        } => (
            source,
            target,
            DependencyType::Dynamic,
            Some(source_file.as_str()).filter(|f| !f.is_empty()),
        ),
    }
}

/// `fileDataDepTarget` in config/project-graph.ts.
pub fn dep_target(dep: &FileDataDependency) -> &str {
    match dep {
        FileDataDependency::Target(target)
        | FileDataDependency::TargetAndType(target, _)
        | FileDataDependency::SourceTargetAndType(_, target, _) => target,
    }
}

/// `fileDataDepType` in config/project-graph.ts.
pub fn dep_type(dep: &FileDataDependency) -> DependencyType {
    match dep {
        FileDataDependency::Target(_) => DependencyType::Static,
        FileDataDependency::TargetAndType(_, kind)
        | FileDataDependency::SourceTargetAndType(_, _, kind) => *kind,
    }
}

pub fn dependency_type_name(kind: DependencyType) -> &'static str {
    match kind {
        DependencyType::Static => "static",
        DependencyType::Dynamic => "dynamic",
        DependencyType::Implicit => "implicit",
    }
}

fn project_type_name(kind: crate::native::models::graph::ProjectType) -> &'static str {
    use crate::native::models::graph::ProjectType;
    match kind {
        ProjectType::App => "app",
        ProjectType::E2e => "e2e",
        ProjectType::Lib => "lib",
    }
}

/// Copies cached deps onto files that were not reprocessed.
pub fn restore_cached_deps(file_map: &mut FileMap, cached: &super::cache::CachedFileData) {
    for (project, cached_files) in &cached.project_file_map {
        for file in file_map
            .project_file_map
            .get_mut(project)
            .into_iter()
            .flatten()
        {
            if let Some(FileData {
                deps: Some(deps), ..
            }) = cached_files.get(&file.file)
            {
                file.deps = Some(deps.clone());
            }
        }
    }
    for file in &mut file_map.non_project_files {
        if let Some(FileData {
            deps: Some(deps), ..
        }) = cached.non_project_files.get(&file.file)
        {
            file.deps = Some(deps.clone());
        }
    }
}
