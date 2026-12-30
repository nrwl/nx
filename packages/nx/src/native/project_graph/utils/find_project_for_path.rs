use crate::native::project_graph::utils::{ProjectRootMappings, normalize_project_root};
use std::path::Path;

pub fn find_project_for_path<P: AsRef<Path>>(
    file_path: P,
    project_root_map: &ProjectRootMappings,
) -> Option<&str> {
    let mut current_path = file_path.as_ref().to_path_buf();
    while let Some(parent) = current_path.parent() {
        if current_path == parent {
            break;
        }
        if let Some(current_path_str) = current_path.to_str() {
            if let Some(p) = project_root_map.get(current_path_str) {
                return Some(p);
            }
        }
        current_path.pop();
    }

    if let Some(current_path_str) = current_path.to_str() {
        let normalized_project_path = normalize_project_root(current_path_str);

        match project_root_map.get(&normalized_project_path) {
            Some(s) => Some(s),
            None => None,
        }
    } else {
        // current_path contained non-Unicode characters
        None
    }
}

#[cfg(test)]
mod test {
    use crate::native::project_graph::hashing::Project;
    use crate::native::project_graph::utils::{
        create_project_root_mappings, find_project_for_path,
    };
    use indexmap::IndexMap;

    #[test]
    fn should_find_the_project_given_a_file_within_its_src_root() {
        let project_root_mapping = create_project_root_mappings(&IndexMap::from([
            (
                "demo-app".into(),
                Project {
                    name: None,
                    target_groups: None,
                    tags: None,
                    targets: Default::default(),
                    root: "apps/demo-app".into(),
                    named_inputs: None,
                },
            ),
            (
                "ui".into(),
                Project {
                    name: None,
                    target_groups: None,
                    tags: None,
                    targets: Default::default(),
                    root: "libs/ui".into(),
                    named_inputs: None,
                },
            ),
            (
                "core".into(),
                Project {
                    name: None,
                    target_groups: None,
                    tags: None,
                    targets: Default::default(),
                    root: "libs/core".into(),
                    named_inputs: None,
                },
            ),
            (
                "standalone".into(),
                Project {
                    name: None,
                    target_groups: None,
                    tags: None,
                    targets: Default::default(),
                    root: ".".into(),
                    named_inputs: None,
                },
            ),
        ]));

        assert_eq!(
            find_project_for_path("apps/demo-app", &project_root_mapping),
            Some("demo-app")
        );
        assert_eq!(
            find_project_for_path("apps/demo-app/src", &project_root_mapping),
            Some("demo-app")
        );
        assert_eq!(
            find_project_for_path("apps/demo-app/src/subdir/blah", &project_root_mapping),
            Some("demo-app")
        );
        assert_eq!(
            find_project_for_path("src/standalone", &project_root_mapping),
            Some("standalone")
        )
    }

    fn project(root: &str) -> Project {
        Project {
            name: None,
            target_groups: None,
            tags: None,
            targets: Default::default(),
            root: root.into(),
            named_inputs: None,
        }
    }

    /// An empty root is the workspace root, which the walk ends on as `.`.
    #[test]
    fn should_find_a_project_whose_root_is_empty() {
        let mappings =
            create_project_root_mappings(&IndexMap::from([("root".into(), project(""))]));
        assert_eq!(find_project_for_path("README.md", &mappings), Some("root"));
    }

    #[test]
    fn should_find_a_project_whose_root_ends_in_a_slash() {
        let mappings =
            create_project_root_mappings(&IndexMap::from([("ui".into(), project("libs/ui/"))]));
        assert_eq!(
            find_project_for_path("libs/ui/src/index.ts", &mappings),
            Some("ui")
        );
    }
}
