import { readJson, Tree } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { litInitGenerator } from './init';
import { litVersion, nxVersion } from '../../utils/versions';

describe('init', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  it('should add lit and @nx/lit to package.json', async () => {
    await litInitGenerator(tree, {});

    const packageJson = readJson(tree, 'package.json');
    expect(packageJson.dependencies['lit']).toBe(litVersion);
    expect(packageJson.devDependencies['@nx/lit']).toBe(nxVersion);
  });

  it('should keep existing versions', async () => {
    tree.write(
      'package.json',
      JSON.stringify({ dependencies: { lit: '^2.0.0' } })
    );
    await litInitGenerator(tree, { keepExistingVersions: true });
    const packageJson = readJson(tree, 'package.json');
    expect(packageJson.dependencies['lit']).toBe('^2.0.0');
    // Packages that are not already present are still added.
    expect(packageJson.devDependencies['@nx/lit']).toBe(nxVersion);
  });
});
