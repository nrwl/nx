import '@nx/devkit/internal-testing-utils/mock-project-graph';

import {
  readJson,
  readNxJson,
  readProjectConfiguration,
  Tree,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { applicationGenerator } from './application';
import { litVersion } from '../../utils/versions';

describe('application generator', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  it('should create a Lit app on top of @nx/web + vite', async () => {
    await applicationGenerator(tree, {
      directory: 'apps/my-lit-app',
      e2eTestRunner: 'none',
    });

    const app = readProjectConfiguration(tree, 'my-lit-app');
    expect(app.root).toBe('apps/my-lit-app');

    const element = tree.read(
      'apps/my-lit-app/src/app/app.element.ts',
      'utf-8'
    );
    expect(element).toContain("import { LitElement, html, css } from 'lit';");
    // Default prefix is the workspace npm scope (or `app`): the tag is
    // `<prefix>-root` and index.html must use the same tag.
    const tag = element.match(
      /@customElement\('([a-z][a-z0-9._-]*-root)'\)/
    )?.[1];
    expect(tag).toBeTruthy();
    expect(tree.read('apps/my-lit-app/index.html', 'utf-8')).toContain(
      `<${tag}></${tag}>`
    );
    expect(element).toContain('class AppElement extends LitElement');

    // The plain-HTMLElement stylesheet import is gone: styles are inlined.
    expect(tree.exists('apps/my-lit-app/src/app/app.element.css')).toBe(false);

    expect(tree.read('apps/my-lit-app/src/main.ts', 'utf-8')).toContain(
      "import './app/app.element';"
    );

    // Lit decorators need legacy decorator support.
    const tsconfigApp = readJson(tree, 'apps/my-lit-app/tsconfig.app.json');
    expect(tsconfigApp.compilerOptions.experimentalDecorators).toBe(true);
    expect(tsconfigApp.compilerOptions.useDefineForClassFields).toBe(false);

    // The spec renders into shadow DOM.
    const spec = tree.read(
      'apps/my-lit-app/src/app/app.element.spec.ts',
      'utf-8'
    );
    expect(spec).toContain('shadowRoot');

    const packageJson = readJson(tree, 'package.json');
    expect(packageJson.dependencies['lit']).toBe(litVersion);

    // The e2e project is not created when the runner is none.
    expect(tree.exists('apps/my-lit-app-e2e')).toBe(false);
  }, 60_000);

  it('should honour a custom prefix for the root element tag', async () => {
    await applicationGenerator(tree, {
      directory: 'apps/my-lit-app',
      prefix: 'myorg',
      e2eTestRunner: 'none',
      unitTestRunner: 'none',
    });

    const element = tree.read(
      'apps/my-lit-app/src/app/app.element.ts',
      'utf-8'
    );
    expect(element).toContain("@customElement('myorg-root')");
    expect(tree.read('apps/my-lit-app/index.html', 'utf-8')).toContain(
      '<myorg-root></myorg-root>'
    );
  }, 60_000);

  it('should set @nx/lit:application defaults in nx.json', async () => {
    await applicationGenerator(tree, {
      directory: 'apps/my-lit-app',
      e2eTestRunner: 'none',
    });

    const nxJson = readNxJson(tree);
    expect(nxJson.generators['@nx/lit:application']).toMatchObject({
      unitTestRunner: 'vitest',
      e2eTestRunner: 'none',
    });
  }, 60_000);

  it('should reject an invalid prefix', async () => {
    await expect(
      applicationGenerator(tree, {
        directory: 'apps/my-lit-app',
        prefix: 'My Org',
        e2eTestRunner: 'none',
      })
    ).rejects.toThrow(/not a valid custom element name/);
  });
});
