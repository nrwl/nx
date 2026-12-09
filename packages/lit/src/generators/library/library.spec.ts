import '@nx/devkit/internal-testing-utils/mock-project-graph';

import { readJson, readProjectConfiguration, Tree } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { libraryGenerator } from './library';
import { litVersion } from '../../utils/versions';

describe('library generator', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  it('should create a Lit library with an example element', async () => {
    await libraryGenerator(tree, {
      directory: 'packages/my-elements',
    });

    const lib = readProjectConfiguration(tree, 'my-elements');
    expect(lib.root).toBe('packages/my-elements');

    const element = tree.read(
      'packages/my-elements/src/lib/my-elements.element.ts',
      'utf-8'
    );
    expect(element).toContain("import { LitElement, html, css } from 'lit';");
    expect(element).toContain("@customElement('my-elements-element')");
    expect(element).toContain('class MyElementsElement extends LitElement');

    const barrel = tree.read('packages/my-elements/src/index.ts', 'utf-8');
    expect(barrel).toContain("export * from './lib/my-elements.element';");

    const tsconfigLib = readJson(
      tree,
      'packages/my-elements/tsconfig.lib.json'
    );
    expect(tsconfigLib.compilerOptions.experimentalDecorators).toBe(true);
    expect(tsconfigLib.compilerOptions.useDefineForClassFields).toBe(false);

    const packageJson = readJson(tree, 'package.json');
    expect(packageJson.dependencies['lit']).toBe(litVersion);
  }, 60_000);

  it('should create a JavaScript library with a decorator-free element', async () => {
    await libraryGenerator(tree, {
      directory: 'packages/my-elements',
      js: true,
    });

    const element = tree.read(
      'packages/my-elements/src/lib/my-elements.element.js',
      'utf-8'
    );
    expect(element).not.toContain('@customElement');
    expect(element).toContain(
      "customElements.define('my-elements-element', MyElementsElement);"
    );
    expect(
      tree.exists('packages/my-elements/src/lib/my-elements.element.ts')
    ).toBe(false);

    const barrel = tree.read('packages/my-elements/src/index.js', 'utf-8');
    expect(barrel).toContain("export * from './lib/my-elements.element';");
  }, 60_000);

  it('should require --importPath for publishable libraries', async () => {
    await expect(
      libraryGenerator(tree, {
        directory: 'packages/my-elements',
        publishable: true,
      })
    ).rejects.toThrow(/"--importPath"/);
  });
});
