use std::collections::HashMap;

use anyhow::*;
use itertools::Itertools;

use crate::native::hasher::hash;
use crate::native::project_graph::types::{Project, Target};
use crate::native::types::Input;

pub fn hash_project_config(
    project_name: &str,
    projects: &HashMap<String, Project>,
    exclude_test_targets: bool,
) -> Result<String> {
    let project = projects
        .get(project_name)
        .ok_or_else(|| anyhow!("Could not find project '{}'", project_name))?;
    let targets = project
        .targets
        .iter()
        .filter(|(_, target)| !exclude_test_targets || target.test_file.is_none())
        .sorted_by(|a, b| a.0.cmp(b.0))
        .map(|(name, target)| target_config(name, target))
        .collect::<Vec<_>>()
        .concat();

    let tags = project.tags.as_deref().unwrap_or_default().concat();
    let inputs = project
        .named_inputs
        .as_ref()
        .map(|inputs| {
            inputs
                .iter()
                .map(|(k, v)| (k, v))
                .sorted_by(|a, b| a.0.cmp(b.0))
                .map(|(_, v)| {
                    v.iter()
                        .map(Input::from)
                        .map(|i| format!("{:?}", i))
                        .collect::<Vec<_>>()
                        .concat()
                })
                .collect::<Vec<_>>()
                .concat()
        })
        .unwrap_or_default();

    Ok(hash(
        &[
            project.root.as_bytes(),
            tags.as_bytes(),
            targets.as_bytes(),
            inputs.as_bytes(),
        ]
        .concat(),
    ))
}

fn target_config(name: &str, target: &Target) -> String {
    format!(
        "{}{}{}{}{}{}",
        name,
        target.executor.as_deref().unwrap_or_default(),
        target.outputs.as_deref().unwrap_or_default().concat(),
        target.options.as_deref().unwrap_or_default(),
        target.configurations.as_deref().unwrap_or_default(),
        target.parallelism.unwrap_or_default()
    )
}

pub fn hash_test_target_config(project: &Project, name: &str) -> Result<String> {
    let target = project
        .targets
        .get(name)
        .ok_or_else(|| anyhow!("Could not find test target '{name}'"))?;
    Ok(hash(
        &[
            target_config(name, target).as_bytes(),
            target.test_file.as_deref().unwrap_or_default().as_bytes(),
        ]
        .concat(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn test_hash_project_config_with_data() {
        let projects = HashMap::from([
            (
                "nx".into(),
                Project {
                    root: "".into(),
                    named_inputs: None,
                    tags: None,
                    targets: Default::default(),
                },
            ),
            (
                "js".into(),
                Project {
                    root: "libs/js".into(),
                    named_inputs: None,
                    tags: Some(vec!["type:lib".into(), "scope:js".into()]),
                    targets: HashMap::from([
                        (
                            "build".into(),
                            Target {
                                executor: Some("@nx/node:build".into()),
                                options: Some("{}".into()),
                                configurations: Some("{\"production\":{}}".into()),
                                ..Default::default()
                            },
                        ),
                        (
                            "test".into(),
                            Target {
                                executor: Some("@nx/node:test".into()),
                                options: Some("{}".into()),
                                configurations: Some("{\"production\":{}}".into()),
                                ..Default::default()
                            },
                        ),
                    ]),
                },
            ),
            (
                "js-unsorted".into(),
                Project {
                    root: "libs/js".into(),
                    named_inputs: None,
                    tags: Some(vec!["type:lib".into(), "scope:js".into()]),
                    targets: HashMap::from([
                        (
                            "test".into(),
                            Target {
                                executor: Some("@nx/node:test".into()),
                                options: Some("{}".into()),
                                configurations: Some("{\"production\":{}}".into()),
                                ..Default::default()
                            },
                        ),
                        (
                            "build".into(),
                            Target {
                                executor: Some("@nx/node:build".into()),
                                options: Some("{}".into()),
                                configurations: Some("{\"production\":{}}".into()),
                                ..Default::default()
                            },
                        ),
                    ]),
                },
            ),
        ]);

        let nx_project_hash = hash_project_config("nx", &projects, false);
        assert_eq!(nx_project_hash.unwrap(), "3244421341483603138");

        let js_project_hash = hash_project_config("js", &projects, false).unwrap();
        assert_eq!(js_project_hash, "13565578942842640362");

        let js_unsorted = hash_project_config("js-unsorted", &projects, false);
        assert_eq!(js_unsorted.unwrap(), js_project_hash);
    }

    #[test]
    fn atomized_tests_track_their_own_command_and_shared_settings_but_not_sibling_tests() {
        let spec = |file: &str| Target {
            test_file: Some(file.into()),
            options: Some(format!("test {file}")),
            ..Default::default()
        };
        let mut projects = HashMap::from([(
            "app".to_string(),
            Project {
                root: "app".into(),
                targets: HashMap::from([
                    ("test--one".into(), spec("one.ts")),
                    ("test".into(), Target::default()),
                ]),
                ..Default::default()
            },
        )]);
        let test_key = |projects: &HashMap<String, Project>| {
            (
                hash_project_config("app", projects, true).unwrap(),
                hash_test_target_config(&projects["app"], "test--one").unwrap(),
            )
        };
        let before = test_key(&projects);
        let aggregate = hash_project_config("app", &projects, false).unwrap();
        projects
            .get_mut("app")
            .unwrap()
            .targets
            .insert("test--two".into(), spec("two.ts"));
        assert_eq!(test_key(&projects), before);
        assert_ne!(
            hash_project_config("app", &projects, false).unwrap(),
            aggregate
        );
        projects
            .get_mut("app")
            .unwrap()
            .targets
            .get_mut("test--one")
            .unwrap()
            .options = Some("test one.ts --workers=2".into());
        let changed = test_key(&projects);
        assert_eq!(changed.0, before.0);
        assert_ne!(changed.1, before.1);
        projects
            .get_mut("app")
            .unwrap()
            .targets
            .get_mut("test")
            .unwrap()
            .executor = Some("nx:run-commands".into());
        assert_ne!(test_key(&projects).0, before.0);
    }

    #[test]
    fn test_hash_project_config_with_no_project() {
        let projects = HashMap::<String, Project>::new();

        let result = hash_project_config("nx", &projects, false);

        assert!(result.is_err());
        assert_eq!(
            result.unwrap_err().to_string(),
            "Could not find project 'nx'"
        );
    }
}
