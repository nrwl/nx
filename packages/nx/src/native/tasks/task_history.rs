use crate::native::db::connection::NxDbConnection;
use crate::native::tasks::types::TaskTarget;
use napi::bindgen_prelude::External;
use rusqlite::{params, types::Value};
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use tracing::trace;

pub const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS task_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    hash TEXT NOT NULL,
    status TEXT NOT NULL,
    code INTEGER NOT NULL,
    start TIMESTAMP NOT NULL,
    end TIMESTAMP NOT NULL,
    FOREIGN KEY (hash) REFERENCES task_details (hash)
);
CREATE INDEX IF NOT EXISTS hash_idx ON task_history (hash);
CREATE INDEX IF NOT EXISTS status_idx ON task_history (status);
CREATE INDEX IF NOT EXISTS flaky_idx ON task_history (hash, code) WHERE status != 'stopped';
CREATE INDEX IF NOT EXISTS success_runs_idx ON task_history (status, hash, start, end) WHERE status = 'success';";

/// Adds `flaky_idx` to a db created before it existed. The index holds a
/// hash's exit codes in order, so `get_flaky_tasks` reads two entries per hash
/// however many runs the hash has. Runs under the db lock file, from
/// `initialize_db`.
pub(crate) fn add_flaky_index(db: &NxDbConnection) -> anyhow::Result<()> {
    db.execute(
        "CREATE INDEX IF NOT EXISTS flaky_idx ON task_history (hash, code) WHERE status != 'stopped'",
        [],
    )?;
    Ok(())
}

/// Adds `success_runs_idx` to a db created before it existed. Runs under the
/// db lock file, from `initialize_db`.
pub(crate) fn add_success_runs_index(db: &NxDbConnection) -> anyhow::Result<()> {
    db.execute(
        "CREATE INDEX IF NOT EXISTS success_runs_idx ON task_history (status, hash, start, end) WHERE status = 'success'",
        [],
    )?;
    Ok(())
}

// A hash is flaky when its runs ended with more than one exit
// code, which is when its lowest and highest codes differ.
const FLAKY_TASKS: &str = "SELECT DISTINCT hashes.value FROM rarray(?1) AS hashes
    WHERE (SELECT MIN(code) FROM task_history
            WHERE hash = hashes.value AND status != 'stopped')
       <> (SELECT MAX(code) FROM task_history
            WHERE hash = hashes.value AND status != 'stopped')
";

/// Sums per hash first, so runs are read from `success_runs_idx` alone and only
/// one row per hash is joined to `task_details`.
// for older query sql version, need to select:  (project || ':' || target || (CASE WHEN coalesce(configuration, '') <> '' THEN ':' || configuration ELSE '' END)) AS target_string,
const ESTIMATED_TASK_TIMINGS: &str = "
    SELECT
        CONCAT_WS(':', project, target, configuration) AS target_string,
        SUM(total) * 1.0 / SUM(runs) AS duration
        FROM (
            SELECT hash, SUM(end - start) AS total, COUNT(*) AS runs
                FROM task_history
                WHERE status = 'success'
                GROUP BY hash
        ) AS runs_by_hash
            JOIN task_details ON runs_by_hash.hash = task_details.hash
        WHERE target_string IN rarray(?1)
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
    pub fn record_task_runs(&mut self, task_runs: Vec<TaskRun>) -> anyhow::Result<()> {
        trace!("Recording task runs");
        self.db.lock().unwrap().transaction(|conn| {
            let mut stmt = conn.prepare(
                "INSERT OR REPLACE INTO task_history
        (hash, status, code, start, end)
        VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;
            for task_run in task_runs.iter() {
                stmt.execute(params![
                    task_run.hash,
                    task_run.status,
                    task_run.code,
                    task_run.start,
                    task_run.end
                ])
                .inspect_err(|e| trace!("Error trying to insert {:?}: {:?}", &task_run.hash, e))?;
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

    fn has_index(db: &Db, name: &str) -> bool {
        db.lock()
            .unwrap()
            .query_row(
                "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?1",
                [name],
                |_| Ok(()),
            )
            .unwrap()
            .is_some()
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
    fn each_query_reads_its_own_index() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir.path().join("test.db"));

        let estimates = query_plan(&db, ESTIMATED_TASK_TIMINGS, &["app:build"]);
        assert!(
            estimates
                .iter()
                .any(|step| step.contains("COVERING INDEX success_runs_idx")),
            "{estimates:#?}"
        );
        let flaky = query_plan(&db, FLAKY_TASKS, &["h1"]);
        assert!(
            flaky.iter().any(|step| step.contains("flaky_idx")),
            "{flaky:#?}"
        );
    }

    #[test]
    fn an_existing_db_gains_the_indexes_when_opened() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.db");
        let db = open(&path);
        for index in ["flaky_idx", "success_runs_idx"] {
            db.lock()
                .unwrap()
                .execute(&format!("DROP INDEX {index}"), [])
                .unwrap();
            assert!(!has_index(&db, index));
        }
        drop(db);

        let db = open(&path);
        assert!(has_index(&db, "flaky_idx"));
        assert!(has_index(&db, "success_runs_idx"));
    }
}
