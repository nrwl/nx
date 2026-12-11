import { readdirSync, readFileSync, rmSync } from 'fs';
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

    performance.measure('perf-logging-spec measure', { start: 0, end: 1 });

    // What loading a workspace `.env` file does.
    process.env.NX_WORKSPACE_DATA_DIRECTORY = dataDir;
    process.env.NX_PERF_LOGGING = 'true';
    startPerfReporting();

    // Set at start, before any child process could be spawned.
    const runId = process.env.NX_PERF_RUN_ID;
    expect(runId).toBeTruthy();

    // Lets the observer see the measure the timeline already handed over.
    await new Promise((resolve) => setTimeout(resolve, 20));
    exitHandlers.find((handler) => handler.name === 'flushProfile')!();

    const reportDir = join(dataDir, 'perf-reports', runId!);
    const [file] = readdirSync(reportDir).filter((name) =>
      name.startsWith(`${process.pid}_`)
    );
    const report = JSON.parse(readFileSync(join(reportDir, file), 'utf-8'));
    expect(
      report.entries.filter(
        (entry: { name: string }) => entry.name === 'perf-logging-spec measure'
      )
    ).toHaveLength(1);
  });
});
