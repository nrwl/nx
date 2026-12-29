//! Port of `TaskHistoryLifeCycle`: each task's run, written to the history the
//! estimates read, and the flaky tasks among them. Unlike the JS singleton, it
//! records only this run's tasks.

use std::collections::HashMap;

use super::{CommandEnd, EndedTask, LifeCycle};
use crate::native::tasks::task_history::{NxTaskHistory, TaskRun};
use crate::native::tasks::task_status::TaskStatus;
use crate::native::tasks::types::Task;

struct Ended {
    id: String,
    /// `serializeTarget(project, target, configuration)`
    target: String,
    hash: Option<String>,
    status: TaskStatus,
    code: i32,
    cacheable: bool,
    start_time: Option<f64>,
    end_time: Option<f64>,
}

pub(super) struct History {
    history: NxTaskHistory,
    starts: HashMap<String, f64>,
    /// Each task's last result, by when it first ended
    ended: Vec<Ended>,
    ended_index: HashMap<String, usize>,
}

impl History {
    pub fn new(history: NxTaskHistory) -> Self {
        Self {
            history,
            starts: HashMap::new(),
            ended: vec![],
            ended_index: HashMap::new(),
        }
    }
}

fn serialize_target(task: &Task) -> String {
    [
        Some(task.target.project.as_str()),
        Some(task.target.target.as_str()),
        task.target.configuration.as_deref(),
    ]
    .into_iter()
    .flatten()
    .filter(|part| !part.is_empty())
    .collect::<Vec<_>>()
    .join(":")
}

impl LifeCycle for History {
    fn start_tasks(&mut self, tasks: &[&Task], _group_id: usize, now: f64) {
        for t in tasks {
            self.starts.insert(t.id.clone(), now);
        }
    }

    fn end_tasks(&mut self, results: &[EndedTask], _group_id: usize, _now: f64) {
        for r in results {
            let ended = Ended {
                id: r.task.id.clone(),
                target: serialize_target(r.task),
                hash: r.hash.map(str::to_string),
                status: r.status,
                code: r.code,
                cacheable: r.task.cache,
                start_time: r.start_time,
                end_time: r.end_time,
            };
            match self.ended_index.get(&r.task.id) {
                Some(&i) => self.ended[i] = ended,
                None => {
                    self.ended_index.insert(r.task.id.clone(), self.ended.len());
                    self.ended.push(ended);
                }
            }
        }
    }

    fn end_command(&mut self, now: f64, out: &mut CommandEnd) {
        if let Err(e) = self.record(now, out) {
            out.warn(format!("Could not record the task history: {e}"));
        }
    }
}

impl History {
    fn record(&mut self, now: f64, out: &mut CommandEnd) -> Result<(), String> {
        // By hash, first seen first, as JS's `taskRuns` map
        let mut runs: Vec<(TaskRun, bool, &str)> = vec![];
        let mut by_hash: HashMap<&str, usize> = HashMap::new();
        for e in &self.ended {
            let hash = e
                .hash
                .as_deref()
                .ok_or_else(|| format!("Task {} has not been hashed", e.id))?;
            let end = e.end_time.unwrap_or(now);
            let start = e.start_time.or_else(|| self.starts.get(&e.id).copied());
            let run = TaskRun {
                hash: hash.to_string(),
                status: e.status.as_str().to_string(),
                code: e.code as i16,
                start: start.unwrap_or(end) as i64,
                end: end as i64,
            };
            match by_hash.get(hash) {
                Some(&i) => runs[i] = (run, e.cacheable, &e.target),
                None => {
                    by_hash.insert(hash, runs.len());
                    runs.push((run, e.cacheable, &e.target));
                }
            }
        }
        let cacheable: Vec<String> = runs
            .iter()
            .filter(|(_, cacheable, _)| *cacheable)
            .map(|(run, _, _)| run.hash.clone())
            .collect();
        let targets: HashMap<String, String> = runs
            .iter()
            .map(|(run, _, target)| (run.hash.clone(), target.to_string()))
            .collect();
        let runs: Vec<TaskRun> = runs.into_iter().map(|(run, _, _)| run).collect();
        self.history
            .record_task_runs(runs)
            .map_err(|e| format!("{e:#}"))?;
        let flaky = if cacheable.is_empty() {
            vec![]
        } else {
            self.history
                .get_flaky_tasks(cacheable)
                .map_err(|e| format!("{e:#}"))?
        };
        out.flaky_tasks = Some(flaky.iter().map(|hash| targets[hash].clone()).collect());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use napi::bindgen_prelude::External;

    use super::super::run_information::tests::task;
    use super::*;
    use crate::native::db::connection::NxDbConnection;

    fn history() -> (History, Arc<Mutex<NxDbConnection>>) {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        rusqlite::vtab::array::load_module(&conn).unwrap();
        conn.execute_batch(crate::native::tasks::details::SCHEMA)
            .unwrap();
        conn.execute_batch(crate::native::tasks::task_history::SCHEMA)
            .unwrap();
        // Hashing writes these first
        conn.execute_batch(
            "INSERT INTO task_details (hash, project, target) VALUES ('h-a', 'a', 'build'), ('h-b', 'b', 'build')",
        )
        .unwrap();
        let db = Arc::new(Mutex::new(NxDbConnection::new(conn)));
        let history = NxTaskHistory::new(&External::new(Arc::clone(&db))).unwrap();
        (History::new(history), db)
    }

    fn ended<'a>(task: &'a Task, hash: &'a str, code: i32) -> EndedTask<'a> {
        EndedTask {
            task,
            status: if code == 0 {
                TaskStatus::Success
            } else {
                TaskStatus::Failure
            },
            code,
            hash: Some(hash),
            start_time: None,
            end_time: Some(5_000.0),
            terminal_output: None,
        }
    }

    fn rows(db: &Arc<Mutex<NxDbConnection>>) -> Vec<(String, String, i64, i64, i64)> {
        db.lock()
            .unwrap()
            .prepare("SELECT hash, status, code, start, end FROM task_history ORDER BY id")
            .unwrap()
            .query_map([], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    #[test]
    fn records_each_task_s_run_as_task_history_does() {
        let (mut history, db) = history();
        let (a, b) = (task("a:build"), task("b:build"));
        history.start_tasks(&[&a, &b], 0, 1_000.0);
        history.end_tasks(&[ended(&a, "h-a", 1)], 0, 0.0);
        // A task's last result is the one recorded
        history.end_tasks(&[ended(&b, "h-b", 0), ended(&a, "h-a", 0)], 0, 0.0);
        let mut out = CommandEnd::default();
        history.end_command(9_000.0, &mut out);

        assert_eq!(
            rows(&db),
            [
                ("h-a".into(), "success".into(), 0, 1_000, 5_000),
                ("h-b".into(), "success".into(), 0, 1_000, 5_000),
            ]
        );
        assert_eq!(out.flaky_tasks, Some(vec![]));
    }

    #[test]
    fn names_cacheable_tasks_whose_code_changed_for_one_hash() {
        let (mut history, _) = history();
        let mut a = task("a:build");
        a.target.configuration = Some("prod".into());
        let mut b = task("b:build");
        b.cache = false;
        for code in [0, 1] {
            history.end_tasks(&[ended(&a, "h-a", code), ended(&b, "h-b", code)], 0, 0.0);
            let mut out = CommandEnd::default();
            history.end_command(9_000.0, &mut out);
            let expected: Vec<String> = match code {
                0 => vec![],
                _ => vec!["a:build:prod".into()],
            };
            assert_eq!(out.flaky_tasks, Some(expected));
        }
    }

    #[test]
    fn warns_of_a_task_that_was_never_hashed() {
        let (mut history, db) = history();
        let a = task("a:build");
        history.end_tasks(
            &[EndedTask {
                hash: None,
                ..ended(&a, "", 1)
            }],
            0,
            0.0,
        );
        let mut out = CommandEnd::default();
        history.end_command(0.0, &mut out);
        assert_eq!(
            out.writes[0].text,
            "Could not record the task history: Task a:build has not been hashed\n"
        );
        assert!(out.writes[0].stderr);
        assert!(rows(&db).is_empty());
    }
}
