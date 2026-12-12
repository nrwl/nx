import type { Tree } from '@nx/devkit/generators';
import {
  withEnvironmentVariables,
  withPnpm,
} from '@nx/devkit/internal-testing-utils';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import migration from './acknowledge-jest-build-scripts';

describe('acknowledge-jest-build-scripts migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  it('should deny the @parcel/watcher build script on pnpm 11', async () => {
    await withPnpm(tree, '11.2.2', () => migration(tree));

    expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toMatch(
      /['"]@parcel\/watcher['"]: false/
    );
  });

  it('should keep a decision the workspace already recorded', async () => {
    tree.write(
      'pnpm-workspace.yaml',
      `allowBuilds:\n  '@parcel/watcher': true\n`
    );

    await withPnpm(tree, '11.2.2', () => migration(tree));

    expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toBe(
      `allowBuilds:\n  '@parcel/watcher': true\n`
    );
  });

  it.each([
    [
      'npm',
      (run: () => Promise<void>) =>
        withEnvironmentVariables(
          { npm_config_user_agent: 'npm/10.9.2 node/v22.0.0' },
          run
        ),
    ],
    ['pnpm 10', (run: () => Promise<void>) => withPnpm(tree, '10.28.2', run)],
  ])('should not record a decision on %s', async (_, withPackageManager) => {
    await withPackageManager(() => migration(tree));

    expect(tree.exists('pnpm-workspace.yaml')).toBe(false);
  });
});
