import { CreateNodesContext, readJsonFile } from '@nx/devkit';
import { join } from 'path';
import { type ProjectGraphReport } from './utils/get-project-graph-from-gradle-plugin';

let gradleReport: ProjectGraphReport;
vi.mock('./utils/get-project-graph-from-gradle-plugin', () => {
  return {
    GRADLE_BUILD_FILES: new Set(['build.gradle', 'build.gradle.kts']),
    populateProjectGraph: vi.fn().mockImplementation(() => void 0),
    getCurrentProjectGraphReport: vi
      .fn()
      .mockImplementation(() => gradleReport),
  };
});

import { createNodes } from './nodes';
import { TempFs } from '@nx/devkit/internal-testing-utils';

describe('@nx/gradle/plugin/nodes', () => {
  let createNodesFunction = createNodes[1];
  let context: CreateNodesContext;
  let tempFs: TempFs;
  let cwd: string;

  beforeEach(async () => {
    tempFs = new TempFs('test');
    gradleReport = readJsonFile(
      join(__dirname, 'utils/__mocks__/gradle_tutorial.json')
    );
    cwd = process.cwd();
    process.chdir(tempFs.tempDir);
    context = {
      nxJsonConfiguration: {
        namedInputs: {
          default: ['{projectRoot}/**/*'],
          production: ['!{projectRoot}/**/*.spec.ts'],
        },
      },
      workspaceRoot: tempFs.tempDir,
    };

    await tempFs.createFiles({
      'proj/build.gradle': ``,
      gradlew: '',
    });
  });

  afterEach(() => {
    vi.resetModules();
    process.chdir(cwd);
  });

  it('should create nodes based on gradle', async () => {
    const results = await createNodesFunction(
      ['proj/build.gradle'],
      {
        buildTargetName: 'build',
      },
      context
    );

    expect(results).toMatchSnapshot();
  });

  it('should create nodes based on gradle for nested project root', async () => {
    gradleReport = readJsonFile(
      join(__dirname, '/utils/__mocks__/gradle_composite.json')
    );
    await tempFs.createFiles({
      'nested/nested/proj/build.gradle': ``,
    });

    const results = await createNodesFunction(
      ['nested/nested/proj/build.gradle'],
      {
        buildTargetName: 'build',
      },
      context
    );

    expect(results).toMatchSnapshot();
  });

  it('should create nodes with atomized tests targets based on gradle if ciTestTargetName is specified', async () => {
    const results = await createNodesFunction(
      ['proj/application/build.gradle'],
      {
        buildTargetName: 'build',
        ciTestTargetName: 'test-ci',
      },
      context
    );

    expect(results).toMatchSnapshot();
  });

  it('should not create nodes with atomized tests targets based on gradle if ciTestTargetName is not specified', async () => {
    const results = await createNodesFunction(
      ['proj/application/build.gradle'],
      {
        buildTargetName: 'build',
      },
      context
    );
    expect(results).toMatchSnapshot();
  });

  it('should use forward slashes in inferred inputs and outputs on Windows', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    gradleReport.nodes['proj'] = {
      root: 'proj',
      targets: {
        compileJava: {
          inputs: [
            '{projectRoot}\\build.gradle',
            { fileset: '{projectRoot}\\src\\main\\java/**/*' },
            { env: 'FOO' },
          ],
          outputs: ['{workspaceRoot}\\tmp\\proj\\classes\\java\\main'],
        },
      },
    } as any;
    gradleReport.buildFileByProjectRoot = { proj: 'proj/build.gradle' };
    try {
      const [[, result]] = await createNodesFunction(
        ['proj/build.gradle'],
        { buildTargetName: 'build' },
        context
      );
      expect(result.projects!['proj'].targets!['compileJava']).toEqual({
        inputs: [
          '{projectRoot}/build.gradle',
          { fileset: '{projectRoot}/src/main/java/**/*' },
          { env: 'FOO' },
        ],
        outputs: ['{workspaceRoot}/tmp/proj/classes/java/main'],
      });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});
