import type { ProjectGraph } from '../config/project-graph';
import type { Task } from '../config/task-graph';
import { getTargetConfigurationForTask } from './utils';

/**
 * What `runCommandsOptionsForTask` merges, as JSON for the native
 * orchestrator. Undefined unless JSON carries it exactly.
 */
export function runCommandsOptionsJson(
  projectGraph: ProjectGraph,
  task: Task
): string | undefined {
  const targetConfiguration = getTargetConfigurationForTask(task, projectGraph);
  if (targetConfiguration?.executor !== 'nx:run-commands') {
    return undefined;
  }
  const input = {
    overrides: task.overrides,
    configuration:
      task.target.configuration ?? targetConfiguration.defaultConfiguration,
    options: targetConfiguration.options,
    configurations: targetConfiguration.configurations,
  };
  return exactJson(input);
}

/** `input` as JSON, unless JSON cannot carry it exactly */
export function exactJson(input: object): string | undefined {
  let lossy = false;
  let json: string;
  try {
    json = JSON.stringify(input, function (key, value) {
      const raw = this[key];
      // A missing part reads as unset on both sides
      if (this === input && raw === undefined) return raw;
      // `raw !== value` when a toJSON replaced it
      lossy ||= raw !== value || !isJsonValue(raw);
      return value;
    });
  } catch {
    return undefined;
  }
  return lossy ? undefined : json;
}

// A value JSON.stringify writes as it is; it visits items of containers itself
function isJsonValue(value: unknown): boolean {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return true;
    case 'number':
      return Number.isFinite(value) && !Object.is(value, -0);
    case 'object': {
      if (value === null || Array.isArray(value)) return true;
      const proto = Object.getPrototypeOf(value);
      return proto === Object.prototype || proto === null;
    }
    default:
      return false;
  }
}

/**
 * The executor message `run-executor.js` waits for, as JSON without the task
 * graph; undefined for a task `launchTask` runs without forking, unless
 * `forkRunCommands` forks run-commands too
 */
export function forkMessage(
  projectGraph: ProjectGraph,
  task: Task,
  isVerbose: boolean,
  forkRunCommands = false
): string | undefined {
  const executor = getTargetConfigurationForTask(task, projectGraph)?.executor;
  if (
    !executor ||
    executor === 'nx:noop' ||
    (executor === 'nx:run-commands' &&
      !forkRunCommands &&
      process.env.NX_RUN_COMMANDS_DIRECTLY !== 'false')
  ) {
    return undefined;
  }
  return JSON.stringify({
    targetDescription: task.target,
    overrides: task.overrides,
    isVerbose,
  });
}
