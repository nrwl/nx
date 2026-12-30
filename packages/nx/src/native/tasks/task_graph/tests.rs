use indexmap::IndexMap;

use super::*;
use crate::native::project_graph::hashing::Target;

fn target(depends_on: &str) -> Target {
    Target {
        executor: Some("nx:run-commands".into()),
        depends_on: Some(depends_on.into()),
        ..Default::default()
    }
}

fn graph(projects: &[(&str, &[(&str, Target)], &[&str])]) -> HashingProjectGraph {
    let mut graph = HashingProjectGraph::default();
    for (name, targets, dependencies) in projects {
        let targets: IndexMap<String, Target> = targets
            .iter()
            .map(|(name, target)| (name.to_string(), clone(target)))
            .collect();
        let project = Project {
            name: Some(name.to_string()),
            root: format!("libs/{name}"),
            targets,
            ..Default::default()
        };
        graph.nodes.insert(name.to_string(), project);
        let dependencies = dependencies.iter().map(|d| d.to_string()).collect();
        graph.dependencies.insert(name.to_string(), dependencies);
    }
    graph
}

fn clone(target: &Target) -> Target {
    Target {
        executor: target.executor.clone(),
        outputs: target.outputs.clone(),
        options: target.options.clone(),
        configurations: target.configurations.clone(),
        default_configuration: target.default_configuration.clone(),
        depends_on: target.depends_on.clone(),
        continuous: target.continuous,
        ..Default::default()
    }
}

fn request(projects: &[&str], targets: &[&str]) -> TaskGraphRequest {
    TaskGraphRequest {
        project_names: projects.iter().map(|p| p.to_string()).collect(),
        targets: targets.iter().map(|t| t.to_string()).collect(),
        overrides: "{}".into(),
        ..Default::default()
    }
}

/// A part of the task graph, as JSON with its keys in the builder's order
fn part(result: &TaskGraphResult, path: &[&str]) -> String {
    assert_eq!(result.error, None);
    let json = result.task_graph.as_deref().expect("a task graph");
    let task_graph: JsValue = serde_json::from_str(json).unwrap();
    let mut value = &task_graph;
    for key in path {
        value = nx_js_value::field(value, key).expect("the key is set");
    }
    value.stringify()
}

#[test]
fn tasks_come_in_the_order_the_walk_creates_them() {
    let graph = graph(&[
        (
            "app",
            &[
                ("build", target(r#"["^build","prebuild"]"#)),
                ("prebuild", target("[]")),
            ],
            &["lib", "util"],
        ),
        ("lib", &[("build", target(r#"["^build"]"#))], &["util"]),
        ("util", &[("build", target("[]"))], &[]),
    ]);
    let result = build(&graph, &request(&["app"], &["build"]));
    assert_eq!(
        part(&result, &["dependencies"]),
        r#"{"app:build":[{"id":"lib:build"},{"id":"util:build"},{"id":"app:prebuild"}],"lib:build":[{"id":"util:build"}],"util:build":[],"app:prebuild":[]}"#
    );
    assert_eq!(
        part(&result, &["roots"]),
        r#"["util:build","app:prebuild"]"#
    );
}

#[test]
fn a_project_without_the_target_passes_its_dependencies_on() {
    let graph = graph(&[
        ("app", &[("build", target(r#"["^build"]"#))], &["middle"]),
        ("middle", &[], &["util"]),
        ("util", &[("build", target("[]"))], &[]),
    ]);
    let result = build(&graph, &request(&["app"], &["build"]));
    assert_eq!(
        part(&result, &["dependencies"]),
        r#"{"app:build":[{"id":"util:build"}],"util:build":[]}"#
    );
}

#[test]
fn a_continuous_dependency_keeps_what_its_entry_asks_for() {
    let serve = Target {
        continuous: Some(true),
        ..target("[]")
    };
    let e2e = target(r#"[{"target":"serve","waitFor":"ready","inputs":false}]"#);
    let graph = graph(&[("app", &[("e2e", e2e), ("serve", serve)], &[])]);
    let result = build(&graph, &request(&["app"], &["e2e"]));
    assert_eq!(
        part(&result, &["continuousDependencies", "app:e2e"]),
        r#"[{"id":"app:serve","waitFor":"ready","inputs":false}]"#
    );
    assert_eq!(part(&result, &["dependencies", "app:e2e"]), "[]");
}

#[test]
fn expands_a_pattern_of_stars_itself() {
    let graph = graph(&[(
        "app",
        &[
            ("build", target(r#"["build-*"]"#)),
            ("build-a", target("[]")),
            (".build-b", target("[]")),
            ("build-c/d", target("[]")),
            ("build-", target("[]")),
        ],
        &[],
    )]);
    let result = build(&graph, &request(&["app"], &["build"]));
    assert!(result.needs_target_patterns.is_empty());
    assert_eq!(
        part(&result, &["dependencies", "app:build"]),
        r#"[{"id":"app:build-a"},{"id":"app:build-"}]"#
    );
}

#[test]
fn asks_for_the_targets_of_any_other_pattern_then_uses_them() {
    let graph = graph(&[(
        "app",
        &[
            ("build", target(r#"["build-{a,b}"]"#)),
            ("build-a", target("[]")),
            ("build-b", target("[]")),
        ],
        &[],
    )]);
    let mut request = request(&["app"], &["build"]);
    let result = build(&graph, &request);
    assert_eq!(result.needs_target_patterns, ["build-{a,b}"]);
    assert_eq!(result.task_graph, None);

    request.target_patterns = Some(r#"{"build-{a,b}":["build-b"]}"#.into());
    let result = build(&graph, &request);
    assert_eq!(
        part(&result, &["dependencies", "app:build"]),
        r#"[{"id":"app:build-b"}]"#
    );
}

#[test]
fn asks_for_project_data_on_a_legacy_token() {
    let graph = graph(&[("app", &[("build", target("[]"))], &[])]);
    let mut request = request(&["app"], &["build"]);
    request.overrides = r#"{"path":"{project.sourceRoot}/x","name":"{projectName}"}"#.into();
    assert!(build(&graph, &request).needs_project_data);

    request.project_data = Some(r#"{"app":{"sourceRoot":"libs/app/src"}}"#.into());
    let result = build(&graph, &request);
    assert_eq!(
        part(&result, &["tasks", "app:build", "overrides"]),
        r#"{"path":"libs/app/src/x","name":"app"}"#
    );
}

#[test]
fn warns_about_an_entry_that_names_no_task() {
    let graph = graph(&[("app", &[("build", target(r#"["nope:build"]"#))], &[])]);
    let result = build(&graph, &request(&["app"], &["build"]));
    assert_eq!(result.error, None);
    assert_eq!(result.warnings.len(), 1);
    assert_eq!(
        result.warnings[0].title,
        "`dependsOn` is misconfigured for app:build"
    );
    assert_eq!(
        result.warnings[0].body_lines,
        [r#""nope:build" does not match any task."#]
    );
}

#[test]
fn a_task_error_comes_before_a_later_walk_error() {
    let bad_outputs = Target {
        outputs: Some(vec!["dist/no-prefix".into()]),
        ..target("[]")
    };
    let no_executor = Target {
        executor: None,
        ..target("[]")
    };
    let build_target = target(r#"["first","second"]"#);
    let graph = graph(&[(
        "app",
        &[
            ("build", build_target),
            ("first", bad_outputs),
            ("second", no_executor),
        ],
        &[],
    )]);
    let result = build(&graph, &request(&["app"], &["build"]));
    let error = result.error.expect("an error");
    assert!(
        error.starts_with("The following outputs are invalid"),
        "{error}"
    );
}

#[test]
fn a_later_task_with_the_same_id_replaces_the_earlier_one() {
    let with_configuration = Target {
        configurations: Some(r#"{"prod":{}}"#.into()),
        default_configuration: Some("prod".into()),
        ..target("[]")
    };
    let graph = graph(&[(
        "app",
        &[("build", with_configuration), ("build:prod", target("[]"))],
        &[],
    )]);
    let result = build(&graph, &request(&["app"], &["build", "build:prod"]));
    assert_eq!(
        part(&result, &["tasks"]),
        r#"{"app:build:prod":{"id":"app:build:prod","target":{"project":"app","target":"build:prod"},"projectRoot":"libs/app","overrides":{},"outputs":[],"cache":false,"parallelism":true,"continuous":false}}"#
    );
}

#[test]
fn excluding_dependencies_keeps_the_tasks_asked_for() {
    let graph = graph(&[
        ("app", &[("build", target(r#"["^build"]"#))], &["lib"]),
        ("lib", &[("build", target("[]"))], &[]),
    ]);
    let mut request = request(&["app"], &["build"]);
    request.exclude_task_dependencies = true;
    let result = build(&graph, &request);
    assert_eq!(part(&result, &["dependencies"]), r#"{"app:build":[]}"#);
}

#[test]
fn records_the_overrides_each_edge_gives() {
    let graph = graph(&[
        (
            "app",
            &[(
                "build",
                target(r#"[{"target":"build","dependencies":true,"params":"forward"}]"#),
            )],
            &["lib"],
        ),
        ("lib", &[("build", target("[]"))], &[]),
    ]);
    let mut request = request(&["app"], &["build"]);
    request.overrides = r#"{"a":1}"#.into();
    request.record_dependency_overrides = true;
    let result = build(&graph, &request);
    assert_eq!(
        result.dependency_overrides.as_deref(),
        Some(r#"{"lib:build":[{"from":"app:build","overrides":{"a":1}}]}"#)
    );
}
