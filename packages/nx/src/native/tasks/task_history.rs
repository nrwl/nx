use crate::native::db::connection::NxDbConnection;
use crate::native::tasks::types::TaskTarget;
use napi::bindgen_prelude::External;
use rusqlite::{params, types::Value};
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use tracing::trace;

/// Runs take no secondary index so inserts stay cheap as the table grows; the
/// queries read `task_history_summary`, which `record_task_runs` keeps in step.
pub const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS task_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    hash TEXT NOT NULL,
    status TEXT NOT NULL,
    code INTEGER NOT NULL,
    start TIMESTAMP NOT NULL,
    end TIMESTAMP NOT NULL,
    FOREIGN KEY (hash) REFERENCES task_details (hash)
);
CREATE TABLE IF NOT EXISTS task_history_summary (
    hash TEXT PRIMARY KEY NOT NULL,
    min_code INTEGER,
    max_code INTEGER,
    success_runs INTEGER NOT NULL,
    success_total INTEGER NOT NULL
) WITHOUT ROWID;";

/// Folds one run into its hash's row. Codes of stopped runs arrive as NULL and
/// leave the range alone; `MIN`/`MAX` with a NULL argument are NULL.
const SUMMARIZE_RUN: &str = "INSERT INTO task_history_summary
    (hash, min_code, max_code, success_runs, success_total)
    VALUES (?1, ?2, ?2, ?3, ?4)
    ON CONFLICT(hash) DO UPDATE SET
        min_code = COALESCE(MIN(min_code, excluded.min_code), min_code, excluded.min_code),
        max_code = COALESCE(MAX(max_code, excluded.max_code), max_code, excluded.max_code),
        success_runs = success_runs + excluded.success_runs,
        success_total = success_total + excluded.success_total";

// A hash is flaky when its runs ended with more than one exit
// code, which is when its lowest and highest codes differ.
const FLAKY_TASKS: &str = "SELECT DISTINCT hashes.value FROM rarray(?1) AS hashes
    JOIN task_history_summary AS summary ON summary.hash = hashes.value
    WHERE summary.min_code <> summary.max_code";

// for older query sql version, need to select:  (project || ':' || target || (CASE WHEN coalesce(configuration, '') <> '' THEN ':' || configuration ELSE '' END)) AS target_string,
const ESTIMATED_TASK_TIMINGS: &str = "
    SELECT
        CONCAT_WS(':', project, target, configuration) AS target_string,
        SUM(success_total) * 1.0 / SUM(success_runs) AS duration
        FROM task_history_summary AS summary
            JOIN task_details ON summary.hash = task_details.hash
        WHERE summary.success_runs > 0 AND target_string IN rarray(?1)
        GROUP BY target_string
";

#[napi(object)]
pub struct TaskRun {
    pub hash: String,
    pub status: String,
    pub code: i16,
    pub start: i64,
    pub end: i64,
}

#[napi]
pub struct NxTaskHistory {
    db: Arc<Mutex<NxDbConnection>>,
}

#[napi]
impl NxTaskHistory {
    #[napi(constructor)]
    pub fn new(
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] db: &External<
            Arc<Mutex<NxDbConnection>>,
        >,
    ) -> anyhow::Result<Self> {
        Ok(Self { db: Arc::clone(db) })
    }

    #[napi]
    pub fn record_task_runs(&self, task_runs: Vec<TaskRun>) -> anyhow::Result<()> {
        trace!("Recording task runs");
        self.db.lock().unwrap().transaction(|conn| {
            let mut insert = conn.prepare(
                "INSERT OR REPLACE INTO task_history (hash, status, code, start, end)
        VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;
            let mut summarize = conn.prepare(SUMMARIZE_RUN)?;
            for task_run in task_runs.iter() {
                insert
                    .execute(params![
                        task_run.hash,
                        task_run.status,
                        task_run.code,
                        task_run.start,
                        task_run.end
                    ])
                    .inspect_err(|e| {
                        trace!("Error trying to insert {:?}: {:?}", &task_run.hash, e)
                    })?;
                let success = task_run.status == "success";
                summarize.execute(params![
                    task_run.hash,
                    (task_run.status != "stopped").then_some(task_run.code),
                    success as i64,
                    if success {
                        task_run.end - task_run.start
                    } else {
                        0
                    }
                ])?;
            }
            Ok(())
        })?;
        Ok(())
    }

    #[napi]
    pub fn get_flaky_tasks(&self, hashes: Vec<String>) -> anyhow::Result<Vec<String>> {
        let values = Rc::new(
            hashes
                .iter()
                .map(|s| Value::from(s.clone()))
                .collect::<Vec<Value>>(),
        );

        self.db
            .lock()
            .unwrap()
            .prepare(FLAKY_TASKS)?
            .query_map([values], |row| row.get(0))?
            .map(|r| r.map_err(anyhow::Error::from))
            .collect()
    }

    #[napi]
    pub fn get_estimated_task_timings(
        &self,
        targets: Vec<TaskTarget>,
    ) -> anyhow::Result<HashMap<String, f64>> {
        let values = Rc::new(
            targets
                .iter()
                .map(|t| {
                    Value::from(match &t.configuration {
                        Some(configuration) => {
                            format!("{}:{}:{}", t.project, t.target, configuration)
                        }
                        _ => format!("{}:{}", t.project, t.target),
                    })
                })
                .collect::<Vec<Value>>(),
        );

        self.db
            .lock()
            .unwrap()
            .prepare(ESTIMATED_TASK_TIMINGS)?
            .query_map([values], |row| {
                let target_string: String = row.get(0)?;
                let duration: f64 = row.get(1)?;
                Ok((target_string, duration))
            })?
            .map(|r| r.map_err(anyhow::Error::from))
            .collect()
    }
}

/// An in-memory history whose estimate for each task id is its timing
#[cfg(test)]
pub(crate) fn test_history(timings: &[(&str, f64)]) -> NxTaskHistory {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    rusqlite::vtab::array::load_module(&conn).unwrap();
    conn.execute_batch(super::details::SCHEMA).unwrap();
    conn.execute_batch(SCHEMA).unwrap();
    for (id, _) in timings {
        let mut parts = id.splitn(3, ':');
        let (project, target) = (parts.next().unwrap(), parts.next().unwrap());
        conn.execute(
            "INSERT INTO task_details (hash, project, target, configuration) VALUES (?1, ?2, ?3, ?4)",
            params![id, project, target, parts.next()],
        )
        .unwrap();
    }
    let history = NxTaskHistory {
        db: Arc::new(Mutex::new(NxDbConnection::new(conn))),
    };
    history
        .record_task_runs(
            timings
                .iter()
                .map(|(id, ms)| TaskRun {
                    hash: id.to_string(),
                    status: "success".into(),
                    code: 0,
                    start: 0,
                    end: *ms as i64,
                })
                .collect(),
        )
        .unwrap();
    history
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::db::initialize::initialize_db;
    use crate::native::tasks::details::{HashedTask, TaskDetails};
    use std::path::Path;

    type Db = External<Arc<Mutex<NxDbConnection>>>;

    fn open(path: &Path) -> Db {
        External::new(Arc::new(Mutex::new(initialize_db(path).unwrap())))
    }

    fn query_plan(db: &Db, sql: &str, values: &[&str]) -> Vec<String> {
        let values = Rc::new(
            values
                .iter()
                .map(|v| Value::from(v.to_string()))
                .collect::<Vec<Value>>(),
        );
        db.lock()
            .unwrap()
            .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
            .unwrap()
            .query_map([values], |row| row.get(3))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    fn history_with(runs: &[(&str, &str, i16)]) -> (tempfile::TempDir, NxTaskHistory) {
        let temp_dir = tempfile::tempdir().unwrap();
        let db = open(&temp_dir.path().join("test.db"));
        let mut hashes: Vec<&str> = runs.iter().map(|(hash, _, _)| *hash).collect();
        hashes.sort();
        hashes.dedup();
        TaskDetails::new(&db)
            .unwrap()
            .record_task_details(
                hashes
                    .iter()
                    .map(|hash| HashedTask {
                        hash: hash.to_string(),
                        project: "proj".into(),
                        target: "build".into(),
                        configuration: None,
                    })
                    .collect(),
            )
            .unwrap();
        let mut history = NxTaskHistory::new(&db).unwrap();
        history
            .record_task_runs(
                runs.iter()
                    .map(|(hash, status, code)| TaskRun {
                        hash: hash.to_string(),
                        status: status.to_string(),
                        code: *code,
                        start: 0,
                        end: 1,
                    })
                    .collect(),
            )
            .unwrap();
        (temp_dir, history)
    }

    fn flaky(history: &NxTaskHistory, hashes: &[&str]) -> Vec<String> {
        let mut flaky = history
            .get_flaky_tasks(hashes.iter().map(|h| h.to_string()).collect())
            .unwrap();
        flaky.sort();
        flaky
    }

    fn target(project: &str, target: &str, configuration: Option<&str>) -> TaskTarget {
        TaskTarget {
            project: project.into(),
            target: target.into(),
            configuration: configuration.map(Into::into),
        }
    }

    #[test]
    fn a_hash_is_flaky_when_its_runs_ended_with_different_codes() {
        let (_dir, history) = history_with(&[
            ("mixed", "failure", 1),
            ("mixed", "success", 0),
            ("mixed", "local-cache", 0),
            ("passing", "success", 0),
            ("passing", "local-cache-kept-existing", 0),
            ("failing", "failure", 1),
            ("failing", "failure", 1),
            ("two-failures", "failure", 1),
            ("two-failures", "failure", 2),
        ]);

        assert_eq!(
            flaky(
                &history,
                &["mixed", "passing", "failing", "two-failures", "never-ran"]
            ),
            vec!["mixed", "two-failures"]
        );
    }

    #[test]
    fn a_stopped_run_does_not_make_a_hash_flaky() {
        let (_dir, history) = history_with(&[
            ("stopped-once", "success", 0),
            ("stopped-once", "stopped", 130),
            ("only-stopped", "stopped", 130),
            ("only-stopped", "stopped", 143),
        ]);

        assert!(flaky(&history, &["stopped-once", "only-stopped"]).is_empty());
    }

    #[test]
    fn a_hash_asked_about_twice_is_reported_once() {
        let (_dir, history) = history_with(&[("mixed", "failure", 1), ("mixed", "success", 0)]);

        assert_eq!(flaky(&history, &["mixed", "mixed"]), vec!["mixed"]);
    }

    #[test]
    fn only_the_hashes_asked_about_are_reported() {
        let (_dir, history) = history_with(&[
            ("mixed", "failure", 1),
            ("mixed", "success", 0),
            ("other", "failure", 1),
            ("other", "success", 0),
        ]);

        assert_eq!(flaky(&history, &["mixed"]), vec!["mixed"]);
    }

    #[test]
    fn estimates_average_each_targets_successful_runs() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir.path().join("test.db"));
        let details = [
            ("h1", "app", "build", None),
            ("h2", "app", "build", None),
            ("h3", "app", "build", Some("prod")),
            ("h4", "lib", "test", None),
        ];
        TaskDetails::new(&db)
            .unwrap()
            .record_task_details(
                details
                    .iter()
                    .map(|(hash, project, target, configuration)| HashedTask {
                        hash: hash.to_string(),
                        project: project.to_string(),
                        target: target.to_string(),
                        configuration: configuration.map(Into::into),
                    })
                    .collect(),
            )
            .unwrap();
        let runs = [
            ("h1", "success", 10),
            ("h1", "success", 20),
            ("h2", "success", 60),
            ("h1", "failure", 1000),
            ("h2", "local-cache", 5),
            ("h3", "success", 7),
            ("h4", "success", 3),
        ];
        let mut history = NxTaskHistory::new(&db).unwrap();
        history
            .record_task_runs(
                runs.iter()
                    .map(|(hash, status, duration)| TaskRun {
                        hash: hash.to_string(),
                        status: status.to_string(),
                        code: if *status == "failure" { 1 } else { 0 },
                        start: 100,
                        end: 100 + duration,
                    })
                    .collect(),
            )
            .unwrap();

        let timings = history
            .get_estimated_task_timings(vec![
                target("app", "build", None),
                target("app", "build", Some("prod")),
                target("app", "lint", None),
            ])
            .unwrap();

        assert_eq!(
            timings,
            HashMap::from([("app:build".into(), 30.0), ("app:build:prod".into(), 7.0)])
        );
    }

    #[test]
    fn runs_recorded_in_separate_batches_add_up() {
        let (_dir, history) = history_with(&[("h", "success", 0), ("h", "stopped", 130)]);
        history
            .record_task_runs(vec![TaskRun {
                hash: "h".into(),
                status: "failure".into(),
                code: 1,
                start: 0,
                end: 1,
            }])
            .unwrap();

        assert_eq!(flaky(&history, &["h"]), vec!["h"]);
    }

    #[test]
    fn queries_look_up_the_summary_by_hash() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir.path().join("test.db"));

        for sql in [ESTIMATED_TASK_TIMINGS, FLAKY_TASKS] {
            let plan = query_plan(&db, sql, &["app:build"]);
            assert!(
                plan.iter()
                    .any(|step| step.starts_with("SEARCH summary USING PRIMARY KEY")),
                "{plan:#?}"
            );
            assert!(
                !plan.iter().any(|step| step.contains("task_history ")),
                "{plan:#?}"
            );
        }
    }
}
