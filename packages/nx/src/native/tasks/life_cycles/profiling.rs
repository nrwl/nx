//! Port of `TaskProfilingLifeCycle`: the trace `NX_PROFILE` names

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use super::{CommandEnd, EndedTask, LifeCycle, LifeCycleWrite, truthy};
use crate::native::tasks::types::Task;
use nx_js_value::{JsObject, JsValue};

pub(super) struct Profiling {
    file: PathBuf,
    starts: HashMap<String, f64>,
    profile: Vec<JsValue>,
    registered_groups: HashSet<usize>,
}

fn object<const N: usize>(entries: [(&str, JsValue); N]) -> JsValue {
    let mut object = JsObject::default();
    for (key, value) in entries {
        object.set(key, value);
    }
    JsValue::Object(object)
}

fn string(s: &str) -> JsValue {
    JsValue::String(s.into())
}

impl Profiling {
    pub fn new(file: PathBuf) -> Self {
        Self {
            file,
            starts: HashMap::new(),
            profile: vec![],
            registered_groups: HashSet::new(),
        }
    }
}

fn pid() -> JsValue {
    JsValue::Number(std::process::id().into())
}

impl LifeCycle for Profiling {
    fn start_tasks(&mut self, tasks: &[&Task], group_id: usize, now: f64) {
        if self.registered_groups.insert(group_id) {
            self.profile.push(object([
                ("name", string("thread_name")),
                ("ph", string("M")),
                ("pid", pid()),
                ("tid", JsValue::Number(group_id as f64)),
                ("ts", JsValue::Number(0.0)),
                (
                    "args",
                    object([("name", JsValue::String(format!("Group #{}", group_id + 1)))]),
                ),
            ]));
        }
        for t in tasks {
            self.starts.insert(t.id.clone(), now);
        }
    }

    fn end_tasks(&mut self, results: &[EndedTask], group_id: usize, now: f64) {
        for r in results {
            let start = truthy(r.start_time)
                .or_else(|| self.starts.get(&r.task.id).copied())
                .unwrap_or(now);
            self.starts.insert(r.task.id.clone(), start);
            let end = truthy(r.end_time).unwrap_or(now);
            let task = r.task;
            // `Object.values(task.target).join(',')`, whose configuration key
            // is there even when unset
            let cat = format!(
                "{},{},{}",
                task.target.project,
                task.target.target,
                task.target.configuration.as_deref().unwrap_or_default()
            );
            let mut target_json = vec![
                ("project", string(&task.target.project)),
                ("target", string(&task.target.target)),
            ];
            if let Some(configuration) = &task.target.configuration {
                target_json.push(("configuration", string(configuration)));
            }
            let mut target_object = JsObject::default();
            for (key, value) in target_json {
                target_object.set(key, value);
            }
            self.profile.push(object([
                ("name", string(&r.task.id)),
                ("cat", JsValue::String(cat)),
                ("ph", string("X")),
                ("ts", JsValue::Number(start * 1000.0)),
                ("dur", JsValue::Number((end - start) * 1000.0)),
                ("pid", pid()),
                ("tid", JsValue::Number(group_id as f64)),
                (
                    "args",
                    object([
                        ("target", JsValue::Object(target_object)),
                        ("status", string(r.status.as_str())),
                    ]),
                ),
            ]));
        }
    }

    fn end_command(&mut self, _now: f64, out: &mut CommandEnd) {
        if let Err(e) = self.write(out) {
            out.warn(format!("Could not write the performance profile: {e}"));
        }
    }
}

impl Profiling {
    fn write(&self, out: &mut CommandEnd) -> Result<(), String> {
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("{e}, mkdir '{}'", dir.display()))?;
        }
        std::fs::write(
            &self.file,
            JsValue::Array(self.profile.clone()).stringify_pretty(),
        )
        .map_err(|e| format!("{e}, open '{}'", self.file.display()))?;
        out.writes.push(LifeCycleWrite {
            text: format!("Performance Profile: {}\n", self.file.display()),
            stderr: false,
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::run_information::tests::task;
    use super::*;
    use crate::native::tasks::task_status::TaskStatus;

    #[test]
    fn writes_the_trace_as_task_profiling_does() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("nested/profile.json");
        let mut profiling = Profiling::new(file.clone());
        let mut a = task("a:build");
        a.target.configuration = Some("prod".into());
        let b = task("b:test");
        profiling.start_tasks(&[&a, &b], 1, 1_000.0);
        profiling.end_tasks(
            &[EndedTask {
                task: &a,
                status: TaskStatus::Success,
                code: 0,
                hash: None,
                start_time: Some(1_500.0),
                end_time: Some(2_000.0),
                terminal_output: None,
            }],
            1,
            3_000.0,
        );
        profiling.end_tasks(
            &[EndedTask {
                task: &b,
                status: TaskStatus::LocalCacheKeptExisting,
                code: 0,
                hash: None,
                start_time: None,
                end_time: None,
                terminal_output: None,
            }],
            1,
            4_000.0,
        );
        let mut out = CommandEnd::default();
        profiling.end_command(0.0, &mut out);

        assert_eq!(
            out.writes[0].text,
            format!("Performance Profile: {}\n", file.display())
        );
        let pid = std::process::id();
        // What the JS life cycle writes for the same calls
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            format!(
                r#"[
  {{
    "name": "thread_name",
    "ph": "M",
    "pid": {pid},
    "tid": 1,
    "ts": 0,
    "args": {{
      "name": "Group #2"
    }}
  }},
  {{
    "name": "a:build",
    "cat": "a,build,prod",
    "ph": "X",
    "ts": 1500000,
    "dur": 500000,
    "pid": {pid},
    "tid": 1,
    "args": {{
      "target": {{
        "project": "a",
        "target": "build",
        "configuration": "prod"
      }},
      "status": "success"
    }}
  }},
  {{
    "name": "b:test",
    "cat": "b,test,",
    "ph": "X",
    "ts": 1000000,
    "dur": 3000000,
    "pid": {pid},
    "tid": 1,
    "args": {{
      "target": {{
        "project": "b",
        "target": "test"
      }},
      "status": "local-cache-kept-existing"
    }}
  }}
]"#
            )
        );
    }

    #[test]
    fn warns_when_it_cannot_write_the_trace() {
        let dir = tempfile::tempdir().unwrap();
        let blocker = dir.path().join("file");
        std::fs::write(&blocker, "").unwrap();
        let mut profiling = Profiling::new(blocker.join("profile.json"));
        let mut out = CommandEnd::default();
        profiling.end_command(0.0, &mut out);
        let [write] = &out.writes[..] else {
            panic!("{} writes", out.writes.len());
        };
        assert!(write.stderr);
        assert!(
            write
                .text
                .starts_with("Could not write the performance profile: "),
            "{}",
            write.text
        );
    }
}
