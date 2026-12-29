import type { Mock } from 'vitest';
import { renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import {
  resetWorkspaceContext,
  runWithReportedInputs,
} from '@nx/devkit/internal';
import { createDependencies } from '../dependencies';
import { createNodes } from '../nodes';
import {
  getCurrentProjectGraphReport,
  populateProjectGraph,
} from './get-project-graph-from-gradle-plugin';
import { getNxProjectGraphLines } from './get-project-graph-lines';

vi.mock('./get-project-graph-lines', () => ({
  getNxProjectGraphLines: vi.fn(),
}));
const dataDirectory = vi.hoisted(() => {
  const { mkdtempSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  return mkdtempSync(join(tmpdir(), 'gradle-data-'));
});
vi.mock('@nx/devkit/internal', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/internal')),
  workspaceDataDirectory: dataDirectory,
  runWithReportedInputs: vi.fn(),
}));

describe('populateProjectGraph', () => {
  let tempFs: TempFs;
  let recorded: any;
  const env = { FSTRACE_OUT: '' };
  const gradlew = () => join(tempFs.tempDir, 'gradlew');
  const reportFile = () => join(tempFs.tempDir, 'build/nx/app.json');

  function populate(reuseLoaded?: boolean, gradlewFiles = [gradlew()]) {
    resetWorkspaceContext();
    return populateProjectGraph(tempFs.tempDir, gradlewFiles, {}, reuseLoaded);
  }

  beforeEach(async () => {
    vi.stubEnv('NX_DAEMON', 'false');
    vi.stubEnv('NX_CACHE_PROJECT_GRAPH', 'false');
    tempFs = new TempFs('gradle-populate');
    vi.stubEnv('GRADLE_USER_HOME', join(tempFs.tempDir, 'home'));
    await tempFs.createFiles({
      gradlew: '',
      'build.gradle': '',
      'home/gradle.properties': 'a=1',
      'build/nx/app.json': JSON.stringify({
        nodes: { app: { name: ':app' } },
        dependencies: [],
      }),
    });
    (getNxProjectGraphLines as Mock)
      .mockReset()
      .mockImplementation(async () => ['> Task :nxProjectGraph', reportFile()]);
    (runWithReportedInputs as Mock)
      .mockReset()
      .mockImplementation(async (run, inputsOf) => {
        const result = await run(env, true);
        recorded = inputsOf(result);
        return result;
      });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    tempFs.cleanup();
  });
  afterAll(() => rmSync(dataDirectory, { recursive: true, force: true }));

  it('should run Gradle in the given environment and report its inputs', async () => {
    await populate();

    expect((getNxProjectGraphLines as Mock).mock.calls[0][3]).toBe(env);
    expect(recorded.outputs).toEqual([reportFile()]);
    expect(recorded.paths).toEqual(
      expect.arrayContaining([
        gradlew(),
        join(tempFs.tempDir, 'build.gradle'),
        join(tempFs.tempDir, 'home/gradle.properties'),
        join(tempFs.tempDir, 'local.properties'),
      ])
    );
    expect(recorded.directories).toEqual([join(tempFs.tempDir, 'home/init.d')]);
    expect(Object.keys(getCurrentProjectGraphReport().nodes)).toEqual(['app']);
  });

  it("should reuse the last run's report unless plugin caches are off", async () => {
    await populate();
    vi.stubEnv('NX_CACHE_PROJECT_GRAPH', 'true');
    await populate();
    expect(getNxProjectGraphLines).toHaveBeenCalledTimes(1);

    vi.stubEnv('NX_CACHE_PROJECT_GRAPH', 'false');
    await populate();
    expect(getNxProjectGraphLines).toHaveBeenCalledTimes(2);
  });

  it('should report its inputs when it reuses a report', async () => {
    await populate();
    const inputs = { ...recorded, outputs: undefined };

    recorded = undefined;
    await populate(true);
    expect(recorded).toEqual(inputs);

    vi.stubEnv('NX_CACHE_PROJECT_GRAPH', 'true');
    recorded = undefined;
    await populate();
    expect(recorded).toEqual(inputs);
    expect(getNxProjectGraphLines).toHaveBeenCalledTimes(1);
  });

  it('should not reuse a report made with a wrapper that is now excluded', async () => {
    vi.stubEnv('NX_CACHE_PROJECT_GRAPH', 'true');
    await populate();
    expect(Object.keys(getCurrentProjectGraphReport().nodes)).toEqual(['app']);

    await populate(false, []);
    expect(getCurrentProjectGraphReport().nodes).toEqual({});
  });

  it('should not run a wrapper the plugin excludes from either hook', async () => {
    const context = {
      workspaceRoot: tempFs.tempDir,
      nxJsonConfiguration: {},
      projects: {},
    } as any;
    resetWorkspaceContext();
    await createNodes[1](['build.gradle'], {}, context);

    expect(await createDependencies({}, context)).toEqual([]);
    expect(getNxProjectGraphLines).not.toHaveBeenCalled();
  });

  it('should not reuse a report once local.properties moves to another build', async () => {
    await tempFs.createFiles({
      'nested/gradlew': '',
      'local.properties': 'sdk.dir=/sdk',
    });
    const wrappers = [gradlew(), join(tempFs.tempDir, 'nested/gradlew')];
    await populate(false, wrappers);
    (getNxProjectGraphLines as Mock).mockClear();
    renameSync(
      join(tempFs.tempDir, 'local.properties'),
      join(tempFs.tempDir, 'nested/local.properties')
    );
    await populate(true, wrappers);
    expect(getNxProjectGraphLines).toHaveBeenCalledTimes(2);
  });

  it('should keep the loaded report only when asked and while it holds', async () => {
    await populate();
    await populate(true);
    expect(getNxProjectGraphLines).toHaveBeenCalledTimes(1);

    await populate();
    expect(getNxProjectGraphLines).toHaveBeenCalledTimes(2);

    tempFs.writeFile('home/gradle.properties', 'a=2');
    await populate(true);
    expect(getNxProjectGraphLines).toHaveBeenCalledTimes(3);
  });
});
