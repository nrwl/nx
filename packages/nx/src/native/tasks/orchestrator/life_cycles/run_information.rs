//! Port of `StoreRunInformationLifeCycle`: `run.json` in the cache directory

use std::collections::HashMap;
use std::path::PathBuf;

use super::{CommandEnd, EndedTask, LifeCycle, LifeCycleWrite, iso_string, truthy};
use crate::native::tasks::orchestrator::host::TaskStatus;
use crate::native::tasks::types::Task;
use nx_js_value::{JsObject, JsValue};

struct Recorded {
    task_id: String,
    target: String,
    project: String,
    hash: Option<String>,
    status: TaskStatus,
    code: i32,
}

pub(super) struct RunInformation {
    command: String,
    path: PathBuf,
    verbose: bool,
    start_time: Option<String>,
    /// Each task's start and end, by when it first started
    timings: Vec<(String, Option<String>)>,
    timing_index: HashMap<String, usize>,
    results: Vec<Recorded>,
}

impl RunInformation {
    pub fn new(command: String, path: PathBuf, verbose: bool) -> Self {
        Self {
            command,
            path,
            verbose,
            start_time: None,
            timings: vec![],
            timing_index: HashMap::new(),
            results: vec![],
        }
    }

    fn timing(&mut self, id: &str, now: f64) -> &mut (String, Option<String>) {
        let i = match self.timing_index.get(id) {
            Some(&i) => i,
            None => {
                self.timings.push((iso_string(now), None));
                self.timing_index.insert(id.into(), self.timings.len() - 1);
                self.timings.len() - 1
            }
        };
        &mut self.timings[i]
    }

    fn json(&self, end_time: String) -> JsValue {
        let mut run = JsObject::default();
        run.set("command", JsValue::String(self.command.clone()));
        if let Some(start) = &self.start_time {
            run.set("startTime", JsValue::String(start.clone()));
        }
        run.set("endTime", JsValue::String(end_time));
        run.set("inner", JsValue::Bool(false));
        let tasks = self
            .results
            .iter()
            .map(|r| {
                let (start, end) = &self.timings[self.timing_index[&r.task_id]];
                let cache_status = match r.status {
                    TaskStatus::RemoteCache => "remote-cache-hit",
                    TaskStatus::LocalCache | TaskStatus::LocalCacheKeptExisting => {
                        "local-cache-hit"
                    }
                    _ => "cache-miss",
                };
                let mut task = JsObject::default();
                task.set("taskId", JsValue::String(r.task_id.clone()));
                task.set("target", JsValue::String(r.target.clone()));
                task.set("projectName", JsValue::String(r.project.clone()));
                if let Some(hash) = &r.hash {
                    task.set("hash", JsValue::String(hash.clone()));
                }
                task.set("startTime", JsValue::String(start.clone()));
                if let Some(end) = end {
                    task.set("endTime", JsValue::String(end.clone()));
                }
                task.set("params", JsValue::String(String::new()));
                task.set("cacheStatus", JsValue::String(cache_status.into()));
                task.set("status", JsValue::Number(r.code.into()));
                JsValue::Object(task)
            })
            .collect();
        let mut details = JsObject::default();
        details.set("run", JsValue::Object(run));
        details.set("tasks", JsValue::Array(tasks));
        JsValue::Object(details)
    }
}

impl LifeCycle for RunInformation {
    fn start_command(&mut self, now: f64) {
        self.start_time = Some(iso_string(now));
    }

    fn start_tasks(&mut self, tasks: &[&Task], _group_id: usize, now: f64) {
        for t in tasks {
            *self.timing(&t.id, now) = (iso_string(now), None);
        }
    }

    fn end_tasks(&mut self, results: &[EndedTask], _group_id: usize, now: f64) {
        for r in results {
            let timing = self.timing(&r.task.id, now);
            if let Some(start) = truthy(r.start_time) {
                timing.0 = iso_string(start);
            }
            timing.1 = Some(iso_string(truthy(r.end_time).unwrap_or(now)));
            self.results.push(Recorded {
                task_id: r.task.id.clone(),
                target: r.task.target.target.clone(),
                project: r.task.target.project.clone(),
                hash: r.hash.map(str::to_string),
                status: r.status,
                code: r.code,
            });
        }
    }

    fn end_command(&mut self, now: f64, out: &mut CommandEnd) -> Result<(), String> {
        let json = self.json(iso_string(now)).stringify_pretty();
        if let Err(e) = std::fs::write(&self.path, json)
            && self.verbose
        {
            out.writes.push(LifeCycleWrite {
                text: format!("Error: {e}, open '{}'\n", self.path.display()),
                stderr: true,
            });
        }
        Ok(())
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::native::tasks::types::TaskTarget;

    pub(crate) fn task(id: &str) -> Task {
        let (project, target) = id.split_once(':').unwrap();
        Task {
            id: id.into(),
            target: TaskTarget {
                project: project.into(),
                target: target.into(),
                configuration: None,
            },
            project_root: None,
            continuous: Some(false),
            parallelism: Some(true),
            cache: true,
            outputs: vec![],
            ..Default::default()
        }
    }

    #[test]
    fn writes_run_json_as_store_run_information_does() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("run.json");
        let mut info = RunInformation::new("nx run-many -t build".into(), path.clone(), false);
        let (a, b) = (task("a:build"), task("b:build"));
        let (c, d) = (task("c:build"), task("d:build"));
        info.start_command(1_000.0);
        info.start_tasks(&[&a, &b, &c, &d], 0, 2_000.0);
        info.end_tasks(
            &[EndedTask {
                task: &b,
                status: TaskStatus::LocalCache,
                code: 0,
                hash: Some("123"),
                start_time: Some(2_500.0),
                end_time: None,
                terminal_output: None,
            }],
            0,
            3_000.0,
        );
        info.end_tasks(
            &[EndedTask {
                task: &a,
                status: TaskStatus::Failure,
                code: 1,
                hash: None,
                start_time: None,
                end_time: Some(4_000.0),
                terminal_output: None,
            }],
            0,
            5_000.0,
        );
        let hit = |task, status| EndedTask {
            task,
            status,
            code: 0,
            hash: None,
            start_time: None,
            end_time: None,
            terminal_output: None,
        };
        info.end_tasks(
            &[
                hit(&c, TaskStatus::LocalCacheKeptExisting),
                hit(&d, TaskStatus::RemoteCache),
            ],
            0,
            5_500.0,
        );
        let mut out = CommandEnd::default();
        info.end_command(6_000.0, &mut out).unwrap();

        assert!(out.writes.is_empty());
        // `JSON.stringify(runDetails, null, 2)`, from the JS life cycle
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            r#"{
  "run": {
    "command": "nx run-many -t build",
    "startTime": "1970-01-01T00:00:01.000Z",
    "endTime": "1970-01-01T00:00:06.000Z",
    "inner": false
  },
  "tasks": [
    {
      "taskId": "b:build",
      "target": "build",
      "projectName": "b",
      "hash": "123",
      "startTime": "1970-01-01T00:00:02.500Z",
      "endTime": "1970-01-01T00:00:03.000Z",
      "params": "",
      "cacheStatus": "local-cache-hit",
      "status": 0
    },
    {
      "taskId": "a:build",
      "target": "build",
      "projectName": "a",
      "startTime": "1970-01-01T00:00:02.000Z",
      "endTime": "1970-01-01T00:00:04.000Z",
      "params": "",
      "cacheStatus": "cache-miss",
      "status": 1
    },
    {
      "taskId": "c:build",
      "target": "build",
      "projectName": "c",
      "startTime": "1970-01-01T00:00:02.000Z",
      "endTime": "1970-01-01T00:00:05.500Z",
      "params": "",
      "cacheStatus": "local-cache-hit",
      "status": 0
    },
    {
      "taskId": "d:build",
      "target": "build",
      "projectName": "d",
      "startTime": "1970-01-01T00:00:02.000Z",
      "endTime": "1970-01-01T00:00:05.500Z",
      "params": "",
      "cacheStatus": "remote-cache-hit",
      "status": 0
    }
  ]
}"#
        );
    }

    #[test]
    fn prints_a_failed_write_only_when_verbose() {
        let missing = PathBuf::from("/nx-no-such-dir/run.json");
        let mut out = CommandEnd::default();
        RunInformation::new("nx".into(), missing.clone(), false)
            .end_command(0.0, &mut out)
            .unwrap();
        assert!(out.writes.is_empty());
        RunInformation::new("nx".into(), missing, true)
            .end_command(0.0, &mut out)
            .unwrap();
        assert!(out.writes[0].stderr && out.writes[0].text.contains("/nx-no-such-dir/run.json"));
    }
}
