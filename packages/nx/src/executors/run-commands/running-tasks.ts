import * as pc from 'picocolors';
import { ChildProcessByStdio, spawn, Serializable } from 'child_process';
import type { Readable } from 'stream';
import { env as appendLocalEnv } from 'npm-run-path';
import { isAbsolute, join } from 'path';
import { ExecutorContext } from '../../config/misc-interfaces';
import {
  IS_WASM,
  killProcessTree,
  killProcessTreeGraceful,
  LogMatcher,
} from '../../native';
import {
  createPseudoTerminal,
  PseudoTerminal,
  PseudoTtyProcess,
} from '../../tasks-runner/pseudo-terminal';
import { RunningTask } from '../../tasks-runner/running-tasks/running-task';
import {
  loadAndExpandDotEnvFile,
  unloadDotEnvFile,
} from '../../tasks-runner/task-env';
import { readEnv } from '../../tasks-runner/tokens';
import type { Task } from '../../config/task-graph';
import { registerTaskProcessStart } from '../../tasks-runner/task-io-service';
import { hasExited, whenStdioClosed } from '../../utils/child-process';
import { signalToCode } from '../../utils/exit-codes';
import { output as cliOutput } from '../../utils/output';
import {
  NormalizedRunCommandsOptions,
  RunCommandsCommandOptions,
} from './run-commands.impl';

/**
 * The one place this file puts task output on the terminal.
 *
 * Deliberately write-only: recording a chunk and printing it are separate steps
 * whose ORDER matters at some call sites - the data handlers notify output
 * listeners between the two - so a helper that bundled them would silently
 * reorder the terminal write relative to those listeners. What is worth
 * funnelling is the write itself, because it carries an invariant: anything
 * reaching the terminal has to go through `cliOutput` or
 * {@link CLIOutput.atLineStart} goes stale, and `addColorAndPrefix` splits on
 * newlines without ever appending one, so these chunks routinely end mid-line.
 */
function streamChunk(
  chunk: string,
  streamOutput: boolean | undefined,
  target: NodeJS.WriteStream = process.stdout
) {
  if (streamOutput) {
    cliOutput.writeTaskOutputChunk(chunk, target);
  }
}

/**
 * The non-zero-exit warning, emitted from three call sites that each keep their
 * output in a different accumulator. Deliberately has no trailing newline, so
 * whatever prints next has to account for the cursor being mid-line.
 */
function commandExitedNonZeroWarning(command: string): string {
  return `Warning: command "${command}" exited with non-zero status code`;
}

function commandsExitedBeforeReadyWarning(
  commands: RunningNodeProcess[],
  readyWhenStatus: { stringToMatch: string; found: boolean }[]
): string {
  const exited =
    commands.length === 1 ? `command "${commands[0].command}"` : 'all commands';
  const missing = readyWhenStatus
    .filter(({ found }) => !found)
    .map(({ stringToMatch }) => `"${stringToMatch}"`)
    .join(', ');
  return `Warning: ${exited} exited before printing the readyWhen text ${missing}`;
}

export class ParallelRunningTasks implements RunningTask {
  private readonly childProcesses: RunningNodeProcess[];
  private readyWhenStatus: { stringToMatch: string; found: boolean }[];
  private readonly streamOutput: boolean | undefined;

  private exitCallbacks: Array<(code: number, terminalOutput: string) => void> =
    [];
  private outputCallbacks: Array<(terminalOutput: string) => void> = [];

  // Memoized exit so late getResults()/onExit() callers don't hang.
  private exited = false;
  private exitCode = 0;
  private exitTerminalOutput = '';
  // A command Nx stopped did not fail, so it gets no non-zero warning.
  private killed = false;

  constructor(
    options: NormalizedRunCommandsOptions,
    context: ExecutorContext,
    task: Pick<Task, 'id' | 'ultracache'>,
    baseEnv?: NodeJS.ProcessEnv
  ) {
    this.childProcesses = options.commands.map(
      (commandConfig) =>
        new RunningNodeProcess(
          commandConfig,
          options.color,
          calculateCwd(options.cwd, context),
          options.env ?? {},
          options.readyWhenStatus,
          options.streamOutput,
          options.envFile,
          task,
          baseEnv
        )
    );
    this.readyWhenStatus = options.readyWhenStatus;
    this.streamOutput = options.streamOutput;

    this.run();
  }

  async getResults(): Promise<{ code: number; terminalOutput: string }> {
    if (this.exited) {
      return { code: this.exitCode, terminalOutput: this.exitTerminalOutput };
    }
    return new Promise((res) => {
      this.onExit((code, terminalOutput) => {
        res({ code, terminalOutput });
      });
    });
  }

  onOutput(cb: (terminalOutput: string) => void) {
    this.outputCallbacks.push(cb);
  }

  onExit(cb: (code: number, terminalOutput: string) => void): void {
    if (this.exited) {
      cb(this.exitCode, this.exitTerminalOutput);
      return;
    }
    this.exitCallbacks.push(cb);
  }

  send(message: Serializable): void {
    for (const childProcess of this.childProcesses) {
      childProcess.send(message);
    }
  }

  async kill(signal?: NodeJS.Signals): Promise<void> {
    this.killed = true;
    await Promise.allSettled(this.childProcesses.map((p) => p.kill(signal)));
  }

  private emitExit(code: number, terminalOutput: string): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    this.exitTerminalOutput = terminalOutput;
    for (const cb of this.exitCallbacks) {
      cb(code, terminalOutput);
    }
  }

  private async run() {
    if (this.readyWhenStatus.length) {
      const settled = await Promise.race([
        ...this.childProcesses.map(
          (childProcess) =>
            new Promise<{
              childProcess: RunningNodeProcess;
              result: { code: number; terminalOutput: string };
            }>((res) => {
              childProcess.onOutput((terminalOutput) => {
                for (const cb of this.outputCallbacks) {
                  cb(terminalOutput);
                }
              });
              childProcess.onExit((code, terminalOutput) => {
                // A failed command reports only once its output is read, so
                // readyWhen text a sibling prints meanwhile must not hide it.
                if (
                  code === 0 &&
                  this.childProcesses.some(
                    (p) => p !== childProcess && p.exitedWithFailure
                  )
                ) {
                  return;
                }
                res({
                  childProcess,
                  result: { code, terminalOutput },
                });
              });
            })
        ),
        Promise.all(
          this.childProcesses.map((childProcess) =>
            childProcess.outputWhenClosed()
          )
        ).then((outputs) => ({ outputsOfExitedCommands: outputs })),
      ]);

      if ('outputsOfExitedCommands' in settled) {
        const warning = commandsExitedBeforeReadyWarning(
          this.childProcesses,
          this.readyWhenStatus
        );
        for (const cb of this.outputCallbacks) {
          cb(warning);
        }
        streamChunk(warning, this.streamOutput, process.stderr);
        this.emitExit(
          1,
          settled.outputsOfExitedCommands.join('\r\n') + warning
        );
        return;
      }

      let {
        childProcess,
        result: { code, terminalOutput },
      } = settled;

      if (code !== 0 && !this.killed) {
        const warning = commandExitedNonZeroWarning(childProcess.command);
        terminalOutput += warning;
        streamChunk(warning, this.streamOutput, process.stderr);
      }

      this.emitExit(code, terminalOutput);
    } else {
      const runningProcesses = new Set<RunningNodeProcess>();
      let failedProcess = null as RunningNodeProcess | null;
      const terminalOutputs = new Map<RunningNodeProcess, string>();
      const failFast = (childProcess: RunningNodeProcess) => {
        if (failedProcess) return;
        failedProcess = childProcess;
        this.terminateRemainingProcesses(runningProcesses, childProcess);
      };

      await Promise.allSettled(
        this.childProcesses.map(async (childProcess) => {
          runningProcesses.add(childProcess);

          childProcess.onOutput((terminalOutput) => {
            for (const cb of this.outputCallbacks) {
              cb(terminalOutput);
            }
          });
          // Results wait for the output to drain, which a descendant holding
          // the pipes can stretch to a second.
          childProcess.onFailedExit(() => failFast(childProcess));

          const { code, terminalOutput } = await childProcess.getResults();
          terminalOutputs.set(childProcess, terminalOutput);

          if (code !== 0) {
            failFast(childProcess);
          }

          runningProcesses.delete(childProcess);
        })
      );

      let terminalOutput = Array.from(terminalOutputs.values()).join('\r\n');

      if (failedProcess) {
        if (!this.killed) {
          const warning = commandExitedNonZeroWarning(failedProcess.command);
          terminalOutput += warning;
          streamChunk(warning, this.streamOutput, process.stderr);
        }

        this.emitExit(1, terminalOutput);
      } else {
        this.emitExit(0, terminalOutput);
      }
    }
  }

  private terminateRemainingProcesses(
    runningProcesses: Set<RunningNodeProcess>,
    failedProcess: RunningNodeProcess
  ): void {
    const processesToTerminate = [...runningProcesses].filter(
      (p) => p !== failedProcess
    );
    for (const process of processesToTerminate) {
      runningProcesses.delete(process);
      process.kill('SIGTERM').catch(() => {});
    }
  }
}

export class SeriallyRunningTasks implements RunningTask {
  private terminalOutputChunks: string[] = [];
  private currentProcess: RunningTask | PseudoTtyProcess | null = null;
  private exitCallbacks: Array<(code: number, terminalOutput: string) => void> =
    [];
  private code = 0;
  private error: any;
  private outputCallbacks: Array<
    (terminalOutput: string, isCommandHeader?: boolean) => void
  > = [];
  // A command can be killed after it exits, while its output drains. The
  // signal then reaches no process, so this is what stops the next command.
  private killSignal: NodeJS.Signals | null = null;

  // Memoized exit so late getResults()/onExit() callers don't hang.
  private exited = false;
  private exitTerminalOutput = '';

  constructor(
    options: NormalizedRunCommandsOptions,
    context: ExecutorContext,
    private readonly tuiEnabled: boolean,
    private readonly task: Pick<Task, 'id' | 'ultracache'>,
    private readonly baseEnv?: NodeJS.ProcessEnv
  ) {
    this.run(options, context)
      .catch((e) => {
        this.error = e;
        this.code = 1;
        const message = e?.message ?? String(e);
        this.terminalOutputChunks.push(message);
        for (const cb of this.outputCallbacks) {
          cb(message);
        }
        streamChunk(message, options.streamOutput, process.stderr);
      })
      .finally(() => {
        const terminalOutput = this.terminalOutputChunks.join('');
        this.terminalOutputChunks = [];
        this.emitExit(terminalOutput);
      });
  }

  private emitExit(terminalOutput: string): void {
    if (this.exited) return;
    this.exited = true;
    this.exitTerminalOutput = terminalOutput;
    for (const cb of this.exitCallbacks) {
      cb(this.code, terminalOutput);
    }
  }

  getResults(): Promise<{ code: number; terminalOutput: string }> {
    if (this.exited) {
      if (this.error) {
        return Promise.reject(this.error);
      }
      return Promise.resolve({
        code: this.code,
        terminalOutput: this.exitTerminalOutput,
      });
    }
    return new Promise((res, rej) => {
      this.onExit((code, terminalOutput) => {
        if (this.error) {
          rej(this.error);
        } else {
          res({ code, terminalOutput });
        }
      });
    });
  }

  onExit(cb: (code: number, terminalOutput: string) => void): void {
    if (this.exited) {
      cb(this.code, this.exitTerminalOutput);
      return;
    }
    this.exitCallbacks.push(cb);
  }

  onOutput(cb: (terminalOutput: string, isCommandHeader?: boolean) => void) {
    this.outputCallbacks.push(cb);
  }

  send(message: Serializable): void {
    throw new Error('Not implemented');
  }

  kill(signal?: NodeJS.Signals) {
    this.killSignal = signal ?? 'SIGTERM';
    return this.currentProcess?.kill(signal);
  }

  private async run(
    options: NormalizedRunCommandsOptions,
    context: ExecutorContext
  ) {
    for (const c of options.commands) {
      if (this.killSignal) {
        this.code = signalToCode(this.killSignal);
        break;
      }
      const childProcess = await this.createProcess(
        c,
        options.color,
        calculateCwd(options.cwd, context),
        options.processEnv ?? options.env ?? {},
        this.task,
        options.usePty,
        options.streamOutput,
        options.tty,
        options.envFile,
        this.baseEnv
      );
      this.currentProcess = childProcess;

      childProcess.onOutput((output: string, isCommandHeader?: boolean) => {
        for (const cb of this.outputCallbacks) {
          cb(output, isCommandHeader);
        }
      });

      let { code, terminalOutput } = await childProcess.getResults();
      this.terminalOutputChunks.push(terminalOutput);
      this.code = code;
      if (code !== 0) {
        if (!this.killSignal) {
          const warning = commandExitedNonZeroWarning(c.command);
          streamChunk(warning, options.streamOutput, process.stderr);
          this.terminalOutputChunks.push(warning);
        }

        // Stop running commands
        break;
      }
    }
  }

  private async createProcess(
    commandConfig: RunCommandsCommandOptions,
    color: boolean | undefined,
    cwd: string,
    env: Record<string, string>,
    task: Pick<Task, 'id' | 'ultracache'>,
    usePty: boolean = true,
    streamOutput: boolean = true,
    tty: boolean | undefined,
    envFile?: string,
    baseEnv?: NodeJS.ProcessEnv
  ): Promise<PseudoTtyProcess | RunningNodeProcess> {
    // The rust runCommand is always a tty, so it will not look nice in parallel and if we need prefixes
    // currently does not work properly in windows
    if (
      process.env.NX_NATIVE_COMMAND_RUNNER !== 'false' &&
      !commandConfig.prefix &&
      usePty &&
      PseudoTerminal.isSupported()
    ) {
      const pseudoTerminal = createPseudoTerminal();
      registerProcessListener(this, pseudoTerminal);

      const pseudoTtyProcess = await createProcessWithPseudoTty(
        pseudoTerminal,
        commandConfig,
        color,
        cwd,
        env,
        streamOutput,
        tty,
        envFile,
        baseEnv
      );

      // Register process for metrics collection (direct run-commands execution)
      // Skip registration if we're in a forked executor - the fork wrapper already registered
      const pid = pseudoTtyProcess.getPid();
      if (pid && !process.env.NX_FORKED_TASK_EXECUTOR) {
        registerTaskProcessStart(task, pid);
      }

      return pseudoTtyProcess;
    }

    return new RunningNodeProcess(
      commandConfig,
      color,
      cwd,
      env,
      [],
      streamOutput,
      envFile,
      task,
      baseEnv
    );
  }
}

// Running children share one process listener per event instead of adding one
// each. The listeners are removed once the last child exits: a signal handler
// left behind would stop a forked executor from exiting on that signal.
const runningNodeProcesses = new Set<RunningNodeProcess>();

function killRunningNodeProcessesOnExit() {
  for (const runningNodeProcess of runningNodeProcesses) {
    runningNodeProcess.killOnExit();
  }
}

function terminateRunningNodeProcesses() {
  for (const runningNodeProcess of runningNodeProcesses) {
    runningNodeProcess.kill('SIGTERM');
  }
}

function trackRunningNodeProcess(runningNodeProcess: RunningNodeProcess) {
  if (runningNodeProcesses.size === 0) {
    process.on('exit', killRunningNodeProcessesOnExit);
    // In the direct path, detached children don't get OS SIGINT (own process
    // group via setsid); the orchestrator's cleanup() sends SIGTERM via
    // killProcessTreeGraceful. Signal handlers here are only needed in the
    // forked path where there's no orchestrator to dispatch signals.
    if (process.env.NX_FORKED_TASK_EXECUTOR) {
      process.on('SIGINT', terminateRunningNodeProcesses);
      process.on('SIGTERM', terminateRunningNodeProcesses);
      process.on('SIGHUP', terminateRunningNodeProcesses);
    }
  }
  runningNodeProcesses.add(runningNodeProcess);
}

function untrackRunningNodeProcess(runningNodeProcess: RunningNodeProcess) {
  if (
    !runningNodeProcesses.delete(runningNodeProcess) ||
    runningNodeProcesses.size > 0
  ) {
    return;
  }
  process.removeListener('exit', killRunningNodeProcessesOnExit);
  process.removeListener('SIGINT', terminateRunningNodeProcesses);
  process.removeListener('SIGTERM', terminateRunningNodeProcesses);
  process.removeListener('SIGHUP', terminateRunningNodeProcesses);
}

class RunningNodeProcess implements RunningTask {
  /** This class's writes, funnelled through {@link streamChunk}. */
  private stream(chunk: string, target: NodeJS.WriteStream = process.stdout) {
    streamChunk(chunk, this.streamOutput, target);
  }

  private terminalOutputChunks: string[] = [];
  private childProcess: ChildProcessByStdio<null, Readable, Readable>;
  private exitCallbacks: Array<(code: number, terminalOutput: string) => void> =
    [];
  private outputCallbacks: Array<(terminalOutput: string) => void> = [];
  private failedExitCallbacks: Array<() => void> = [];
  private killPromise: Promise<void> | null = null;
  private closedPromise: Promise<void>;
  private stdioClosed: Promise<void>;
  public command: string;
  // Set at 'exit', while the output may still be unread.
  public exitedWithFailure = false;

  // Memoized exit so late getResults()/onExit() callers don't hang.
  private exited = false;
  private exitCode = 0;
  private exitTerminalOutput = '';

  constructor(
    commandConfig: RunCommandsCommandOptions,
    color: boolean | undefined,
    cwd: string,
    env: Record<string, string>,
    private readyWhenStatus: { stringToMatch: string; found: boolean }[],
    private readonly streamOutput = true,
    envFile: string | undefined,
    private task: Pick<Task, 'id' | 'ultracache'>,
    baseEnv?: NodeJS.ProcessEnv
  ) {
    const childEnv = processEnv(color, cwd, env, envFile, baseEnv);
    this.command = commandConfig.command;
    const header = pc.dim('> ') + commandConfig.command + '\r\n\r\n';
    this.terminalOutputChunks.push(header);
    this.stream(header);
    this.childProcess = spawn(commandConfig.command, [], {
      shell: true,
      detached: process.platform !== 'win32',
      env: childEnv,
      cwd,
      windowsHide: true,
      stdio: ['inherit', 'pipe', 'pipe'],
    });

    this.stdioClosed = whenStdioClosed(this.childProcess);
    this.closedPromise = new Promise<void>((resolve) => {
      this.childProcess.on('close', resolve);
    });
    this.childProcess.stdout?.setEncoding('utf8');
    this.childProcess.stderr?.setEncoding('utf8');

    // Register process for metrics collection
    // Skip registration if we're in a forked executor - the fork wrapper already registered
    if (this.childProcess.pid && !process.env.NX_FORKED_TASK_EXECUTOR) {
      registerTaskProcessStart(this.task, this.childProcess.pid);
    }

    this.addListeners(commandConfig);
  }

  getResults(): Promise<{ code: number; terminalOutput: string }> {
    if (this.exited) {
      return Promise.resolve({
        code: this.exitCode,
        terminalOutput: this.exitTerminalOutput,
      });
    }
    return new Promise((res) => {
      this.onExit((code, terminalOutput) => {
        res({ code, terminalOutput });
      });
    });
  }

  onOutput(cb: (terminalOutput: string) => void) {
    this.outputCallbacks.push(cb);
  }

  onExit(cb: (code: number, terminalOutput: string) => void): void {
    if (this.exited) {
      cb(this.exitCode, this.exitTerminalOutput);
      return;
    }
    this.exitCallbacks.push(cb);
  }

  /** Runs at a non-zero 'exit', before the rest of the output is read. */
  onFailedExit(cb: () => void): void {
    this.failedExitCallbacks.push(cb);
  }

  send(message: Serializable): void {
    this.childProcess.send(message);
  }

  async outputWhenClosed(): Promise<string> {
    await this.closedPromise;
    return this.terminalOutputChunks.join('');
  }

  private emitExit(code: number, terminalOutput: string): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    this.exitTerminalOutput = terminalOutput;
    for (const cb of this.exitCallbacks) {
      cb(code, terminalOutput);
    }
  }

  kill(signal?: NodeJS.Signals): Promise<void> {
    if (this.killPromise) return this.killPromise;
    if (!this.childProcess.pid) return Promise.resolve();
    // An exited child's pid is free for reuse, so signalling it could reach an
    // unrelated process.
    const signalled = hasExited(this.childProcess)
      ? Promise.resolve()
      : killProcessTreeGraceful(this.childProcess.pid, signal);
    // Cache the promise so concurrent callers (e.g. cleanup() after a
    // fire-and-forget kill from cleanUpUnneededContinuousTasks) await the
    // same in-progress operation instead of no-oping.
    this.killPromise = signalled.then(() =>
      // Wait for stdio drain and close events before the orchestrator
      // tears down the event loop via process.exit().
      Promise.race([
        this.closedPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 1000)),
      ])
    );
    return this.killPromise;
  }

  // Last resort on process exit, so it has to be sync. A graceful kill in
  // progress tracks cleanup subprocesses that this must not interfere with.
  killOnExit() {
    if (this.childProcess.pid && !this.killPromise) {
      killProcessTree(this.childProcess.pid);
    }
  }

  private triggerOutputListeners(output: string) {
    for (const cb of this.outputCallbacks) {
      cb(output);
    }
  }

  private addListeners(commandConfig: RunCommandsCommandOptions) {
    this.childProcess.stdout.setEncoding('utf8');
    this.childProcess.stderr.setEncoding('utf8');
    const exitedWithFailure = () => this.exitedWithFailure;
    // Separate matchers, so a ready string never spans stdout and stderr
    const stdoutReady = readyWhenMatcher(
      this.readyWhenStatus,
      exitedWithFailure
    );
    const stderrReady = readyWhenMatcher(
      this.readyWhenStatus,
      exitedWithFailure
    );
    this.childProcess.stdout.on('data', (data) => {
      const output = addColorAndPrefix(data, commandConfig);

      this.terminalOutputChunks.push(output);
      this.triggerOutputListeners(output);

      this.stream(output);

      if (this.readyWhenStatus.length && stdoutReady(data)) {
        for (const cb of this.exitCallbacks) {
          cb(0, this.terminalOutputChunks.join(''));
        }
      }
    });
    this.childProcess.stderr.on('data', (err) => {
      const output = addColorAndPrefix(err, commandConfig);

      this.terminalOutputChunks.push(output);
      this.triggerOutputListeners(output);

      this.stream(output, process.stderr);

      if (this.readyWhenStatus.length && stderrReady(err)) {
        for (const cb of this.exitCallbacks) {
          cb(0, this.terminalOutputChunks.join(''));
        }
      }
    });
    this.childProcess.on('error', (err) => {
      const output = addColorAndPrefix(err.toString(), commandConfig);
      this.terminalOutputChunks.push(output);
      this.stream(output, process.stderr);
      const terminalOutput = this.terminalOutputChunks.join('');
      this.terminalOutputChunks = [];
      untrackRunningNodeProcess(this);
      this.emitExit(1, terminalOutput);
    });
    this.childProcess.on('exit', async (code, signal) => {
      if (code === null) {
        code = signalToCode(signal);
      }
      untrackRunningNodeProcess(this);
      this.exitedWithFailure = code !== 0;
      if (this.exitedWithFailure) {
        for (const cb of this.failedExitCallbacks) {
          cb();
        }
      }
      // The last stdout and stderr chunks can still be unread at 'exit'.
      await this.stdioClosed;
      if (
        code === 0 &&
        this.readyWhenStatus.length &&
        !isReady(this.readyWhenStatus)
      ) {
        // A parallel companion may still print the readyWhen text. Keep the
        // output for ParallelRunningTasks, which decides once all have closed.
        return;
      }
      const terminalOutput = this.terminalOutputChunks.join('');
      this.terminalOutputChunks = [];
      this.emitExit(code, terminalOutput);
    });
    trackRunningNodeProcess(this);
  }
}

export async function runSingleCommandWithPseudoTerminal(
  normalized: NormalizedRunCommandsOptions,
  context: ExecutorContext,
  task: Pick<Task, 'id' | 'ultracache'>,
  baseEnv?: NodeJS.ProcessEnv
): Promise<PseudoTtyProcess> {
  const pseudoTerminal = createPseudoTerminal();
  const pseudoTtyProcess = await createProcessWithPseudoTty(
    pseudoTerminal,
    normalized.commands[0],
    normalized.color,
    calculateCwd(normalized.cwd, context),
    normalized.env,
    normalized.streamOutput,
    pseudoTerminal ? normalized.isTTY : false,
    normalized.envFile,
    baseEnv
  );

  // Register process for metrics collection (direct run-commands execution)
  // Skip registration if we're in a forked executor - the fork wrapper already registered
  const pid = pseudoTtyProcess.getPid();
  if (pid && !process.env.NX_FORKED_TASK_EXECUTOR) {
    registerTaskProcessStart(task, pid);
  }

  registerProcessListener(pseudoTtyProcess, pseudoTerminal);
  return pseudoTtyProcess;
}

async function createProcessWithPseudoTty(
  pseudoTerminal: PseudoTerminal,
  commandConfig: RunCommandsCommandOptions,
  color: boolean | undefined,
  cwd: string,
  env: Record<string, string> | undefined,
  streamOutput: boolean = true,
  tty: boolean | undefined,
  envFile?: string,
  baseEnv?: NodeJS.ProcessEnv
) {
  return pseudoTerminal.runCommand(commandConfig.command, {
    cwd,
    jsEnv: processEnv(color, cwd, env, envFile, baseEnv),
    quiet: !streamOutput,
    tty,
  });
}

type ColorName = Exclude<keyof typeof pc, 'isColorSupported' | 'createColors'>;

function isColorName(name: string): name is ColorName {
  return name in pc && name !== 'isColorSupported' && name !== 'createColors';
}

function addColorAndPrefix(out: string, config: RunCommandsCommandOptions) {
  if (config.prefix) {
    out = out
      .split('\n')
      .map((l) => {
        let prefixText = config.prefix;
        if (config.prefixColor && isColorName(config.prefixColor)) {
          prefixText = pc[config.prefixColor](prefixText);
        }
        prefixText = pc.bold(prefixText);
        return l.trim().length > 0 ? `${prefixText} ${l}` : l;
      })
      .join('\n');
  }
  if (config.color && isColorName(config.color)) {
    out = pc[config.color](out);
  }
  if (config.bgColor && isColorName(config.bgColor)) {
    out = pc[config.bgColor](out);
  }
  return out;
}

export function calculateCwd(
  cwd: string | undefined,
  context: ExecutorContext
): string {
  if (!cwd) return context.root;
  if (isAbsolute(cwd)) return cwd;
  return join(context.root, cwd);
}

/**
 * Env variables are processed in the following order:
 * - env option from executor options
 * - env file from envFile option if provided
 * - local env variables, read from `baseEnv`
 */
export function processEnv(
  color: boolean | undefined,
  cwd: string,
  envOptionFromExecutor: Record<string, string> | undefined,
  envFile?: string,
  baseEnv: NodeJS.ProcessEnv = process.env
) {
  // `env()` already returns a copy of `baseEnv`. Spreading that again doubles
  // the env copy made per task.
  const localEnv = appendLocalEnv({ cwd: cwd ?? process.cwd(), env: baseEnv });

  if (readEnv(baseEnv, 'NX_LOAD_DOT_ENV_FILES') !== 'false' && envFile) {
    loadEnvVarsFile(envFile, localEnv);
  }
  const res: NodeJS.ProcessEnv = {
    ...localEnv,
    ...envOptionFromExecutor,
  };
  // need to override PATH to make sure we are using the local node_modules
  if (localEnv.PATH) res.PATH = localEnv.PATH; // UNIX-like
  if (localEnv.Path) res.Path = localEnv.Path; // Windows

  if (color) {
    res.FORCE_COLOR = `${color}`;
  }
  // Don't leak NX_PREFIX_OUTPUT to child processes — the parent
  // task-orchestrator handles prefixing, not the spawned commands.
  delete res.NX_PREFIX_OUTPUT;
  return res;
}

function isReady(
  readyWhenStatus: { stringToMatch: string; found: boolean }[]
): boolean {
  return readyWhenStatus.every((readyWhenElement) => readyWhenElement.found);
}

// The output as printed, kept across chunks, matches strings that hold escape
// sequences. LogMatcher, absent from the WASM binding, matches text with
// escapes inside it.
function readyWhenMatcher(
  readyWhenStatus: { stringToMatch: string; found: boolean }[],
  exitedWithFailure: () => boolean
): (chunk: string) => boolean {
  const matchers = readyWhenStatus.map((status) => ({
    status,
    matcher: IS_WASM ? null : new LogMatcher([status.stringToMatch]),
    tail: '',
    matched: false,
  }));
  return (chunk) => {
    // The status is shared, so only a chunk with this command's own match
    // reports ready. Once ready, only a failed command can change the result.
    if (isReady(readyWhenStatus) && !exitedWithFailure()) return false;
    let matchedNow = false;
    for (const entry of matchers) {
      const { status, matcher } = entry;
      if (entry.matched) continue;
      const printed = entry.tail + chunk;
      entry.matched =
        printed.includes(status.stringToMatch) || !!matcher?.feed(chunk);
      entry.tail = printed.slice(
        Math.max(0, printed.length - status.stringToMatch.length + 1)
      );
      if (entry.matched) {
        status.found = true;
        matchedNow = true;
      }
    }
    return matchedNow && isReady(readyWhenStatus);
  };
}

function loadEnvVarsFile(path: string, env: NodeJS.ProcessEnv = {}) {
  unloadDotEnvFile(path, env);
  const result = loadAndExpandDotEnvFile(path, env);
  if (result.error) {
    throw result.error;
  }
}

let registered = false;

function registerProcessListener(
  runningTask: PseudoTtyProcess | ParallelRunningTasks | SeriallyRunningTasks,
  pseudoTerminal?: PseudoTerminal
) {
  if (registered) {
    return;
  }

  registered = true;
  // When the nx process gets a message, it will be sent into the task's process
  process.on('message', (message: Serializable) => {
    // this.publisher.publish(message.toString());
    if (pseudoTerminal) {
      pseudoTerminal.sendMessageToChildren(message);
    }

    if ('send' in runningTask) {
      runningTask.send(message);
    }
  });

  // Terminate any task processes on exit (sync, last resort).
  // killRunningNodeProcessesOnExit and PseudoTerminal.shutdown() use the
  // sync killProcessTree for this path. We call kill() here as a
  // best-effort fallback — it returns a Promise but on 'exit' only
  // synchronous work runs, so the initial signal is sent but the
  // grace period won't be awaited. That's acceptable: 'exit' is the
  // last resort after SIGINT/SIGTERM handlers have already had their
  // chance to do graceful shutdown.
  process.on('exit', () => {
    runningTask.kill();
  });
  // In the direct path, the orchestrator handles signal dispatch to children.
  // These handlers are only needed in the forked path where there's no
  // orchestrator.
  if (process.env.NX_FORKED_TASK_EXECUTOR) {
    process.on('SIGINT', () => {
      Promise.resolve(runningTask.kill('SIGTERM')).finally(() => {
        process.exit(signalToCode('SIGINT'));
      });
    });
    process.on('SIGTERM', () => {
      runningTask.kill('SIGTERM');
    });
    process.on('SIGHUP', () => {
      runningTask.kill('SIGTERM');
    });
  }
}
