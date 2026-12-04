import { writeFileSync } from 'fs';
import { relative } from 'path';
import * as pc from 'picocolors';
import type { OutputStyle } from '../command-line/yargs-utils/shared-options';
import type { ProjectGraph } from '../config/project-graph';
import type { Task, TaskGraph } from '../config/task-graph';
import type {
  ProjectConfiguration,
  TargetConfiguration,
} from '../config/workspace-json-project-json';
import {
  type PlainCommandsPlan,
  planPlainCommands,
  runCommands,
} from '../executors/run-commands/run-commands.impl';
import { isErrorLike } from '../utils/is-error-like';
import { isStaticOutputStyle, output, printsTaskOutput } from '../utils/output';
import { combineOptionsForExecutor, Options } from '../utils/params';
import { workspaceRoot } from '../utils/workspace-root';
import type { DefaultTasksRunnerOptions } from './default-tasks-runner';
import type { ForkedProcessTaskRunner } from './forked-process-task-runner';
import { PseudoTerminal, PseudoTtyProcess } from './pseudo-terminal';
import { getReadyWhenConfig } from './readiness/ready-when';
import { NoopChildProcess } from './running-tasks/noop-child-process';
import { getColor, writePrefixedLines } from './running-tasks/output-prefix';
import type { RunningTask } from './running-tasks/running-task';
import { getEnvVariablesForTask, getForceColorForChild } from './task-env';
import {
  getExecutorForTask,
  getPrintableCommandArgsForTask,
  getTargetConfigurationForTask,
  shouldStreamOutput,
} from './utils';

/** What starting a task's process reads from the orchestrator running it. */
export interface TaskLaunchContext {
  options: DefaultTasksRunnerOptions;
  projectGraph: ProjectGraph;
  projects: Record<string, ProjectConfiguration>;
  fullTaskGraph: TaskGraph;
  tuiEnabled: boolean;
  initiatingProject: string | null | undefined;
  initiatingTasks: Task[];
  forkedProcessTaskRunner: ForkedProcessTaskRunner;
  /** Tasks whose runner already owns the write to their terminal output path */
  tasksWithPersistedOutput: Set<string>;
  runningRunCommandsTasks: Map<string, RunningTask>;
  /** The native orchestrator holds the TUI, so it can run pty tasks itself */
  nativeTui?: boolean;
}

export interface TaskLaunchSettings {
  pipeOutput: boolean;
  temporaryOutputPath: string;
  streamOutput: boolean;
  env: NodeJS.ProcessEnv;
}

/**
 * The output handling and env a task starts with. A continuous task streams
 * whatever the output style prints: `SummaryTerminalOutputLifeCycle` reports
 * only at `endCommand`, which never runs for a task that does not end, so
 * streaming is the only channel it has.
 */
export async function getTaskLaunchSettings(
  context: TaskLaunchContext & {
    specifiedOutputStyle: OutputStyle | undefined;
    resolvedOutputStyle: OutputStyle;
    temporaryOutputPath: (task: Task) => string;
  },
  task: Task,
  taskSpecificEnv: NodeJS.ProcessEnv,
  continuous: boolean
): Promise<TaskLaunchSettings> {
  const pipeOutput = await pipeOutputCapture(context, task);
  const temporaryOutputPath = context.temporaryOutputPath(task);
  // `summary` prints log paths rather than logs, and `shouldStreamOutput`
  // would otherwise stream the initiating project's output in full - the one
  // task a run-one is most likely to have.
  const streamOutput =
    isStaticOutputStyle(context.specifiedOutputStyle) ||
    (!continuous && !printsTaskOutput(context.resolvedOutputStyle))
      ? false
      : shouldStreamOutput(task, context.initiatingProject);
  const env = pipeOutput
    ? getEnvVariablesForTask(
        task,
        taskSpecificEnv,
        getForceColorForChild(),
        context.options.skipNxCache,
        context.options.captureStderr,
        null,
        null
      )
    : getEnvVariablesForTask(
        task,
        taskSpecificEnv,
        undefined,
        context.options.skipNxCache,
        context.options.captureStderr,
        temporaryOutputPath,
        streamOutput
      );
  return { pipeOutput, temporaryOutputPath, streamOutput, env };
}

function runCommandsOptionsForTask(
  context: TaskLaunchContext,
  task: Task,
  targetConfiguration: TargetConfiguration
) {
  const { schema } = getExecutorForTask(task, context.projects);
  return combineOptionsForExecutor(
    task.overrides as Options,
    task.target.configuration ?? targetConfiguration.defaultConfiguration ?? '',
    targetConfiguration,
    schema,
    task.target.project,
    relative(task.projectRoot ?? workspaceRoot, process.cwd()),
    process.env.NX_VERBOSE_LOGGING === 'true'
  );
}

/**
 * `launchTask`'s run-commands path as commands for the native orchestrator to
 * spawn: plain child processes, or with the TUI one command on a pty.
 * Undefined otherwise. `ahead`: planned before the task starts, so a task whose
 * planning warns is left to plan again at its start.
 */
export function planNativeRunCommands(
  context: TaskLaunchContext,
  task: Task,
  streamOutput: boolean,
  env: NodeJS.ProcessEnv,
  isLastTask: boolean,
  ahead = false
): (PlainCommandsPlan & { streamOutput: boolean }) | undefined {
  const pty = context.tuiEnabled;
  if (
    (pty
      ? !context.nativeTui ||
        process.env.NX_NATIVE_COMMAND_RUNNER === 'false' ||
        !PseudoTerminal.isSupported()
      : isLastTask) ||
    task.continuous ||
    process.env.NX_RUN_COMMANDS_DIRECTLY === 'false' ||
    (streamOutput && process.env.NX_PREFIX_OUTPUT === 'true')
  ) {
    return undefined;
  }
  const targetConfiguration = getTargetConfigurationForTask(
    task,
    context.projectGraph
  );
  if (targetConfiguration?.executor !== 'nx:run-commands') {
    return undefined;
  }
  let plan: PlainCommandsPlan | undefined;
  const warnings: string[] = [];
  try {
    plan = planPlainCommands(
      {
        ...runCommandsOptionsForTask(context, task, targetConfiguration),
        usePty: false,
        streamOutput,
      },
      task.id,
      workspaceRoot,
      env,
      pty || ahead ? (message) => warnings.push(message) : undefined
    );
  } catch {
    // `launchTask` reports it
    return undefined;
  }
  if (!plan) return undefined;
  if (ahead && warnings.length > 0) return undefined;
  if (pty) {
    // Several commands, or warnings for the task's terminal, stay in JS
    if (plan.commands.length !== 1 || warnings.length > 0) return undefined;
    plan.pty = true;
  }
  if (streamOutput) {
    output.logCommand(getPrintableCommandArgsForTask(task).join(' '));
  }
  return { ...plan, streamOutput };
}

/**
 * Starts a task's process: `nx:run-commands` in this process, `nx:noop` not at
 * all, anything else in a forked executor. `isLastTask` reads whether nothing
 * else will run alongside it, which lets run-commands use a pseudo terminal.
 */
export async function launchTask(
  context: TaskLaunchContext,
  task: Task,
  streamOutput: boolean,
  env: { [p: string]: string | undefined; TZ?: string },
  temporaryOutputPath: string,
  pipeOutput: boolean,
  isLastTask: () => boolean
): Promise<RunningTask> {
  const { options, tuiEnabled } = context;
  const shouldPrefix =
    streamOutput && process.env.NX_PREFIX_OUTPUT === 'true' && !tuiEnabled;
  const targetConfiguration = getTargetConfigurationForTask(
    task,
    context.projectGraph
  );
  if (!targetConfiguration) {
    throw new Error(
      `Cannot find target "${task.target.target}" for task "${task.id}".`
    );
  }
  if (
    process.env.NX_RUN_COMMANDS_DIRECTLY !== 'false' &&
    targetConfiguration.executor === 'nx:run-commands'
  ) {
    try {
      const combinedOptions = runCommandsOptionsForTask(
        context,
        task,
        targetConfiguration
      );
      if (streamOutput) {
        const args = getPrintableCommandArgsForTask(task);
        output.logCommand(args.join(' '));
      }
      const runCommandsOptions = {
        ...combinedOptions,
        usePty: tuiEnabled || isLastTask(),
        streamOutput: streamOutput && !shouldPrefix,
      };

      // The TUI discards stderr, so run-commands warnings go to the task output
      const warnings: string[] = [];
      // As in a forked run, run-commands builds its env on the task env
      const runningTask = await runCommands(
        runCommandsOptions,
        {
          root: workspaceRoot, // only root is needed in runCommands
        } as any,
        task,
        env,
        tuiEnabled ? (message) => warnings.push(message) : undefined
      );

      context.runningRunCommandsTasks.set(task.id, runningTask);
      runningTask.onExit(() => {
        context.runningRunCommandsTasks.delete(task.id);
      });

      if (shouldPrefix) {
        const color = getColor(task.target.project);
        const formattedPrefix = pc.bold(color(`${task.target.project}:`));
        runningTask.onOutput((chunk) => {
          writePrefixedLines(chunk, formattedPrefix);
        });
      } else if (tuiEnabled) {
        if (runningTask instanceof PseudoTtyProcess) {
          // This is an external of a the pseudo terminal where a task is running and can be passed to the TUI
          options.lifeCycle.registerRunningTask?.(
            task.id,
            runningTask.getPtyHandles()
          );
          runningTask.onOutput((output) => {
            options.lifeCycle.appendTaskOutput?.(task.id, output, true);
          });
        } else {
          options.lifeCycle.registerRunningTaskWithEmptyParser?.(task.id);
          runningTask.onOutput((output) => {
            options.lifeCycle.appendTaskOutput?.(task.id, output, false);
          });
        }
        for (const warning of warnings) {
          options.lifeCycle.appendTaskOutput?.(
            task.id,
            `${pc.yellow(warning)}\r\n`,
            false
          );
        }
      }

      runningTask.onExit((code, terminalOutput) => {
        if (!streamOutput && !shouldPrefix) {
          options.lifeCycle.printTaskTerminalOutput?.(
            task,
            code === 0 ? 'success' : 'failure',
            terminalOutput
          );
        }
        // A continuous task never reaches postRunSteps, so exiting is its
        // only chance to leave its output on disk. A discrete one is written
        // there instead, whatever its output style — writing here too would
        // just duplicate it.
        if (task.continuous) {
          writeFileSync(temporaryOutputPath, terminalOutput);
        }
      });

      return runningTask;
    } catch (e) {
      if (process.env.NX_VERBOSE_LOGGING === 'true') {
        console.error(e);
      } else {
        console.error(isErrorLike(e) ? e.message : e);
      }
      const terminalOutput = isErrorLike(e) ? (e.stack ?? e.message) : '';
      writeFileSync(temporaryOutputPath, terminalOutput);
      context.tasksWithPersistedOutput.add(task.id);
      return new NoopChildProcess({
        code: 1,
        terminalOutput,
      });
    }
  } else if (targetConfiguration.executor === 'nx:noop') {
    writeFileSync(temporaryOutputPath, '');
    context.tasksWithPersistedOutput.add(task.id);
    return new NoopChildProcess({
      code: 0,
      terminalOutput: '',
    });
  } else {
    // cache prep
    const runningTask = await launchTaskInForkedProcess(
      context,
      task,
      env,
      pipeOutput,
      temporaryOutputPath,
      streamOutput
    );
    // Every forked path leaves the file behind whatever the output style:
    // the pseudo-terminal and prefixed processes write it when they exit,
    // the direct-output capture has the child write it itself, and the
    // fork-failure fallback writes the error. Continuous tasks depend on
    // that — they never reach postRunSteps.
    context.tasksWithPersistedOutput.add(task.id);
    if (tuiEnabled) {
      if (runningTask instanceof PseudoTtyProcess) {
        // This is an external of a the pseudo terminal where a task is running and can be passed to the TUI
        options.lifeCycle.registerRunningTask?.(
          task.id,
          runningTask.getPtyHandles()
        );
        runningTask.onOutput((output) => {
          options.lifeCycle.appendTaskOutput?.(task.id, output, true);
        });
      } else if (
        'onOutput' in runningTask &&
        typeof runningTask.onOutput === 'function'
      ) {
        // Register task that can provide progressive output but isn't interactive (e.g., NodeChildProcessWithNonDirectOutput)
        options.lifeCycle.registerRunningTaskWithEmptyParser?.(task.id);
        runningTask.onOutput((output) => {
          options.lifeCycle.appendTaskOutput?.(task.id, output, false);
        });
      } else {
        // Fallback for tasks that don't support progressive output
        options.lifeCycle.registerRunningTaskWithEmptyParser?.(task.id);
      }
    }

    return runningTask;
  }
}

export async function launchTaskInForkedProcess(
  context: TaskLaunchContext,
  task: Task,
  env: NodeJS.ProcessEnv,
  pipeOutput: boolean,
  temporaryOutputPath: string,
  streamOutput: boolean
) {
  try {
    const usePtyFork = process.env.NX_NATIVE_COMMAND_RUNNER !== 'false';

    // Disable the pseudo terminal if this is a run-many or for a continuous
    // dependency of a run-one, which would contend with the initiating task
    // for the terminal
    const disablePseudoTerminal =
      !context.tuiEnabled &&
      (!context.initiatingProject ||
        (!!task.continuous &&
          !context.initiatingTasks.some((t) => t.id === task.id)));
    // The full graph lets an executor see dependencies other agents ran
    const childProcess = usePtyFork
      ? await context.forkedProcessTaskRunner.forkProcess(task, {
          temporaryOutputPath,
          streamOutput,
          pipeOutput,
          taskGraph: context.fullTaskGraph,
          env,
          disablePseudoTerminal,
        })
      : await context.forkedProcessTaskRunner.forkProcessLegacy(task, {
          temporaryOutputPath,
          streamOutput,
          pipeOutput,
          taskGraph: context.fullTaskGraph,
          env,
        });

    return childProcess;
  } catch (e) {
    if (process.env.NX_VERBOSE_LOGGING === 'true') {
      console.error(e);
    }
    const terminalOutput = isErrorLike(e) ? (e.stack ?? e.message) : '';
    // No process ever started, so nothing else will write the file. Record
    // why, so the task's terminal output path resolves to the fork error
    // rather than to nothing.
    writeFileSync(temporaryOutputPath, terminalOutput);
    return new NoopChildProcess({
      code: 1,
      terminalOutput,
    });
  }
}

export async function pipeOutputCapture(
  context: Pick<TaskLaunchContext, 'projectGraph' | 'projects' | 'tuiEnabled'>,
  task: Task
) {
  try {
    if (process.env.NX_NATIVE_COMMAND_RUNNER !== 'false') {
      return true;
    }

    // The log probe reads the captured output. Read from the config, because
    // the probe resolves against the env that depends on this
    const readyWhen = getReadyWhenConfig(task, context.projectGraph);
    if (
      typeof readyWhen === 'object' &&
      readyWhen &&
      'logMatches' in readyWhen
    ) {
      return true;
    }

    // When TUI is enabled, we need to use pipe output capture to support
    // progressive output streaming via the onOutput callback
    if (context.tuiEnabled) {
      return true;
    }

    const { schema } = getExecutorForTask(task, context.projects);

    return (
      schema.outputCapture === 'pipe' || process.env.NX_STREAM_OUTPUT === 'true'
    );
  } catch (e) {
    return false;
  }
}
