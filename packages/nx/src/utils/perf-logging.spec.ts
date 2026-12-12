import { existsSync, readdirSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { performance } from 'perf_hooks';
import { workspaceRoot } from './workspace-root';

describe('startPerfReporting', () => {
  const dataDir = join(
    workspaceRoot,
    'tmp',
    `perf-logging-spec-${process.pid}`
  );
  const originalEnv = { ...process.env };

  afterEach(() => {
    performance.clearMeasures();
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('reports when NX_PERF_LOGGING is set after the module loads', async () => {
    delete process.env.NX_PERF_LOGGING;
    delete process.env.NX_PERF_RUN_ID;
    const exitHandlers: Function[] = [];
    vi.spyOn(process, 'on').mockImplementation(((
      event: string,
      handler: Function
    ) => {
      if (event === 'exit') exitHandlers.push(handler);
      return process;
    }) as typeof process.on);
    vi.resetModules();
    const { startPerfReporting } = await import('./perf-logging');

    // The observer sees this one while reporting is off, so only the
    // timeline can still supply it.
    performance.measure('perf-logging-spec early', { start: 0, end: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The observer sees this one after reporting starts, and the timeline
    // already supplied it.
    performance.measure('perf-logging-spec pending', { start: 0, end: 1 });

    // What loading a workspace `.env` file does.
    process.env.NX_WORKSPACE_DATA_DIRECTORY = dataDir;
    process.env.NX_PERF_LOGGING = 'true';
    startPerfReporting();

    // Set at start, before any child process could be spawned.
    const runId = process.env.NX_PERF_RUN_ID;
    expect(runId).toBeTruthy();

    // Lets the observer deliver the pending measure.
    await new Promise((resolve) => setTimeout(resolve, 20));
    exitHandlers.find((handler) => handler.name === 'flushProfile')!();

    const reportDir = join(dataDir, 'perf-reports', runId!);
    const [file] = readdirSync(reportDir).filter((name) =>
      name.startsWith(`${process.pid}_`)
    );
    const report = JSON.parse(readFileSync(join(reportDir, file), 'utf-8'));
    const names = report.entries.map((entry: { name: string }) => entry.name);
    expect(
      names.filter((name: string) => name.startsWith('perf-logging-spec '))
    ).toEqual(['perf-logging-spec early', 'perf-logging-spec pending']);
  });

  it('writes the report on demand and returns its directory', async () => {
    delete process.env.NX_PERF_RUN_ID;
    // Set when the spec runs under `nx test`; the report would be a task worker's.
    delete process.env.NX_TASK_TARGET_PROJECT;
    process.env.NX_WORKSPACE_DATA_DIRECTORY = dataDir;
    process.env.NX_PERF_LOGGING = 'true';
    vi.spyOn(process, 'on').mockImplementation((() => process) as any);
    vi.resetModules();
    const { flushPerfReport } = await import('./perf-logging');

    // Still queued for the observer when the flush runs.
    performance.measure('perf-logging-spec flushed', { start: 0, end: 1 });
    const reportDir = flushPerfReport();

    expect(reportDir).toBe(
      join(dataDir, 'perf-reports', process.env.NX_PERF_RUN_ID!)
    );
    const report = JSON.parse(
      readFileSync(join(reportDir!, `${process.pid}_main.json`), 'utf-8')
    );
    expect(report.entries.map((e: { name: string }) => e.name)).toContain(
      'perf-logging-spec flushed'
    );
  });

  it('uses a run ID from the workspace .env', async () => {
    delete process.env.NX_PERF_RUN_ID;
    delete process.env.NX_TASK_TARGET_PROJECT;
    process.env.NX_WORKSPACE_DATA_DIRECTORY = dataDir;
    process.env.NX_PERF_LOGGING = 'true';
    vi.spyOn(process, 'on').mockImplementation((() => process) as any);
    vi.resetModules();
    const { flushPerfReport, startPerfReporting } =
      await import('./perf-logging');

    // What loading a workspace `.env` file does; it keeps values already set.
    process.env.NX_PERF_RUN_ID ??= 'ci-run-42';
    startPerfReporting();
    performance.measure('perf-logging-spec env', { start: 0, end: 1 });

    expect(flushPerfReport()).toBe(join(dataDir, 'perf-reports', 'ci-run-42'));
  });

  it('reports nothing measured after an empty flush', async () => {
    delete process.env.NX_PERF_RUN_ID;
    process.env.NX_WORKSPACE_DATA_DIRECTORY = dataDir;
    process.env.NX_PERF_LOGGING = 'true';
    const exitHandlers: Function[] = [];
    vi.spyOn(process, 'on').mockImplementation(((
      event: string,
      handler: Function
    ) => {
      if (event === 'exit') exitHandlers.push(handler);
      return process;
    }) as typeof process.on);
    vi.resetModules();
    const { flushPerfReport } = await import('./perf-logging');

    const reportDir = flushPerfReport()!;
    performance.measure('perf-logging-spec late', { start: 0, end: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    exitHandlers.find((handler) => handler.name === 'flushProfile')!();

    const reports = existsSync(reportDir)
      ? readdirSync(reportDir).map((name) =>
          readFileSync(join(reportDir, name), 'utf-8')
        )
      : [];
    expect(reports.join('\n')).not.toContain('perf-logging-spec late');
  });

  it('returns nothing when reports are off', async () => {
    process.env.NX_PERF_LOGGING = 'log';
    vi.spyOn(process, 'on').mockImplementation((() => process) as any);
    vi.resetModules();
    const { flushPerfReport } = await import('./perf-logging');

    expect(flushPerfReport()).toBeUndefined();
  });
});
