import { fork, ForkOptions, Serializable, SpawnOptions } from 'child_process';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { ProjectGraph } from '../config/project-graph';
import { Task, TaskGraph } from '../config/task-graph';

import { output } from '../utils/output';
import { pruneTaskGraph } from './prune-task-graph';
import { stripIndents } from '../utils/strip-indents';
import { BatchMessageType } from './batch/batch-messages';
import { DefaultTasksRunnerOptions } from './default-tasks-runner';
import { getProcessMetricsService } from './process-metrics-service';
import {
  createPseudoTerminal as createPseudoTerminalWithShutdown,
  PseudoTerminal,
  PseudoTtyProcess,
} from './pseudo-terminal';
import { BatchProcess } from './running-tasks/batch-process';
import {
  NodeChildProcessWithDirectOutput,
  NodeChildProcessWithNonDirectOutput,
} from './running-tasks/node-child-process';
import { RunningTask } from './running-tasks/running-task';
import { registerTaskProcessStart } from './task-io-service';
import { Batch } from './tasks-schedule';
import { getCliPath, getPrintableCommandArgsForTask } from './utils';

const forkScript = join(__dirname, './fork.js');

const workerPath = join(__dirname, './batch/run-batch.js');

export class ForkedProcessTaskRunner {
  cliPath = getCliPath();

  private readonly verbose = process.env.NX_VERBOSE_LOGGING === 'true';
  private processes = new Set<RunningTask | BatchProcess>();
  private processMessageHandler = (message: Serializable) => {
    this.pseudoTerminals.forEach((p) => {
      p.sendMessageToChildren(message);
    });

    this.processes.forEach((p) => {
      if ('connected' in p && p.connected && 'send' in p && p.send) {
        p.send(message);
      }
    });
  };
  private processExitHandler = () => {
    this.cleanup();
    process.off('message', this.processMessageHandler);
  };
  private finishedProcesses = new Set<BatchProcess>();
  private pseudoTerminals = new Set<PseudoTerminal>();

  constructor(
    private readonly options: DefaultTasksRunnerOptions,
    private readonly tuiEnabled: boolean
  ) {}

  async init() {
    this.setupProcessEventListeners();
  }

  // TODO: vsavkin delegate terminal output printing
  public async forkProcessForBatch(
    { id: batchId, executorName, taskGraph: batchTaskGraph }: Batch,
    projectGraph: ProjectGraph,
    fullTaskGraph: TaskGraph,
    env: NodeJS.ProcessEnv,
    printsOutput = true
  ): Promise<BatchProcess> {
    const count = Object.keys(batchTaskGraph.tasks).length;
    if (count > 1) {
      output.logSingleLine(
        `Running ${output.bold(count)} ${output.bold(
          'tasks'
        )} with ${output.bold(executorName)}`
      );
    } else {
      const args = getPrintableCommandArgsForTask(
        Object.values(batchTaskGraph.tasks)[0]
      );
      output.logCommand(args.join(' '));
    }

    const forkOptions: ForkOptions & Pick<SpawnOptions, 'windowsHide'> = {
      windowsHide: true,
      stdio: ['inherit', 'pipe', 'pipe', 'ipc'],
      env: {
        ...env,
        NX_FORKED_TASK_EXECUTOR: 'true',
      },
    };
    const p = fork(workerPath, forkOptions);

    // Register batch worker process with all tasks
    if (p.pid) {
      const taskIds = Object.keys(batchTaskGraph.tasks);
      getProcessMetricsService().registerBatch(batchId, taskIds, p.pid);
    }

    const cp = new BatchProcess(p, executorName, printsOutput, batchId);
    this.processes.add(cp);

    cp.onExit(() => {
      this.processes.delete(cp);
    });

    // Start the tasks
    cp.send({
      type: BatchMessageType.RunTasks,
      executorName,
      projectGraph,
      batchTaskGraph: pruneTaskGraph(batchTaskGraph),
      fullTaskGraph: pruneTaskGraph(fullTaskGraph),
    });

    return cp;
  }

  public cleanUpBatchProcesses() {
    if (this.finishedProcesses.size > 0) {
      this.finishedProcesses.forEach((p) => {
        p.kill();
      });
      this.finishedProcesses.clear();
    }
  }

  public async forkProcessLegacy(
    task: Task,
    {
      temporaryOutputPath,
      streamOutput,
      pipeOutput,
      taskGraph,
      env,
    }: {
      temporaryOutputPath: string;
      streamOutput: boolean;
      pipeOutput: boolean;
      taskGraph: TaskGraph;
      env: NodeJS.ProcessEnv;
    }
  ): Promise<RunningTask> {
    return pipeOutput
      ? this.forkProcessWithPrefixAndNotTTY(task, {
          temporaryOutputPath,
          streamOutput,
          taskGraph,
          env,
        })
      : this.forkProcessDirectOutputCapture(task, {
          temporaryOutputPath,
          streamOutput,
          taskGraph,
          env,
        });
  }

  public async forkProcess(
    task: Task,
    {
      temporaryOutputPath,
      streamOutput,
      taskGraph,
      env,
      disablePseudoTerminal,
    }: {
      temporaryOutputPath: string;
      streamOutput: boolean;
      pipeOutput: boolean;
      taskGraph: TaskGraph;
      env: NodeJS.ProcessEnv;
      disablePseudoTerminal: boolean;
    }
  ): Promise<RunningTask | PseudoTtyProcess> {
    const shouldPrefix =
      streamOutput &&
      process.env.NX_PREFIX_OUTPUT === 'true' &&
      !this.tuiEnabled;

    // streamOutput would be false if we are running multiple targets
    // there's no point in running the commands in a pty if we are not streaming the output
    if (
      PseudoTerminal.isSupported() &&
      !disablePseudoTerminal &&
      (this.tuiEnabled || (streamOutput && !shouldPrefix))
    ) {
      // Use pseudo-terminal for interactive tasks that can support user input
      return this.forkProcessWithPseudoTerminal(task, {
        temporaryOutputPath,
        streamOutput,
        taskGraph,
        env,
      });
    } else {
      // Use non-interactive process with piped output
      // Tradeoff: These tasks cannot support interactivity but can still provide
      // progressive output to the TUI if it's enabled
      return this.forkProcessWithPrefixAndNotTTY(task, {
        temporaryOutputPath,
        streamOutput,
        taskGraph,
        env,
      });
    }
  }

  private async createPseudoTerminal() {
    // Use the helper to ensure shutdown callbacks are registered
    const terminal = createPseudoTerminalWithShutdown(true);

    await terminal.init();

    terminal.onMessageFromChildren((message: Serializable) => {
      if (!process.send) {
        throw new Error(
          'Cannot forward a child message without an IPC channel.'
        );
      }
      process.send(message);
    });

    return terminal;
  }

  private async forkProcessWithPseudoTerminal(
    task: Task,
    {
      temporaryOutputPath,
      streamOutput,
      taskGraph,
      env,
    }: {
      temporaryOutputPath: string;
      streamOutput: boolean;
      taskGraph: TaskGraph;
      env: NodeJS.ProcessEnv;
    }
  ): Promise<PseudoTtyProcess> {
    const childId = task.id;
    const pseudoTerminal = await this.createPseudoTerminal();
    this.pseudoTerminals.add(pseudoTerminal);
    const p = await pseudoTerminal.fork(childId, forkScript, {
      cwd: process.cwd(),
      execArgv: process.execArgv,
      jsEnv: {
        ...env,
        NX_FORKED_TASK_EXECUTOR: 'true',
      },
      quiet: !streamOutput,
      commandLabel: `nx ${getPrintableCommandArgsForTask(task).join(' ')}`,
    });

    // Register forked process for metrics collection
    const pid = p.getPid();
    if (pid) {
      registerTaskProcessStart(task, pid);
    }

    p.send({
      targetDescription: task.target,
      overrides: task.overrides,
      taskGraph: pruneTaskGraph(taskGraph),
      isVerbose: this.verbose,
    });
    this.processes.add(p);

    p.onExit((code, terminalOutput) => {
      if (!this.tuiEnabled && code > 128) {
        process.exit(code);
      }
      this.pseudoTerminals.delete(pseudoTerminal);
      this.processes.delete(p);
      if (!streamOutput) {
        this.options.lifeCycle.printTaskTerminalOutput?.(
          task,
          code === 0 ? 'success' : 'failure',
          terminalOutput
        );
      }
      this.writeTerminalOutput(temporaryOutputPath, terminalOutput);
    });

    return p;
  }

  private forkProcessWithPrefixAndNotTTY(
    task: Task,
    {
      streamOutput,
      temporaryOutputPath,
      taskGraph,
      env,
    }: {
      streamOutput: boolean;
      temporaryOutputPath: string;
      taskGraph: TaskGraph;
      env: NodeJS.ProcessEnv;
    }
  ) {
    try {
      const args = getPrintableCommandArgsForTask(task);
      if (streamOutput) {
        output.logCommand(args.join(' '));
      }

      const forkOptions: ForkOptions & Pick<SpawnOptions, 'windowsHide'> = {
        windowsHide: true,
        stdio: ['inherit', 'pipe', 'pipe', 'ipc'],
        env: {
          ...env,
          NX_FORKED_TASK_EXECUTOR: 'true',
        },
      };
      const p = fork(this.cliPath, forkOptions);

      // Register forked process for metrics collection
      if (p.pid) {
        registerTaskProcessStart(task, p.pid);
      }

      // Send message to run the executor
      p.send({
        targetDescription: task.target,
        overrides: task.overrides,
        taskGraph: pruneTaskGraph(taskGraph),
        isVerbose: this.verbose,
      });

      const cp = new NodeChildProcessWithNonDirectOutput(p, {
        streamOutput,
        prefix: task.target.project,
      });
      this.processes.add(cp);

      cp.onExit((code, terminalOutput) => {
        this.processes.delete(cp);

        if (!streamOutput) {
          this.options.lifeCycle.printTaskTerminalOutput?.(
            task,
            code === 0 ? 'success' : 'failure',
            terminalOutput
          );
        }
        this.writeTerminalOutput(temporaryOutputPath, terminalOutput);
      });

      return cp;
    } catch (e) {
      console.error(e);
      throw e;
    }
  }

  private forkProcessDirectOutputCapture(
    task: Task,
    {
      streamOutput,
      temporaryOutputPath,
      taskGraph,
      env,
    }: {
      streamOutput: boolean;
      temporaryOutputPath: string;
      taskGraph: TaskGraph;
      env: NodeJS.ProcessEnv;
    }
  ) {
    try {
      const args = getPrintableCommandArgsForTask(task);
      if (streamOutput) {
        output.logCommand(args.join(' '));
      }
      const forkOptions: ForkOptions & Pick<SpawnOptions, 'windowsHide'> = {
        windowsHide: true,
        stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
        env: {
          ...env,
          NX_FORKED_TASK_EXECUTOR: 'true',
        },
      };
      const p = fork(this.cliPath, forkOptions);

      // Register forked process for metrics collection
      if (p.pid) {
        registerTaskProcessStart(task, p.pid);
      }

      const cp = new NodeChildProcessWithDirectOutput(p, temporaryOutputPath);

      this.processes.add(cp);

      // Send message to run the executor
      p.send({
        targetDescription: task.target,
        overrides: task.overrides,
        taskGraph: pruneTaskGraph(taskGraph),
        isVerbose: this.verbose,
      });

      cp.onExit((code, signal) => {
        this.processes.delete(cp);
        // we didn't print any output as we were running the command
        // print all the collected output
        try {
          const terminalOutput = cp.getTerminalOutput();
          if (!streamOutput) {
            this.options.lifeCycle.printTaskTerminalOutput?.(
              task,
              code === 0 ? 'success' : 'failure',
              terminalOutput
            );
          }
        } catch (e) {
          console.log(stripIndents`
              Unable to print terminal output for Task "${task.id}".
              Task failed with Exit Code ${code} and Signal "${signal}".

              Received error message:
              ${e instanceof Error ? e.message : String(e)}
            `);
        }
      });

      return cp;
    } catch (e) {
      console.error(e);
      throw e;
    }
  }

  private writeTerminalOutput(outputPath: string, content: string) {
    writeFileSync(outputPath, content);
  }

  async cleanup(signal?: NodeJS.Signals) {
    await Promise.all([...this.processes].map((p) => p.kill(signal)));
    this.cleanUpBatchProcesses();
  }

  private setupProcessEventListeners() {
    // When the nx process gets a message, it will be sent into the task's process
    process.on('message', this.processMessageHandler);

    // Terminate any task processes on exit (sync, last resort).
    // cleanup() is async but the initial signal dispatch is synchronous
    // (killProcessTreeGraceful snapshots and signals before the async
    // grace period). The grace period won't complete here, but each
    // child also has its own sync exit handler as a final fallback.
    process.once('exit', this.processExitHandler);
    // No SIGINT/SIGTERM/SIGHUP handlers here. The orchestrator's
    // setupSignalHandlers() owns signal dispatch and calls FPTR.cleanup()
    // in the direct path; in the forked path the process is detached
    // and never receives these signals from the OS.
  }

  // Long-lived processes (Nx Cloud agents) create a runner per invocation;
  // without this each instance stays reachable from `process` forever.
  // Call only after cleanup(): the exit handler is the last-resort child
  // kill, so it must not be removed while children may still be alive.
  removeProcessEventListeners() {
    process.off('message', this.processMessageHandler);
    process.off('exit', this.processExitHandler);
  }
}
