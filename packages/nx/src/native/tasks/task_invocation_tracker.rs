use crate::native::db::connection::NxDbConnection;
use napi::bindgen_prelude::External;
use rusqlite::params;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tracing::debug;

pub const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS task_invocations (
    root_pid INTEGER NOT NULL,
    pid INTEGER NOT NULL,
    task_id TEXT NOT NULL,
    overrides_hash TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (root_pid, pid, task_id)
);";

/// How many ancestor processes may already be running a task before another
/// invocation of it is a loop. Two ancestors is the first depth that cannot be
/// a terminating `app:build -> app:build --flag` chain, so it bounds a
/// recursion whose arguments keep changing at three nested Nx processes.
const MAX_ANCESTOR_INVOCATIONS_PER_TASK: usize = 2;

/// Whether this process dropped the rows an earlier one left under its pid.
/// Once, because a process can run several orchestrators at a time.
static CLEARED_OWN_ROOT: AtomicBool = AtomicBool::new(false);

#[napi(object)]
#[derive(Clone, Debug)]
pub struct InvocationRecord {
    pub pid: u32,
    pub task_id: String,
}

/// One hop of the nested Nx process tree: an ancestor process, and the task in
/// it whose command started the next process down. `task_id` is `None` for a
/// batch worker, which runs several tasks under one environment, so every task
/// that process holds counts as an ancestor.
#[napi(object)]
#[derive(Clone, Debug)]
pub struct InvocationAncestor {
    pub pid: u32,
    pub task_id: Option<String>,
}

impl InvocationAncestor {
    fn matches(&self, row: &InvocationRow) -> bool {
        self.pid == row.pid && self.task_id.as_ref().is_none_or(|id| *id == row.task_id)
    }
}

/// A stored invocation. `task_id` is `project:target:configuration`, so two
/// rows can share one and still be different invocations of it. The overrides
/// hash is what tells them apart.
#[derive(Clone, Debug)]
struct InvocationRow {
    pid: u32,
    task_id: String,
    overrides_hash: String,
}

/// Tracks which tasks each Nx process in a nested process tree is running, so
/// that a task which re-invokes itself can be reported instead of looping
/// forever.
///
/// Every process in the tree shares a `root_pid`, but sharing a root does not
/// imply a parent/child relationship: sibling Nx processes are common and
/// legitimate (N atomized e2e specs each spawning the same `serve-static` web
/// server, or two parallel tasks that each shell out to `nx run lib:build`).
/// An ancestor process can also run sibling tasks of the one that started this
/// process. Only an invocation by an actual *ancestor task* is a loop, so the
/// check is scoped to `ancestors` rather than to the whole tree.
#[napi]
pub struct TaskInvocationTracker {
    db: Arc<Mutex<NxDbConnection>>,
    root_pid: u32,
    /// Outermost first. Does not include this process.
    ancestors: Vec<InvocationAncestor>,
}

#[napi]
impl TaskInvocationTracker {
    #[napi(constructor)]
    pub fn new(
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] db: &External<
            Arc<Mutex<NxDbConnection>>,
        >,
        root_pid: u32,
        ancestors: Vec<InvocationAncestor>,
    ) -> anyhow::Result<Self> {
        let tracker = Self {
            db: Arc::clone(db),
            root_pid,
            ancestors,
        };
        if root_pid == std::process::id() && !CLEARED_OWN_ROOT.swap(true, Ordering::Relaxed) {
            tracker.clear_root()?;
        }
        Ok(tracker)
    }

    /// Register a task as invoked by the process identified by `pid`.
    ///
    /// Returns the invocation chain when an ancestor task is this task, which is
    /// a genuine loop. The chain lists every task invoked along the ancestry
    /// path, outermost first. Returns `null` when the task was registered,
    /// including when a *sibling* task or process is already running it.
    ///
    /// An ancestor running this task with the *same* overrides is a loop
    /// immediately. An ancestor running it with different overrides is allowed
    /// up to `MAX_ANCESTOR_INVOCATIONS_PER_TASK`, which lets a terminating
    /// `app:build -> app:build --flag` chain through while still bounding a
    /// recursion whose forwarded arguments grow on every hop.
    #[napi]
    pub fn register_task(
        &self,
        pid: u32,
        task_id: String,
        overrides_hash: String,
    ) -> anyhow::Result<Option<Vec<InvocationRecord>>> {
        if !self.ancestors.is_empty() {
            // One read: the chain is rendered from the same snapshot the loop
            // check ran against, so an ancestor unregistering in between
            // cannot leave the reported chain empty.
            let rows = self.invocations_for_root()?;
            let ancestors_running_task: Vec<&InvocationRow> = rows
                .iter()
                .filter(|row| row.task_id == task_id && self.is_ancestor(row))
                .collect();

            let repeats_an_ancestor_invocation = ancestors_running_task
                .iter()
                .any(|row| row.overrides_hash == overrides_hash);
            let nested_too_deeply =
                ancestors_running_task.len() >= MAX_ANCESTOR_INVOCATIONS_PER_TASK;

            if repeats_an_ancestor_invocation || nested_too_deeply {
                debug!(
                    "Loop detected: task {} is already running in {} ancestor(s) of pid {}",
                    &task_id,
                    ancestors_running_task.len(),
                    pid
                );
                return Ok(Some(self.ancestor_invocation_chain(&rows)));
            }
        }

        // A sibling may already hold this task id, so re-registering is not an
        // error; the primary key includes the pid to keep the rows distinct.
        self.db.lock().unwrap().execute(
            "INSERT OR REPLACE INTO task_invocations (root_pid, pid, task_id, overrides_hash) VALUES (?1, ?2, ?3, ?4)",
            params![self.root_pid, pid, task_id, overrides_hash],
        )?;
        debug!(
            "Registered task invocation: root_pid={}, pid={}, task_id={}",
            self.root_pid, pid, &task_id
        );
        Ok(None)
    }

    /// Remove a task invocation record after the task completes. Scoped to the
    /// registering process so that a sibling finishing the same task does not
    /// drop this process's record.
    #[napi]
    pub fn unregister_task(&self, pid: u32, task_id: String) -> anyhow::Result<()> {
        self.db.lock().unwrap().execute(
            "DELETE FROM task_invocations WHERE root_pid = ?1 AND pid = ?2 AND task_id = ?3",
            params![self.root_pid, pid, task_id],
        )?;
        debug!(
            "Unregistered task invocation: root_pid={}, pid={}, task_id={}",
            self.root_pid, pid, &task_id
        );
        Ok(())
    }

    /// Clean up stale invocations older than 1 day (handles PID recycling).
    #[napi]
    pub fn cleanup_stale(&self) -> anyhow::Result<()> {
        let deleted = self.db.lock().unwrap().execute(
            "DELETE FROM task_invocations WHERE created_at < datetime('now', '-1 day')",
            [],
        )?;
        if deleted > 0 {
            debug!("Cleaned up {} stale invocation records", deleted);
        }
        Ok(())
    }

    /// A process killed mid-task leaves its rows, and a later one can get its
    /// pid, most often in a container restored with the database.
    fn clear_root(&self) -> anyhow::Result<()> {
        self.db.lock().unwrap().execute(
            "DELETE FROM task_invocations WHERE root_pid = ?1",
            params![self.root_pid],
        )?;
        Ok(())
    }

    /// Every task invoked along this process's ancestry path, outermost
    /// ancestor first. Ordering comes from the ancestry itself rather than
    /// from `created_at`, whose one-second granularity cannot order rows
    /// written within the same second.
    fn ancestor_invocation_chain(&self, rows: &[InvocationRow]) -> Vec<InvocationRecord> {
        let mut chain = Vec::new();
        for ancestor in &self.ancestors {
            for row in rows {
                if ancestor.matches(row) {
                    chain.push(InvocationRecord {
                        pid: row.pid,
                        task_id: row.task_id.clone(),
                    });
                }
            }
        }
        chain
    }

    fn is_ancestor(&self, row: &InvocationRow) -> bool {
        self.ancestors.iter().any(|ancestor| ancestor.matches(row))
    }

    fn invocations_for_root(&self) -> anyhow::Result<Vec<InvocationRow>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare(
            "SELECT pid, task_id, overrides_hash FROM task_invocations WHERE root_pid = ?1 ORDER BY created_at ASC",
        )?;
        let rows = stmt
            .query_map(params![self.root_pid], |row| {
                Ok(InvocationRow {
                    pid: row.get(0)?,
                    task_id: row.get(1)?,
                    overrides_hash: row.get(2)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::native::db::connection::NxDbConnection;
    use rusqlite::Connection;

    pub(crate) const ROOT_PID: u32 = 100;
    /// Overrides hash of a task invoked with no overrides. The tracker treats
    /// the key as opaque, so any stable string stands in for a real hash.
    const NO_OVERRIDES: &str = "0";

    pub(crate) fn tracker(
        db: &Arc<Mutex<NxDbConnection>>,
        ancestors: Vec<InvocationAncestor>,
    ) -> TaskInvocationTracker {
        TaskInvocationTracker {
            db: Arc::clone(db),
            root_pid: ROOT_PID,
            ancestors,
        }
    }

    fn spawned_by(pid: u32, task_id: &str) -> InvocationAncestor {
        InvocationAncestor {
            pid,
            task_id: Some(task_id.into()),
        }
    }

    fn batch(pid: u32) -> InvocationAncestor {
        InvocationAncestor { pid, task_id: None }
    }

    pub(crate) fn in_memory_db() -> Arc<Mutex<NxDbConnection>> {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        Arc::new(Mutex::new(NxDbConnection::new(conn)))
    }

    #[test]
    fn a_root_process_drops_what_an_earlier_one_left_under_its_pid() {
        let db = in_memory_db();
        let own_pid = std::process::id();
        let leftover = TaskInvocationTracker {
            db: Arc::clone(&db),
            root_pid: own_pid,
            ancestors: vec![],
        };
        for (root_pid, tracker) in [(own_pid, &leftover), (ROOT_PID, &tracker(&db, vec![]))] {
            tracker
                .register_task(root_pid, "app:build".into(), NO_OVERRIDES.into())
                .unwrap();
        }

        let external = External::new(Arc::clone(&db));
        let root = TaskInvocationTracker::new(&external, own_pid, vec![]).unwrap();
        assert!(root.invocations_for_root().unwrap().is_empty());
        assert_eq!(
            tracker(&db, vec![]).invocations_for_root().unwrap().len(),
            1
        );

        // A second orchestrator in this process must keep the first one's rows.
        root.register_task(own_pid, "app:build".into(), NO_OVERRIDES.into())
            .unwrap();
        TaskInvocationTracker::new(&external, own_pid, vec![]).unwrap();
        assert_eq!(root.invocations_for_root().unwrap().len(), 1);
    }

    #[test]
    fn allows_sibling_processes_to_run_the_same_task() {
        let db = in_memory_db();
        // Two children of the root. Neither is an ancestor of the other.
        let sibling_a = tracker(&db, vec![spawned_by(ROOT_PID, "app-e2e:e2e-ci--a.cy.ts")]);
        let sibling_b = tracker(&db, vec![spawned_by(ROOT_PID, "app-e2e:e2e-ci--b.cy.ts")]);

        assert!(
            sibling_a
                .register_task(200, "app-e2e:serve-static".into(), NO_OVERRIDES.into())
                .unwrap()
                .is_none()
        );
        assert!(
            sibling_b
                .register_task(300, "app-e2e:serve-static".into(), NO_OVERRIDES.into())
                .unwrap()
                .is_none(),
            "a sibling running the same task is not a loop"
        );
    }

    #[test]
    fn reports_a_loop_when_an_ancestor_is_running_the_task() {
        let db = in_memory_db();
        let root = tracker(&db, vec![]);
        let child = tracker(&db, vec![spawned_by(ROOT_PID, "app-e2e:serve-static")]);

        root.register_task(ROOT_PID, "app-e2e:serve-static".into(), NO_OVERRIDES.into())
            .unwrap();
        let chain = child
            .register_task(200, "app-e2e:serve-static".into(), NO_OVERRIDES.into())
            .unwrap()
            .expect("re-invoking an ancestor's task is a loop");

        assert_eq!(chain.len(), 1);
        assert_eq!(chain[0].task_id, "app-e2e:serve-static");
        assert_eq!(chain[0].pid, ROOT_PID);
    }

    #[test]
    fn reports_a_loop_through_an_intermediate_process() {
        let db = in_memory_db();
        let root = tracker(&db, vec![]);
        let middle = tracker(&db, vec![spawned_by(ROOT_PID, "app-e2e:e2e-ci--a.cy.ts")]);
        let leaf = tracker(
            &db,
            vec![
                spawned_by(ROOT_PID, "app-e2e:e2e-ci--a.cy.ts"),
                spawned_by(200, "app-e2e:serve-static"),
            ],
        );

        root.register_task(
            ROOT_PID,
            "app-e2e:e2e-ci--a.cy.ts".into(),
            NO_OVERRIDES.into(),
        )
        .unwrap();
        middle
            .register_task(200, "app-e2e:serve-static".into(), NO_OVERRIDES.into())
            .unwrap();
        let chain = leaf
            .register_task(300, "app-e2e:serve-static".into(), NO_OVERRIDES.into())
            .unwrap()
            .expect("the grandparent chain re-invokes serve-static");

        // Outermost ancestor first, so the rendered chain reads root -> leaf.
        let rendered: Vec<&str> = chain.iter().map(|r| r.task_id.as_str()).collect();
        assert_eq!(
            rendered,
            vec!["app-e2e:e2e-ci--a.cy.ts", "app-e2e:serve-static"]
        );
    }

    #[test]
    fn chain_order_follows_ancestry_not_created_at() {
        let db = in_memory_db();
        let root = tracker(&db, vec![]);
        let middle = tracker(&db, vec![spawned_by(ROOT_PID, "root:task")]);
        let leaf = tracker(
            &db,
            vec![
                spawned_by(ROOT_PID, "root:task"),
                spawned_by(200, "mid:task"),
            ],
        );

        root.register_task(ROOT_PID, "root:task".into(), NO_OVERRIDES.into())
            .unwrap();
        middle
            .register_task(200, "mid:task".into(), NO_OVERRIDES.into())
            .unwrap();
        // Make the root's row the newest, so created_at ordering would invert
        // the chain.
        db.lock()
            .unwrap()
            .execute(
                "UPDATE task_invocations SET created_at = datetime('now', '+1 hour') WHERE pid = ?1",
                params![ROOT_PID],
            )
            .unwrap();

        let chain = leaf
            .register_task(300, "mid:task".into(), NO_OVERRIDES.into())
            .unwrap()
            .expect("re-invoking an ancestor's task is a loop");

        let rendered: Vec<&str> = chain.iter().map(|r| r.task_id.as_str()).collect();
        assert_eq!(rendered, vec!["root:task", "mid:task"]);
    }

    #[test]
    fn unregistering_does_not_drop_a_sibling_record() {
        let db = in_memory_db();
        let sibling_a = tracker(&db, vec![spawned_by(ROOT_PID, "app-e2e:e2e-ci--a.cy.ts")]);
        let sibling_b = tracker(&db, vec![spawned_by(ROOT_PID, "app-e2e:e2e-ci--b.cy.ts")]);
        let child_of_b = tracker(
            &db,
            vec![
                spawned_by(ROOT_PID, "app-e2e:e2e-ci--b.cy.ts"),
                spawned_by(300, "app-e2e:serve-static"),
            ],
        );

        sibling_a
            .register_task(200, "app-e2e:serve-static".into(), NO_OVERRIDES.into())
            .unwrap();
        sibling_b
            .register_task(300, "app-e2e:serve-static".into(), NO_OVERRIDES.into())
            .unwrap();
        sibling_a
            .unregister_task(200, "app-e2e:serve-static".into())
            .unwrap();

        assert!(
            child_of_b
                .register_task(400, "app-e2e:serve-static".into(), NO_OVERRIDES.into())
                .unwrap()
                .is_some(),
            "sibling A's cleanup must not erase sibling B's invocation"
        );
    }

    #[test]
    fn a_task_can_be_re_registered_after_it_completes() {
        let db = in_memory_db();
        let root = tracker(&db, vec![]);
        let child = tracker(&db, vec![spawned_by(ROOT_PID, "app-e2e:e2e")]);

        root.register_task(ROOT_PID, "app-e2e:build".into(), NO_OVERRIDES.into())
            .unwrap();
        root.unregister_task(ROOT_PID, "app-e2e:build".into())
            .unwrap();

        assert!(
            child
                .register_task(200, "app-e2e:build".into(), NO_OVERRIDES.into())
                .unwrap()
                .is_none()
        );
    }
    #[test]
    fn allows_an_ancestor_to_re_invoke_a_task_with_different_overrides() {
        let db = in_memory_db();
        let root = tracker(&db, vec![]);
        let child = tracker(&db, vec![spawned_by(ROOT_PID, "app:build")]);

        root.register_task(ROOT_PID, "app:build".into(), NO_OVERRIDES.into())
            .unwrap();

        assert!(
            child
                .register_task(200, "app:build".into(), "flag".into())
                .unwrap()
                .is_none(),
            "`nx run app:build --flag` from inside app:build is a different invocation, not a loop"
        );
    }

    #[test]
    fn reports_a_loop_when_forwarded_arguments_accumulate() {
        let db = in_memory_db();
        // `app:build` runs `nx run app:build hello`, and run-commands forwards
        // arguments, so the positional array grows on every hop and no two
        // overrides hashes match.
        let root = tracker(&db, vec![]);
        let middle = tracker(&db, vec![spawned_by(ROOT_PID, "app:build")]);
        let leaf = tracker(
            &db,
            vec![
                spawned_by(ROOT_PID, "app:build"),
                spawned_by(200, "app:build"),
            ],
        );

        root.register_task(ROOT_PID, "app:build".into(), NO_OVERRIDES.into())
            .unwrap();
        assert!(
            middle
                .register_task(200, "app:build".into(), "hello".into())
                .unwrap()
                .is_none(),
            "one nested invocation with different overrides stays allowed"
        );

        let chain = leaf
            .register_task(300, "app:build".into(), "hello-hello".into())
            .unwrap()
            .expect("a third invocation of the same task is a loop whatever its arguments");

        let rendered: Vec<&str> = chain.iter().map(|r| r.task_id.as_str()).collect();
        assert_eq!(rendered, vec!["app:build", "app:build"]);
    }

    #[test]
    fn the_accumulation_bound_counts_ancestors_not_siblings() {
        let db = in_memory_db();
        let sibling_a = tracker(&db, vec![spawned_by(ROOT_PID, "a:deploy")]);
        let sibling_b = tracker(&db, vec![spawned_by(ROOT_PID, "b:deploy")]);
        let child_of_b = tracker(
            &db,
            vec![
                spawned_by(ROOT_PID, "b:deploy"),
                spawned_by(300, "app:build"),
            ],
        );

        // Two siblings hold app:build under different overrides. Neither is an
        // ancestor of child_of_b, so only sibling B's row counts against it.
        sibling_a
            .register_task(200, "app:build".into(), "a".into())
            .unwrap();
        sibling_b
            .register_task(300, "app:build".into(), "b".into())
            .unwrap();

        assert!(
            child_of_b
                .register_task(400, "app:build".into(), "c".into())
                .unwrap()
                .is_none(),
            "a sibling's invocation must not push a descendant over the bound"
        );
    }

    #[test]
    fn allows_a_task_an_ancestor_process_runs_beside_the_spawning_task() {
        let db = in_memory_db();
        // `run-many -t slow nested`: the root runs a:slow and b:nested in
        // parallel, and b:nested shells out to `nx run a:slow`.
        let root = tracker(&db, vec![]);
        let child_of_nested = tracker(&db, vec![spawned_by(ROOT_PID, "b:nested")]);

        root.register_task(ROOT_PID, "a:slow".into(), NO_OVERRIDES.into())
            .unwrap();
        root.register_task(ROOT_PID, "b:nested".into(), NO_OVERRIDES.into())
            .unwrap();

        assert!(
            child_of_nested
                .register_task(200, "a:slow".into(), NO_OVERRIDES.into())
                .unwrap()
                .is_none(),
            "a:slow is a sibling of b:nested in the root, not its ancestor"
        );
    }

    #[test]
    fn counts_every_task_of_a_batch_ancestor() {
        let db = in_memory_db();
        let batch_worker = tracker(&db, vec![]);
        let child_of_batch = tracker(&db, vec![batch(ROOT_PID)]);

        batch_worker
            .register_task(ROOT_PID, "a:build".into(), NO_OVERRIDES.into())
            .unwrap();
        batch_worker
            .register_task(ROOT_PID, "b:build".into(), NO_OVERRIDES.into())
            .unwrap();

        assert!(
            child_of_batch
                .register_task(200, "a:build".into(), NO_OVERRIDES.into())
                .unwrap()
                .is_some(),
            "a batch hop does not say which task spawned it, so any of its tasks may have"
        );
    }
}
