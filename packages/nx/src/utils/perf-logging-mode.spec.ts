import { join } from 'path';
import { workspaceDataDirectory } from './cache-directory';
import { getProcessRole, readPerfLoggingMode } from './perf-logging-mode';

describe('readPerfLoggingMode', () => {
  const defaultReportDir = () => '/ws/.nx/workspace-data/perf-reports';

  it.each([undefined, '', 'false', '0'])('is off for %j', (value) => {
    expect(readPerfLoggingMode(value)).toEqual({ enabled: false });
  });

  it('logs without a report for "log"', () => {
    expect(readPerfLoggingMode('log', defaultReportDir)).toEqual({
      enabled: true,
    });
  });

  it.each(['true', '1'])(
    'logs and reports into the default directory for %j',
    (value) => {
      expect(readPerfLoggingMode(value, defaultReportDir)).toEqual({
        enabled: true,
        reportDir: '/ws/.nx/workspace-data/perf-reports',
      });
    }
  );

  it('reports into <workspaceData>/perf-reports by default', () => {
    const { reportDir } = readPerfLoggingMode('true');
    expect(reportDir).toBe(join(workspaceDataDirectory, 'perf-reports'));
  });

  it('logs and reports into any other value as a directory', () => {
    expect(readPerfLoggingMode('/tmp/profile-out', defaultReportDir)).toEqual({
      enabled: true,
      reportDir: '/tmp/profile-out',
    });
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
