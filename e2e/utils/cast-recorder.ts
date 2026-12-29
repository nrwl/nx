import { Terminal } from '@xterm/headless';
import {
  execSync,
  ExecSyncOptions,
  ExecSyncOptionsWithStringEncoding,
} from 'child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

declare global {
  // Set per test by `recording-environment.ts`.
  var __nxE2ERecorder: CastRecorder | undefined;
}

export function isE2ERecordingEnabled() {
  return process.env.NX_E2E_RECORD !== 'false';
}

/** The recording for the running test, set by `recording-environment.ts`. */
export function getE2ERecorder(): CastRecorder | undefined {
  return globalThis.__nxE2ERecorder;
}

/**
 * Runs `fn`, shown in the running test's recording as a named step, so setup
 * work that prints nothing (copying a workspace) doesn't play as a silent gap.
 */
export function recordStep<T>(label: string, fn: () => T): T {
  const recorder = getE2ERecorder();
  if (!recorder) return fn();
  const entry = recorder.startCommand(label, { step: true });
  try {
    const result = fn();
    recorder.endCommand(entry, 0);
    return result;
  } catch (e) {
    recorder.endCommand(entry, 1);
    throw e;
  }
}

/** Records a piped (non-PTY) command into the running test's recording, if any. */
export function recordCommand(command: string) {
  const recorder = getE2ERecorder();
  if (!recorder) return undefined;
  const entry = recorder.startCommand(command);
  return {
    output: (data: string | undefined) =>
      recorder.output(data ?? '', { piped: true }),
    end: (exitCode: number | string) => recorder.endCommand(entry, exitCode),
  };
}

let teeFileCount = 0;

interface RecordingOptions {
  label?: string;
  /** For setup commands only: in a terminal, nx and others print differently. */
  tty?: boolean;
}

/**
 * `execSync`, recorded into the running test's recording with the output at
 * the times it was printed, by running the command through `cast-tee.cjs`.
 * With `tty`, it runs in a pseudo-terminal so the recording shows what a
 * terminal would; the caller then gets the final screen text, with stdout and
 * stderr merged. `NX_E2E_RECORD_TTY=true|false` overrides `tty` for every call.
 */
export function execSyncRecorded(
  command: string,
  options: ExecSyncOptionsWithStringEncoding,
  recording?: RecordingOptions
): string;
export function execSyncRecorded(
  command: string,
  options: ExecSyncOptions,
  recording?: RecordingOptions
): string | Buffer;
export function execSyncRecorded(
  command: string,
  options: ExecSyncOptions,
  { label = command, tty = false }: RecordingOptions = {}
): string | Buffer {
  const recorder = getE2ERecorder();
  if (!recorder) return execSync(command, options);

  const teeFile = join(
    tmpdir(),
    `nx-e2e-tee-${process.pid}-${teeFileCount++}.jsonl`
  );
  const entry = recorder.startCommand(label);
  let exitCode: number | string = 0;
  try {
    return execSync(
      `"${process.execPath}" "${join(__dirname, 'cast-tee.cjs')}"`,
      {
        ...options,
        env: {
          ...(options.env ?? process.env),
          NX_E2E_TEE_COMMAND: command,
          NX_E2E_TEE_FILE: teeFile,
          NX_E2E_TEE_TTY: String(
            process.env.NX_E2E_RECORD_TTY
              ? process.env.NX_E2E_RECORD_TTY === 'true'
              : tty
          ),
        },
      }
    );
  } catch (e) {
    exitCode = execFailureCode(e);
    throw e;
  } finally {
    if (existsSync(teeFile)) {
      for (const line of readFileSync(teeFile, 'utf-8').split('\n')) {
        if (!line) continue;
        try {
          const [epochMs, data] = JSON.parse(line);
          recorder.output(data, { piped: true, epochMs });
        } catch {
          // Throwing here would replace the command's own error.
        }
      }
      rmSync(teeFile, { force: true });
    }
    recorder.endCommand(entry, exitCode);
  }
}

interface RecordedCommand {
  command: string;
  step?: boolean;
  startEvent: number;
  startSeconds: number;
  exitCode?: number | string;
  durationSeconds?: number;
}

/** Writes an asciicast v2 file: https://docs.asciinema.org/manual/asciicast/v2/ */
export class CastRecorder {
  readonly commands: RecordedCommand[] = [];
  private readonly start = process.hrtime.bigint();
  private readonly startEpochMs = Date.now();
  private lastTime = 0;
  private readonly outputs: string[] = [];

  constructor(
    readonly filePath: string,
    readonly width = 80,
    readonly height = 24,
    title?: string
  ) {
    mkdirSync(dirname(filePath), { recursive: true });
    const header = {
      version: 2,
      width,
      height,
      timestamp: Math.floor(Date.now() / 1000),
      idle_time_limit: 2,
      ...(title ? { title } : {}),
    };
    writeFileSync(filePath, JSON.stringify(header) + '\n');
  }

  /**
   * PTY output is written as is; piped output needs `\r\n` line endings.
   * `epochMs` places output printed earlier at the time it was printed.
   */
  output(
    data: string,
    { piped = false, epochMs }: { piped?: boolean; epochMs?: number } = {}
  ) {
    if (!data) return;
    const chunk = piped ? data.replace(/\r?\n/g, '\r\n') : data;
    this.outputs.push(chunk);
    this.write(
      'o',
      chunk,
      epochMs === undefined ? undefined : (epochMs - this.startEpochMs) / 1000
    );
  }

  marker(label: string) {
    this.write('m', label);
  }

  /** Echoes `$ command` as a prompt line, with a marker to seek to it. */
  startCommand(command: string, { step = false } = {}): RecordedCommand {
    const entry: RecordedCommand = {
      command,
      step,
      startEvent: this.outputs.length,
      startSeconds: this.elapsed(),
    };
    this.commands.push(entry);
    this.marker(command);
    this.output(`\x1b[1m${step ? '▸' : '$'} ${command}\x1b[0m\r\n`);
    return entry;
  }

  /** Prints how the command ended, so playback runs to the real end. */
  endCommand(entry: RecordedCommand, exitCode: number | string) {
    entry.exitCode = exitCode;
    entry.durationSeconds = this.elapsed() - entry.startSeconds;
    const symbol = exitCode === 0 ? '✔' : '✖';
    const lineBreak =
      this.outputs.at(-1)?.endsWith('\n') === false ? '\r\n' : '';
    // Kept out of `outputs`, so the failure report's last screen shows only the command.
    this.write(
      'o',
      `${lineBreak}\x1b[2m${symbol} ${describeExit(exitCode, entry.step)} after ${entry.durationSeconds.toFixed(1)}s\x1b[0m\r\n`
    );
  }

  /** The last screen with content; a TUI clears its screen when it exits. */
  async renderLastScreen(): Promise<string> {
    const from = this.commands.at(-1)?.startEvent ?? 0;
    const term = new Terminal({
      cols: this.width,
      rows: this.height,
      allowProposedApi: true,
    });
    let lastScreen = '';
    for (const chunk of this.outputs.slice(from)) {
      await new Promise<void>((r) => term.write(chunk, r));
      const screen = readScreen(term);
      if (screen.trim()) lastScreen = screen;
    }
    term.dispose();
    return lastScreen;
  }

  async failureReport(): Promise<string> {
    const commandLines = this.commands.map((c) => {
      const status =
        c.exitCode === undefined || c.durationSeconds === undefined
          ? 'still running'
          : `${describeExit(c.exitCode, c.step)}, ${c.durationSeconds.toFixed(1)}s`;
      return `  ${c.startSeconds.toFixed(1).padStart(6)}s  ${c.step ? '▸' : '$'} ${c.command}  (${status})`;
    });
    return [
      'Commands run:',
      ...(commandLines.length ? commandLines : ['  (none recorded)']),
      '',
      'Last screen of the last command with content:',
      (await this.renderLastScreen())
        .split('\n')
        .map((l) => `  │ ${l}`)
        .join('\n'),
      '',
      `Recording: ${this.filePath}`,
    ].join('\n');
  }

  elapsed() {
    return Number(process.hrtime.bigint() - this.start) / 1e9;
  }

  // Appends per event so a test that crashes or times out still leaves a usable file.
  private write(code: 'o' | 'm', data: string, time = this.elapsed()) {
    this.lastTime = Math.max(this.lastTime, time);
    appendFileSync(
      this.filePath,
      JSON.stringify([Number(this.lastTime.toFixed(6)), code, data]) + '\n'
    );
  }
}

function describeExit(exitCode: number | string, step = false): string {
  if (step) return exitCode === 0 ? 'done' : 'failed';
  if (typeof exitCode === 'number') return `exit ${exitCode}`;
  return exitCode === 'timeout' ? 'timed out' : exitCode;
}

function readScreen(term: Terminal): string {
  const buffer = term.buffer.active;
  const rows: string[] = [];
  for (let i = buffer.viewportY; i < buffer.viewportY + term.rows; i++) {
    rows.push(buffer.getLine(i)?.translateToString(true) ?? '');
  }
  while (rows.length && !rows.at(-1)?.trim()) rows.pop();
  return rows.join('\n');
}

function execFailureCode(e: unknown): number | string {
  if (typeof e !== 'object' || e === null) return 1;
  if ('code' in e && e.code === 'ETIMEDOUT') return 'timeout';
  if ('signal' in e && typeof e.signal === 'string') return e.signal;
  if ('status' in e && typeof e.status === 'number') return e.status;
  return 1;
}
