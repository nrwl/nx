import {
  getHelperDependency,
  HelperDependency,
} from './compiler-helper-dependency';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { DependentBuildableProjectNode } from './buildable-libs-utils';

describe('getHelperDependency', () => {
  it('should support pnpm external nodes where the name is suffixed with the version', () => {
    const helperDependency = HelperDependency.tsc;
    const configPath = join(__dirname, 'test-fixtures', 'tsconfig.json');
    const dependencies: DependentBuildableProjectNode[] = [];
    const projectGraph = {
      nodes: {},
      externalNodes: {
        'tslib@2.0.0': {
          name: 'npm:tslib@2.0.0' as const,
          type: 'npm' as const,
          data: {
            packageName: 'tslib',
            version: '2.0.0',
          },
        },
      },
      dependencies: {},
    };

    const result = getHelperDependency(
      helperDependency,
      configPath,
      dependencies,
      projectGraph
    );

    expect(result).toEqual({
      name: 'npm:tslib',
      outputs: [],
      node: {
        name: 'npm:tslib@2.0.0',
        type: 'npm',
        data: { packageName: 'tslib', version: '2.0.0' },
      },
    });
  });

  it('should take the version the project resolves when the helper has only versioned nodes', () => {
    // The executors can compile with a generated or shared config outside the
    // project, which resolves another copy.
    const tempFs = new TempFs('helper-dependency', false);
    try {
      tempFs.createFilesSync({
        'node_modules/tslib/package.json': JSON.stringify({
          name: 'tslib',
          version: '2.8.1',
        }),
        'libs/lib1/node_modules/tslib/package.json': JSON.stringify({
          name: 'tslib',
          version: '1.14.1',
        }),
        'tmp/libs/lib1/build/tsconfig.generated.json': readFileSync(
          join(__dirname, 'test-fixtures', 'tsconfig.json'),
          'utf8'
        ),
      });
      const tslibNode = (version: string) => ({
        name: `npm:tslib@${version}` as const,
        type: 'npm' as const,
        data: { packageName: 'tslib', version },
      });
      const projectGraph = {
        nodes: {},
        externalNodes: {
          'npm:tslib@2.8.1': tslibNode('2.8.1'),
          'npm:tslib@1.14.1': tslibNode('1.14.1'),
        },
        dependencies: {},
      };

      expect(
        getHelperDependency(
          HelperDependency.tsc,
          join(tempFs.tempDir, 'tmp/libs/lib1/build/tsconfig.generated.json'),
          [],
          projectGraph,
          false,
          join(tempFs.tempDir, 'libs/lib1')
        )?.node
      ).toEqual(tslibNode('1.14.1'));
    } finally {
      tempFs.cleanup();
    }
  });
});
