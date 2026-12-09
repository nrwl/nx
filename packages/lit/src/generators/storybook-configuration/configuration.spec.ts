import '@nx/devkit/internal-testing-utils/mock-project-graph';

import { Tree } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { libraryGenerator } from '../library/library';
import { storybookConfigurationGenerator } from './configuration';

describe('storybook-configuration', () => {
  let tree: Tree;

  beforeEach(async () => {
    tree = createTreeWithEmptyWorkspace();
    await libraryGenerator(tree, {
      directory: 'packages/my-elements',
      unitTestRunner: 'none',
    });
  });

  it('should configure storybook with the web-components-vite framework', async () => {
    await storybookConfigurationGenerator(tree, {
      project: 'my-elements',
    });

    const main = tree.read('packages/my-elements/.storybook/main.ts', 'utf-8');
    expect(main).toContain('@storybook/web-components-vite');
  }, 60_000);
});
