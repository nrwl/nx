//! Port of `invocation-ancestors.ts`: the tasks whose processes started this
//! Nx process, read from and passed on through `NX_INVOCATION_ANCESTORS`

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

use super::task_env::host_var;

pub(super) const ENV_KEY: &str = "NX_INVOCATION_ANCESTORS";

/// `app:build -> app:build --flag` stops after one hop. A task already
/// running in two ancestors has arguments that keep changing.
const MAX_ANCESTOR_INVOCATIONS_PER_TASK: usize = 2;

/// Linux rejects a single env string over 128 KiB with E2BIG
const MAX_INVOCATION_ANCESTORS_BYTES: usize = 64 * 1024;

/// The task, or the batch of tasks, whose process started a nested Nx process
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InvocationAncestor {
    pub workspace_root: String,
    /// Overrides hash by task id. Only a batch has more than one.
    pub tasks: IndexMap<String, String>,
}

#[derive(Debug, PartialEq)]
pub struct InvocationLoop {
    /// A label for each ancestor, outermost first
    pub chain: Vec<String>,
    /// Whether an ancestor batch was running the task
    pub in_batch: bool,
}

/// `getInvocationAncestors`
pub(super) fn invocation_ancestors(host: &HashMap<String, String>) -> Vec<InvocationAncestor> {
    let Some(raw) = host_var(host, ENV_KEY) else {
        return vec![];
    };
    match serde_json::from_str::<Value>(raw) {
        Ok(Value::Array(entries)) => entries
            .into_iter()
            .filter_map(|entry| serde_json::from_value(entry).ok())
            .collect(),
        _ => vec![],
    }
}

/// `serializeInvocationAncestors`: the value for a child process that runs
/// `tasks`, each as its id and overrides hash
pub(super) fn serialize_invocation_ancestors(
    host: &HashMap<String, String>,
    workspace_root: &str,
    tasks: impl IntoIterator<Item = (String, String)>,
) -> String {
    let mut ancestors = invocation_ancestors(host);
    let inherited = serde_json::to_string(&ancestors).expect("ancestors serialize");
    ancestors.push(InvocationAncestor {
        workspace_root: workspace_root.into(),
        tasks: tasks.into_iter().collect(),
    });
    let serialized = serde_json::to_string(&ancestors).expect("ancestors serialize");
    // A member that re-runs itself is still caught one hop later
    if serialized.len() > MAX_INVOCATION_ANCESTORS_BYTES {
        inherited
    } else {
        serialized
    }
}

/// `findInvocationLoop`
pub(super) fn find_invocation_loop(
    task_id: &str,
    overrides_hash: &str,
    workspace_root: &str,
    ancestors: &[InvocationAncestor],
) -> Option<InvocationLoop> {
    let running_task: Vec<_> = ancestors
        .iter()
        .filter(|a| a.workspace_root == workspace_root && a.tasks.contains_key(task_id))
        .collect();
    let is_loop = running_task
        .iter()
        .any(|a| a.tasks[task_id] == overrides_hash)
        || running_task.len() >= MAX_ANCESTOR_INVOCATIONS_PER_TASK;
    if !is_loop {
        return None;
    }
    Some(InvocationLoop {
        chain: ancestors
            .iter()
            .map(|a| describe_ancestor(a, task_id))
            .collect(),
        in_batch: running_task.iter().any(|a| a.tasks.len() > 1),
    })
}

fn describe_ancestor(ancestor: &InvocationAncestor, task_id: &str) -> String {
    let id = match ancestor.tasks.get_key_value(task_id) {
        Some((id, _)) => id.as_str(),
        None => ancestor.tasks.keys().next().map_or("", String::as_str),
    };
    match ancestor.tasks.len() {
        n if n > 1 => format!("{id} (in a batch of {n} tasks)"),
        _ => id.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOT: &str = "/ws";

    fn ancestor(root: &str, tasks: &[(&str, &str)]) -> InvocationAncestor {
        InvocationAncestor {
            workspace_root: root.into(),
            tasks: tasks
                .iter()
                .map(|(id, hash)| (id.to_string(), hash.to_string()))
                .collect(),
        }
    }

    fn host_with(ancestors: &[InvocationAncestor]) -> HashMap<String, String> {
        HashMap::from([(
            ENV_KEY.to_string(),
            serde_json::to_string(ancestors).unwrap(),
        )])
    }

    #[test]
    fn reads_what_js_writes_and_skips_malformed_entries() {
        let host = HashMap::from([(
            ENV_KEY.to_string(),
            r#"[{"workspaceRoot":"/ws","tasks":{"a:build":"h"}},{"tasks":{}},7]"#.to_string(),
        )]);
        assert_eq!(
            invocation_ancestors(&host),
            [ancestor(ROOT, &[("a:build", "h")])]
        );
    }

    #[test]
    fn reads_nothing_from_a_missing_or_garbled_value() {
        assert!(invocation_ancestors(&HashMap::new()).is_empty());
        let garbled = HashMap::from([(ENV_KEY.to_string(), "{".to_string())]);
        assert!(invocation_ancestors(&garbled).is_empty());
    }

    #[test]
    fn appends_one_entry_for_a_batch() {
        let host = host_with(&[ancestor(ROOT, &[("a:build", "h")])]);
        let value = serialize_invocation_ancestors(
            &host,
            ROOT,
            [
                ("b:build".into(), "1".into()),
                ("c:build".into(), "2".into()),
            ],
        );
        assert_eq!(
            value,
            r#"[{"workspaceRoot":"/ws","tasks":{"a:build":"h"}},{"workspaceRoot":"/ws","tasks":{"b:build":"1","c:build":"2"}}]"#
        );
    }

    #[test]
    fn passes_on_only_the_inherited_ancestors_over_the_budget() {
        let host = host_with(&[ancestor(ROOT, &[("a:build", "h")])]);
        let tasks = (0..5000).map(|i| (format!("project-{i}:build"), "hash".to_string()));
        let value = serialize_invocation_ancestors(&host, ROOT, tasks);
        assert_eq!(
            value,
            r#"[{"workspaceRoot":"/ws","tasks":{"a:build":"h"}}]"#
        );
    }

    #[test]
    fn an_ancestor_with_the_same_overrides_is_a_loop() {
        let ancestors = [
            ancestor(ROOT, &[("a:build", "h")]),
            ancestor(ROOT, &[("b:build", "h")]),
        ];
        assert_eq!(
            find_invocation_loop("a:build", "h", ROOT, &ancestors),
            Some(InvocationLoop {
                chain: vec!["a:build".into(), "b:build".into()],
                in_batch: false,
            })
        );
    }

    #[test]
    fn one_ancestor_with_other_overrides_is_not_a_loop_but_two_are() {
        let once = [ancestor(ROOT, &[("a:build", "x")])];
        assert_eq!(find_invocation_loop("a:build", "h", ROOT, &once), None);
        let twice = [
            ancestor(ROOT, &[("a:build", "x")]),
            ancestor(ROOT, &[("a:build", "y")]),
        ];
        assert!(find_invocation_loop("a:build", "h", ROOT, &twice).is_some());
    }

    #[test]
    fn an_ancestor_in_another_workspace_is_not_a_loop() {
        let ancestors = [ancestor("/other", &[("a:build", "h")])];
        assert_eq!(find_invocation_loop("a:build", "h", ROOT, &ancestors), None);
    }

    #[test]
    fn a_batch_is_labeled_by_the_looping_member_or_its_first() {
        let ancestors = [
            ancestor(ROOT, &[("x:build", "h"), ("y:build", "h")]),
            ancestor(ROOT, &[("b:build", "h"), ("a:build", "h")]),
        ];
        assert_eq!(
            find_invocation_loop("a:build", "h", ROOT, &ancestors),
            Some(InvocationLoop {
                chain: vec![
                    "x:build (in a batch of 2 tasks)".into(),
                    "a:build (in a batch of 2 tasks)".into(),
                ],
                in_batch: true,
            })
        );
    }
}
