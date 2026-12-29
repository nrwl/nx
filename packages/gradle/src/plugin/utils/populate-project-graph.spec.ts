import type { Mock } from 'vitest';
import { renameSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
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

  async function runHooks(files: string[], options = {}) {
    const context = {
      workspaceRoot: tempFs.tempDir,
      nxJsonConfiguration: {},
      projects: {},
    } as any;
    resetWorkspaceContext();
    await createNodes[1](files, options, context);
    const dependencies = await createDependencies(options, context);
    const ran = (getNxProjectGraphLines as Mock).mock.calls.map(([wrapper]) =>
      relative(tempFs.tempDir, wrapper)
    );
    return { dependencies, ran };
  }

  it('should not run the wrapper of an excluded build from either hook', async () => {
    await tempFs.createFiles({
      'legacy/gradlew': '',
      'legacy/build.gradle': '',
    });

    expect(await runHooks(['gradlew', 'build.gradle'])).toEqual({
      dependencies: [],
      ran: ['gradlew'],
    });
  });

  it('should run nothing when every build is excluded', async () => {
    expect(await runHooks([])).toEqual({ dependencies: [], ran: [] });
  });

  it('should run the wrapper above an included build that `include` does not match', async () => {
    await tempFs.createFiles({
      'apps/a/build.gradle': '',
      'apps/b/build.gradle.kts': '',
    });

    const { ran } = await runHooks([
      'apps/a/build.gradle',
      'apps/b/build.gradle.kts',
    ]);

    expect(ran).toEqual(['gradlew']);
    expect(Object.keys(getCurrentProjectGraphReport().nodes)).toEqual(['app']);
  });

  it('should add a wrapper only for a build with no matched one above it', async () => {
    await tempFs.createFiles({
      'apps/a/gradlew': '',
      'apps/a/lib/build.gradle': '',
      'apps/b/build.gradle': '',
    });

    const { ran } = await runHooks([
      'apps/a/gradlew',
      'apps/a/lib/build.gradle',
      'apps/b/build.gradle',
    ]);

    expect(ran).toEqual(['apps/a/gradlew', 'gradlew']);
  });

  it('should use the wrapper in gradleExecutableDirectory for a build with none above it', async () => {
    await tempFs.createFiles({
      'tools/gradlew': '',
      'apps/a/build.gradle': '',
    });

    const { ran } = await runHooks(['tools/gradlew', 'apps/a/build.gradle'], {
      gradleExecutableDirectory: './tools',
    });

    expect(ran).toEqual(['tools/gradlew']);
  });

  it('should run nothing for a build with no wrapper', async () => {
    rmSync(gradlew());

    expect(await runHooks(['build.gradle'])).toEqual({
      dependencies: [],
      ran: [],
    });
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
