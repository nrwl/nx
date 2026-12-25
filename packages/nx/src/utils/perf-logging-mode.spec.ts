import { join } from 'path';
import {
  getPerfReportDir,
  getPerfRunId,
  getProcessRole,
  readPerfLoggingMode,
} from './perf-logging-mode';
import { workspaceRoot } from './workspace-root';

describe('readPerfLoggingMode', () => {
  it.each([undefined, '', 'false', '0'])('is off for %j', (value) => {
    expect(readPerfLoggingMode(value)).toEqual({
      enabled: false,
      report: false,
    });
  });

  it('logs without a report for "log"', () => {
    expect(readPerfLoggingMode('log')).toEqual({
      enabled: true,
      report: false,
    });
  });

  it.each(['true', '1'])(
    'logs and reports without resolving a directory for %j',
    (value) => {
      expect(readPerfLoggingMode(value)).toEqual({
        enabled: true,
        report: true,
      });
    }
  );

  it('logs and reports into any other value as a directory', () => {
    expect(readPerfLoggingMode('/tmp/profile-out')).toEqual({
      enabled: true,
      report: true,
      reportDir: '/tmp/profile-out',
    });
  });
});

describe('getPerfRunId', () => {
  it('makes an id once and keeps it in the env', () => {
    const env: NodeJS.ProcessEnv = {};
    const id = getPerfRunId(env);

    expect(id).toMatch(new RegExp(`^[\\w-]+_${process.pid}$`));
    expect(env.NX_PERF_RUN_ID).toBe(id);
    expect(getPerfRunId(env)).toBe(id);
  });

  it('keeps the id inherited from the process that started it', () => {
    expect(getPerfRunId({ NX_PERF_RUN_ID: 'ci-run-42' })).toBe('ci-run-42');
  });
});

describe('getPerfReportDir', () => {
  const original = {
    NX_WORKSPACE_DATA_DIRECTORY: process.env.NX_WORKSPACE_DATA_DIRECTORY,
    NX_PERF_RUN_ID: process.env.NX_PERF_RUN_ID,
  };

  afterEach(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('uses a directory the user named', () => {
    expect(getPerfReportDir(readPerfLoggingMode('/tmp/profile-out'))).toBe(
      '/tmp/profile-out'
    );
  });

  it('reads the workspace data directory when called, not when the mode is read', () => {
    // Loaded first, as the CLI does by the time a report is written.
    require('./cache-directory');
    const mode = readPerfLoggingMode('true');
    const dataDir = join(workspaceRoot, 'tmp', 'perf-report-dir-spec');
    process.env.NX_WORKSPACE_DATA_DIRECTORY = dataDir;
    process.env.NX_PERF_RUN_ID = 'run-1';

    expect(getPerfReportDir(mode)).toBe(join(dataDir, 'perf-reports', 'run-1'));
  });
});

describe('getProcessRole', () => {
  const worker = '/ws/node_modules/nx/dist/src/project-graph/plugins/isolation';

  it('puts the daemon ahead of every other signal', () => {
    expect(
      getProcessRole(
        true,
        { NX_TASK_TARGET_PROJECT: 'app' },
        `${worker}/plugin-worker.js`
      )
    ).toBe('daemon');
  });

  it('reads a task process off NX_TASK_TARGET_PROJECT', () => {
    expect(
      getProcessRole(false, { NX_TASK_TARGET_PROJECT: 'app' }, '/ws/run.js')
    ).toBe('task-worker');
  });

  it.each([
    `${worker}/plugin-worker.js`,
    `${worker}/plugin-worker.ts`,
    'C:\\ws\\node_modules\\nx\\dist\\src\\project-graph\\plugins\\isolation\\plugin-worker.js',
  ])('reads a plugin worker off its entry script %s', (script) => {
    expect(getProcessRole(false, {}, script)).toBe('plugin-worker');
  });

  it.each([
    '/ws/node_modules/nx/bin/nx.js',
    '/ws/my-plugin-worker.js',
    undefined,
  ])('calls %s the main process', (script) => {
    expect(getProcessRole(false, {}, script)).toBe('main');
  });
});
