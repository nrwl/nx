import {
  CompleteBatchExecutionMessage,
  BatchMessage,
  BatchMessageType,
  CompleteTaskMessage,
  BatchResults,
} from './batch-messages';
import { workspaceRoot } from '../../utils/workspace-root';
import { combineOptionsForExecutor, Options } from '../../utils/params';
import { TaskGraph } from '../../config/task-graph';
import { ExecutorContext } from '../../config/misc-interfaces';
import { readProjectsConfigurationFromProjectGraph } from '../../project-graph/project-graph';
import { readNxJson } from '../../config/configuration';
import { isAsyncIterator } from '../../utils/async-iterator';
import { output } from '../../utils/output';
import { isErrorLike } from '../../utils/is-error-like';
import {
  getExecutorInformation,
  parseExecutor,
} from '../../command-line/run/executor-utils';
import { ProjectConfiguration } from '../../config/workspace-json-project-json';
import { ProjectGraph } from '../../config/project-graph';

// Batch workers are inside an Nx run just like task workers (see
// bin/run-executor.ts) — mark it so nested tooling can detect Nx.
process.env.NX_CLI_SET = 'true';

function sendToParent(
  message: CompleteTaskMessage | CompleteBatchExecutionMessage
) {
  if (!process.send) {
    throw new Error('The batch worker has no IPC channel to its parent.');
  }
  process.send(message);
}

function getBatchExecutor(
  executorName: string,
  projects: Record<string, ProjectConfiguration>
) {
  const [nodeModule, exportName] = parseExecutor(executorName);
  return getExecutorInformation(
    nodeModule,
    exportName,
    workspaceRoot,
    projects
  );
}

async function runTasks(
  executorName: string,
  projectGraph: ProjectGraph,
  batchTaskGraph: TaskGraph,
  fullTaskGraph: TaskGraph
) {
  const input: Record<string, any> = {};
  const projectsConfigurations =
    readProjectsConfigurationFromProjectGraph(projectGraph);
  const nxJsonConfiguration = readNxJson();
  const batchExecutor = getBatchExecutor(
    executorName,
    projectsConfigurations.projects
  );
  const tasks = Object.values(batchTaskGraph.tasks);
  const context: ExecutorContext = {
    root: workspaceRoot,
    cwd: process.cwd(),
    projectsConfigurations,
    nxJsonConfiguration,
    isVerbose: false,
    projectGraph,
    taskGraph: fullTaskGraph,
  };

  try {
    for (const task of tasks) {
      const projectConfiguration =
        projectsConfigurations.projects[task.target.project];
      const targetConfiguration =
        projectConfiguration.targets?.[task.target.target];
      if (!targetConfiguration) {
        throw new Error(
          `Cannot find target "${task.target.target}" for task "${task.id}".`
        );
      }
      input[task.id] = combineOptionsForExecutor(
        task.overrides as Options,
        task.target.configuration ?? '',
        targetConfiguration,
        batchExecutor.schema,
        null,
        process.cwd()
      );
    }

    if (!batchExecutor.batchImplementationFactory) {
      throw new Error(`"${executorName}" does not support batch execution`);
    }
    const results = await batchExecutor.batchImplementationFactory()(
      batchTaskGraph,
      input,
      tasks[tasks.length - 1].overrides,
      context
    );

    if (typeof results !== 'object') {
      throw new Error(`"${executorName} returned invalid results: ${results}`);
    }

    if (isAsyncIterator(results)) {
      const batchResults: BatchResults = {};

      do {
        const current = await results.next();

        if (!current.done) {
          batchResults[current.value.task] = current.value.result;
          sendToParent({
            type: BatchMessageType.CompleteTask,
            task: current.value.task,
            result: current.value.result,
          } as CompleteTaskMessage);
        } else {
          break;
        }
      } while (true);

      return batchResults;
    }

    return results;
  } catch (e) {
    const isVerbose = tasks[0].overrides.verbose;
    console.error(isVerbose || !isErrorLike(e) ? e : e.message);
    // `process.exit` does not wait for pipe writes, so the reason this worker
    // died could otherwise be the one line that never arrives.
    await output.drain();
    process.exit(1);
  }
}

process.on('message', async (message: BatchMessage) => {
  switch (message.type) {
    case BatchMessageType.RunTasks: {
      const results = await runTasks(
        message.executorName,
        message.projectGraph,
        message.batchTaskGraph,
        message.fullTaskGraph
      );
      await output.drain();
      sendToParent({
        type: BatchMessageType.CompleteBatchExecution,
        results,
      } as CompleteBatchExecutionMessage);
    }
  }
});
