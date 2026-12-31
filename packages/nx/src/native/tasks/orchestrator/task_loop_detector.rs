//! A task that invokes itself, found through `NX_INVOCATION_ANCESTORS`

use super::invocation_ancestors::{
    InvocationAncestor, InvocationLoop, find_invocation_loop, invocation_ancestors,
};
use super::*;

pub(super) struct TaskLoopDetector {
    ancestors: Vec<InvocationAncestor>,
    workspace_root: String,
    graph: Arc<IndexedTaskGraph>,
    statics: Rc<PerTask<TaskStatic>>,
}

impl TaskLoopDetector {
    pub(super) fn new(
        process_env: &ProcessEnv,
        workspace_root: String,
        graph: Arc<IndexedTaskGraph>,
        statics: Rc<PerTask<TaskStatic>>,
    ) -> Self {
        Self {
            ancestors: invocation_ancestors(&process_env.0),
            workspace_root,
            graph,
            statics,
        }
    }

    pub(super) fn detect(&self, task: TaskIdx) -> Option<InvocationLoop> {
        find_invocation_loop(
            self.graph.id(task),
            &self.statics[task].overrides_hash,
            &self.workspace_root,
            &self.ancestors,
        )
    }
}

impl Orchestrator {
    pub(super) async fn check_task_invocation_loop(&self, idx: TaskIdx) -> anyhow::Result<()> {
        if let Some(invocation_loop) = self.loop_detector.detect(idx) {
            self.calls()
                .report_invocation_loop(&invocation_loop, &self.graph[idx])
                .await?;
        }
        Ok(())
    }
}
