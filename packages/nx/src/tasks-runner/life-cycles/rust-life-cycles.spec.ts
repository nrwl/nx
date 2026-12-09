import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { performance } from 'perf_hooks';
import { customDimensions } from '../../analytics';
import { cacheDir } from '../../utils/cache-directory';
import { getPerformanceSummaryPayload } from './performance-life-cycle';
import { activeRustLifeCycles, RustLifeCycles } from './rust-life-cycles';

vi.mock('../../utils/cache-directory', async () => {
  const { mkdtempSync } = await import('fs');
  const { tmpdir } = await import('os');
  const { join } = await import('path');
  return {
    ...(await vi.importActual<object>('../../utils/cache-directory')),
    cacheDir: mkdtempSync(join(tmpdir(), 'nx-rust-life-cycles-')),
  };
});

vi.mock('../../utils/db-connection', async () => {
  const { mkdtempSync } = await import('fs');
  const { tmpdir } = await import('os');
  const { join } = await import('path');
  const { connectToNxDb } =
    await vi.importActual<typeof import('../../native')>('../../native');
  const db = connectToNxDb(
    mkdtempSync(join(tmpdir(), 'nx-rust-life-cycles-db-'))
  );
  return { getDbConnection: () => db };
});

describe('RustLifeCycles', () => {
  const env = { ...process.env };
  let stdout: string[];

  beforeEach(() => {
    stdout = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    process.env = { ...env };
    vi.restoreAllMocks();
  });

  it('should be the report source, with no summary before any task ran', () => {
    const lifeCycles = new RustLifeCycles();
    const summary = vi.spyOn(lifeCycles, 'getSummary');
    expect(getPerformanceSummaryPayload()).toBeNull();
    expect(summary).toHaveReturnedWith(null);
  });

  it('should be the set an orchestrator finds until its orchestrator is disposed', () => {
    const first = new RustLifeCycles();
    const latest = new RustLifeCycles();
    expect(activeRustLifeCycles()).toBe(latest);
    first.orchestratorDisposed();
    expect(activeRustLifeCycles()).toBe(latest);
    latest.orchestratorDisposed();
    expect(activeRustLifeCycles()).toBeNull();
  });

  it('should collect task results in JS until the orchestrator finds it', () => {
    const task = { id: 'a:build' } as any;
    const result = { task, status: 'success' as const, code: 0 };
    const lifeCycles = new RustLifeCycles();
    lifeCycles.endTasks([result]);
    expect(lifeCycles.getTaskResults({})).toEqual({});

    lifeCycles.collectTaskResults();
    lifeCycles.endTasks([result]);
    expect(lifeCycles.getTaskResults({})).toEqual({ 'a:build': result });
  });

  it('should take task results from Rust once the orchestrator finds it', () => {
    const task = { id: 'a:build' } as any;
    const lifeCycles = new RustLifeCycles();
    lifeCycles.collectTaskResults();
    vi.spyOn(lifeCycles.native, 'takeTaskResults').mockReturnValue([
      { taskId: 'a:build', status: 'failure', code: 1, terminalOutput: 'out' },
    ]);
    lifeCycles.attach();
    const other = { id: 'b:build' } as any;
    lifeCycles.endTasks([{ task: other, status: 'success', code: 0 }]);
    const results = lifeCycles.getTaskResults({ 'a:build': task });
    expect(results).toEqual({
      'a:build': { task, status: 'failure', code: 1, terminalOutput: 'out' },
    });

    // Once the orchestrator is disposed, a late end lands in the same map
    lifeCycles.orchestratorDisposed();
    lifeCycles.endTasks([{ task: other, status: 'success', code: 0 }]);
    expect(results['b:build']).toEqual({
      task: other,
      status: 'success',
      code: 0,
    });
  });

  it('should write run.json and print timings once the command ends', () => {
    process.env.NX_PERF_LOGGING = 'true';
    delete process.env.NX_PROFILE;
    const lifeCycles = new RustLifeCycles();

    lifeCycles.startCommand();
    lifeCycles.endCommand();

    expect(stdout).toEqual(['Task Execution Timings:\n{}\n']);
    const run = JSON.parse(readFileSync(join(cacheDir, 'run.json'), 'utf8'));
    expect(run.tasks).toEqual([]);
    expect(run.run.inner).toBe(false);
  });

  it('should measure the run with its task counts, as telemetry does', () => {
    const measure = vi.spyOn(performance, 'measure');
    const lifeCycles = new RustLifeCycles();

    lifeCycles.startCommand();
    lifeCycles.endCommand();

    expect(measure).toHaveBeenCalledWith('task-execution', {
      start: 'task-execution-lifecycle:start',
      end: 'task-execution-lifecycle:end',
      detail: expect.objectContaining({ track: true }),
    });
    const { detail } = measure.mock.calls[0][1] as PerformanceMeasureOptions;
    expect(Object.values(detail).filter((v) => v === 0)).toHaveLength(3);
  });

  it('should hand telemetry each count, and end the measure at its turn', () => {
    const mark = vi.spyOn(performance, 'mark');
    const measure = vi.spyOn(performance, 'measure');
    const lifeCycles = new RustLifeCycles();
    vi.spyOn(performance, 'now').mockReturnValue(1000);
    vi.spyOn((lifeCycles as any).native, 'endCommand').mockReturnValue({
      writes: [],
      telemetry: {
        taskCount: 1,
        cachedTaskCount: 2,
        projectCount: 3,
        sinceTurn: 40,
      },
    });

    lifeCycles.startCommand();
    lifeCycles.endCommand();

    expect(mark).toHaveBeenCalledWith('task-execution-lifecycle:end', {
      startTime: 960,
    });
    const { detail } = measure.mock.calls[0][1] as PerformanceMeasureOptions;
    expect(detail).toEqual({
      track: true,
      [customDimensions!.taskCount]: 1,
      [customDimensions!.cachedTaskCount]: 2,
      [customDimensions!.projectCount]: 3,
    });
  });

  it('should throw what a life cycle threw, after what came before it', () => {
    const blocker = join(mkdtempSync(join(tmpdir(), 'nx-profile-')), 'file');
    writeFileSync(blocker, '');
    process.env.NX_PERF_LOGGING = 'true';
    process.env.NX_PROFILE = join(blocker, 'profile.json');
    const lifeCycles = new RustLifeCycles();

    const measure = vi.spyOn(performance, 'measure');

    expect(() => lifeCycles.endCommand()).toThrow(`, mkdir '${blocker}'`);
    // The telemetry life cycle comes after profiling, which threw
    expect(measure).not.toHaveBeenCalled();
    expect(stdout).toEqual(['Task Execution Timings:\n{}\n']);
    expect(existsSync(join(blocker, 'profile.json'))).toBe(false);
  });
});
