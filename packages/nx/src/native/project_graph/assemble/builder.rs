//! `ProjectGraphBuilder` in project-graph/project-graph-builder.ts.

use anyhow::{anyhow, bail};
use indexmap::{IndexMap, IndexSet};
use std::collections::{HashMap, HashSet};

use crate::native::project_graph::file_map::{
    DependencyType, FileData, FileDataDependency, FileMap,
};

use crate::native::ipc::relayed::Relayed;
use crate::native::plugins::public_api::RawProjectGraphDependency;
use crate::native::project_graph::{
    ProjectGraph, ProjectGraphDependency, ProjectGraphExternalNode, ProjectGraphProjectNode,
};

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

    pub fn file_map_mut(&mut self) -> &mut FileMap {
        &mut self.file_map
    }

    pub fn set_version(&mut self, version: &str) {
        self.graph.version = Some(version.to_string());
    }

    fn external_nodes(&self) -> &IndexMap<String, Relayed<ProjectGraphExternalNode>> {
        static EMPTY: std::sync::OnceLock<IndexMap<String, Relayed<ProjectGraphExternalNode>>> =
            std::sync::OnceLock::new();
        self.graph
            .external_nodes
            .as_ref()
            .unwrap_or_else(|| EMPTY.get_or_init(IndexMap::new))
    }

    pub fn add_node(&mut self, node: ProjectGraphProjectNode) -> anyhow::Result<()> {
        if let Some(existing) = self.graph.nodes.get(&node.name)
            && existing.kind != node.kind
        {
            bail!(
                "Multiple projects are named \"{}\". One is of type \"{}\" and the other is of type \"{}\". Please resolve the conflicting project names.",
                node.name,
                project_type_name(node.kind),
                project_type_name(existing.kind)
            );
        }
        self.graph.nodes.insert(node.name.clone(), node);
        Ok(())
    }

    pub fn add_external_node(
        &mut self,
        name: &str,
        node: Relayed<ProjectGraphExternalNode>,
    ) -> anyhow::Result<()> {
        let external_nodes = self.graph.external_nodes.get_or_insert_with(IndexMap::new);
        if let Some(existing) = external_nodes.get(name) {
            bail!(
                "Multiple projects are named \"{}\". One has version \"{}\" and the other has version \"{}\". Please resolve the conflicting package names.",
                name,
                node.read()?.data.version,
                existing.read()?.data.version
            );
        }
        external_nodes.insert(name.to_string(), node);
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
        let (source, target, kind, kind_name, source_file) = parts(dependency);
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

    /// `getUpdatedProjectGraph`, handing back the graph and the file map
    /// whose deps it read.
    pub fn finish(mut self) -> anyhow::Result<(ProjectGraph, FileMap)> {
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
                    // A graph edge's type is a string, so a file dependency
                    // recorded without one makes no edge.
                    let Some(kind_name) = kind.name() else {
                        continue;
                    };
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
                let Some(kind_name) = kind.name() else {
                    continue;
                };
                self.graph
                    .dependencies
                    .entry(source.clone())
                    .or_default()
                    .push(ProjectGraphDependency {
                        kind: kind_name.to_string(),
                        target: target.clone(),
                        source: source.clone(),
                    });
            }
        }
        Ok((self.graph, self.file_map))
    }

    fn validate_dependency(
        &mut self,
        dependency: &RawProjectGraphDependency,
    ) -> anyhow::Result<()> {
        let (source, target, _, _, source_file) = parts(dependency);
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
            RawProjectGraphDependency::Static { source_file, .. }
                if self.graph.nodes.contains_key(source)
                    && source_file.as_deref().is_none_or(str::is_empty) =>
            {
                bail!("Source project file is required")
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
        if let Some(source_file) = source_file
            && source_is_project
            && self.project_file_position(source, source_file).is_none()
            && self.non_project_file_position(source_file).is_none()
        {
            bail!("Source file \"{source_file}\" does not exist in the workspace.");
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

type Parts<'a> = (
    &'a str,
    &'a str,
    DependencyType,
    &'static str,
    Option<&'a str>,
);

fn parts(dependency: &RawProjectGraphDependency) -> Parts<'_> {
    match dependency {
        RawProjectGraphDependency::Implicit { source, target } => {
            (source, target, DependencyType::Implicit, "implicit", None)
        }
        RawProjectGraphDependency::Static {
            source,
            target,
            source_file,
        } => (
            source,
            target,
            DependencyType::Static,
            "static",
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
            "dynamic",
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
        | FileDataDependency::SourceTargetAndType(_, _, kind) => kind.clone(),
    }
}

fn project_type_name(kind: crate::native::project_graph::ProjectNodeType) -> &'static str {
    use crate::native::project_graph::ProjectNodeType;
    match kind {
        ProjectNodeType::App => "app",
        ProjectNodeType::E2e => "e2e",
        ProjectNodeType::Lib => "lib",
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn file_map(non_project_files: Value) -> FileMap {
        serde_json::from_value(json!({
            "nonProjectFiles": non_project_files,
            "projectFileMap": {
                "source": [
                    { "file": "source/index.ts", "hash": "1" },
                    { "file": "source/second.ts", "hash": "2" }
                ],
                "target": []
            }
        }))
        .unwrap()
    }

    fn builder_with(projects: &[&str], file_map: FileMap) -> GraphBuilder {
        let mut builder = GraphBuilder::empty(file_map);
        for name in projects {
            let node = json!({ "type": "lib", "name": name, "data": { "root": name } });
            builder
                .add_node(serde_json::from_value(node).unwrap())
                .unwrap();
        }
        builder
    }

    fn builder() -> GraphBuilder {
        builder_with(&["source", "target"], file_map(json!([])))
    }

    fn add_external(builder: &mut GraphBuilder, name: &str) {
        let node = json!({
            "type": "npm",
            "name": name,
            "data": { "version": "1.0.0", "packageName": name }
        });
        builder
            .add_external_node(name, serde_json::from_value(node).unwrap())
            .unwrap();
    }

    fn static_dep(source: &str, target: &str, file: Option<&str>) -> RawProjectGraphDependency {
        RawProjectGraphDependency::Static {
            source: source.into(),
            target: target.into(),
            source_file: file.map(Into::into),
        }
    }

    fn dynamic_dep(source: &str, target: &str, file: &str) -> RawProjectGraphDependency {
        RawProjectGraphDependency::Dynamic {
            source: source.into(),
            target: target.into(),
            source_file: file.into(),
        }
    }

    fn edge(source: &str, target: &str, kind: &str) -> Value {
        json!({ "source": source, "target": target, "type": kind })
    }

    fn dependencies(graph: &ProjectGraph) -> Value {
        serde_json::to_value(&graph.dependencies).unwrap()
    }

    #[test]
    fn adds_one_edge_per_dependency_type() {
        let mut builder = builder();
        // A file may name a target the graph does not have. It adds no edge.
        builder
            .add_dependency(&static_dep(
                "source",
                "invalid-target",
                Some("source/index.ts"),
            ))
            .unwrap();
        builder
            .add_dependency(&dynamic_dep("source", "source", "source/index.ts"))
            .unwrap();
        for _ in 0..2 {
            builder.add_implicit_dependency("source", "target").unwrap();
            builder
                .add_dependency(&static_dep("source", "target", Some("source/index.ts")))
                .unwrap();
            builder
                .add_dependency(&dynamic_dep("source", "target", "source/index.ts"))
                .unwrap();
        }

        let (graph, _) = builder.finish().unwrap();

        assert_eq!(
            dependencies(&graph),
            json!({
                "source": [
                    edge("source", "target", "implicit"),
                    edge("source", "target", "static"),
                    edge("source", "target", "dynamic")
                ],
                "target": []
            })
        );
    }

    #[test]
    fn makes_an_edge_for_a_file_dependency_type_it_does_not_know() {
        let mut builder = builder_with(&["source", "target", "other"], file_map(json!([])));
        builder.file_map_mut().project_file_map["source"][0].deps =
            Some(serde_json::from_value(json!([["target", "custom"], ["other", null]])).unwrap());

        let (graph, _) = builder.finish().unwrap();

        assert_eq!(
            dependencies(&graph),
            json!({
                "source": [edge("source", "target", "custom")],
                "target": [],
                "other": []
            })
        );
    }

    #[test]
    fn rejects_dependencies_that_name_unknown_projects_or_files() {
        let mut builder = builder();
        let mut error = |dependency| builder.add_dependency(&dependency).unwrap_err().to_string();

        assert_eq!(
            error(RawProjectGraphDependency::Implicit {
                source: "invalid-source".into(),
                target: "target".into(),
            }),
            "Source project does not exist: invalid-source"
        );
        assert_eq!(
            error(RawProjectGraphDependency::Implicit {
                source: "source".into(),
                target: "invalid-target".into(),
            }),
            "Target project does not exist: invalid-target"
        );
        assert_eq!(
            error(static_dep(
                "invalid-source",
                "target",
                Some("source/index.ts")
            )),
            "Source project does not exist: invalid-source"
        );
        assert_eq!(
            error(static_dep(
                "source",
                "target",
                Some("source/invalid-index.ts")
            )),
            "Source file \"source/invalid-index.ts\" does not exist in the workspace."
        );
    }

    #[test]
    fn records_a_dependency_on_every_file_that_has_it() {
        let mut builder = builder();
        for file in ["source/index.ts", "source/second.ts"] {
            builder
                .add_dependency(&static_dep("source", "target", Some(file)))
                .unwrap();
        }

        let (graph, file_map) = builder.finish().unwrap();

        assert_eq!(
            dependencies(&graph)["source"],
            json!([edge("source", "target", "static")])
        );
        assert_eq!(
            serde_json::to_value(&file_map.project_file_map["source"]).unwrap(),
            json!([
                { "file": "source/index.ts", "hash": "1", "deps": ["target"] },
                { "file": "source/second.ts", "hash": "2", "deps": ["target"] }
            ])
        );
    }

    #[test]
    fn keeps_each_projects_dependency_on_a_non_project_file() {
        let mut builder = builder_with(
            &["source", "second", "target"],
            file_map(json!([{ "file": "shared.lock", "hash": "x" }])),
        );
        for source in ["source", "second", "second"] {
            builder
                .add_dependency(&static_dep(source, "target", Some("shared.lock")))
                .unwrap();
        }

        let (graph, file_map) = builder.finish().unwrap();

        assert_eq!(
            dependencies(&graph),
            json!({
                "source": [edge("source", "target", "static")],
                "second": [edge("second", "target", "static")],
                "target": []
            })
        );
        assert_eq!(
            serde_json::to_value(&file_map.non_project_files).unwrap(),
            json!([{
                "file": "shared.lock",
                "hash": "x",
                "deps": [["source", "target", "static"], ["second", "target", "static"]]
            }])
        );
    }

    #[test]
    fn removes_every_edge_to_a_target() {
        let mut builder = builder_with(&["source", "target", "target2"], file_map(json!([])));
        builder.add_implicit_dependency("source", "target").unwrap();
        builder
            .add_dependency(&static_dep("source", "target", Some("source/index.ts")))
            .unwrap();
        builder
            .add_implicit_dependency("source", "target2")
            .unwrap();
        builder.remove_dependency("source", "target").unwrap();

        let (graph, _) = builder.finish().unwrap();

        assert_eq!(
            dependencies(&graph),
            json!({
                "source": [edge("source", "target2", "implicit")],
                "target": [],
                "target2": []
            })
        );
    }

    #[test]
    fn drops_an_edge_once_no_file_has_it() {
        let mut builder = builder();
        add_external(&mut builder, "npm:external");
        add_external(&mut builder, "npm:external2");
        builder.add_implicit_dependency("source", "target").unwrap();
        for dependency in [
            static_dep("npm:external", "npm:external2", None),
            static_dep("source", "npm:external", Some("source/index.ts")),
            dynamic_dep("source", "npm:external2", "source/second.ts"),
        ] {
            builder.add_dependency(&dependency).unwrap();
        }

        let (graph, mut file_map) = builder.finish().unwrap();

        assert_eq!(
            dependencies(&graph),
            json!({
                "npm:external": [edge("npm:external", "npm:external2", "static")],
                "source": [
                    edge("source", "target", "implicit"),
                    edge("source", "npm:external", "static"),
                    edge("source", "npm:external2", "dynamic")
                ],
                "target": []
            })
        );
        let files = &mut file_map.project_file_map["source"];
        assert_eq!(
            serde_json::to_value(&files).unwrap(),
            json!([
                { "file": "source/index.ts", "hash": "1", "deps": ["npm:external"] },
                { "file": "source/second.ts", "hash": "2", "deps": [["npm:external2", "dynamic"]] }
            ])
        );

        files[0].deps = None;
        let (updated, _) = GraphBuilder::new(graph, file_map).finish().unwrap();

        assert_eq!(
            dependencies(&updated),
            json!({
                "npm:external": [edge("npm:external", "npm:external2", "static")],
                "source": [
                    edge("source", "target", "implicit"),
                    edge("source", "npm:external2", "dynamic")
                ],
                "target": []
            })
        );
    }
}
