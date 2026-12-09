import { addProjectConfiguration, Tree } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { componentGenerator } from './component';

describe('component generator', () => {
  let tree: Tree;

  function setup() {
    tree = createTreeWithEmptyWorkspace();
    addProjectConfiguration(tree, 'my-lib', {
      root: 'my-lib',
      sourceRoot: 'my-lib/src',
      projectType: 'library',
    });
    tree.write('my-lib/src/index.ts', `export * from './lib/my-lib';\n`);
    addProjectConfiguration(tree, 'my-app', {
      root: 'my-app',
      sourceRoot: 'my-app/src',
      projectType: 'application',
    });
  }

  beforeEach(setup);

  it('should generate a LitElement with the file name as tag when it contains a hyphen', async () => {
    await componentGenerator(tree, {
      path: 'my-lib/src/lib/hello-world/hello-world',
    });

    const content = tree.read(
      'my-lib/src/lib/hello-world/hello-world.ts',
      'utf-8'
    );
    expect(content).toContain("import { LitElement, html, css } from 'lit';");
    expect(content).toContain("@customElement('hello-world')");
    expect(content).toContain('class HelloWorldElement extends LitElement');
    expect(tree.exists('my-lib/src/lib/hello-world/hello-world.spec.ts')).toBe(
      true
    );
  });

  it('should prefix the tag when the file name has no hyphen', async () => {
    await componentGenerator(tree, {
      path: 'my-lib/src/lib/hello/hello',
      prefix: 'myorg',
    });

    expect(tree.read('my-lib/src/lib/hello/hello.ts', 'utf-8')).toContain(
      "@customElement('myorg-hello')"
    );
  });

  it('should honour an explicit --tagName', async () => {
    await componentGenerator(tree, {
      path: 'my-lib/src/lib/hello/hello',
      tagName: 'acme-greeting',
    });

    expect(tree.read('my-lib/src/lib/hello/hello.ts', 'utf-8')).toContain(
      "@customElement('acme-greeting')"
    );
  });

  it('should reject an invalid tag name', async () => {
    await expect(
      componentGenerator(tree, {
        path: 'my-lib/src/lib/hello/hello',
        tagName: 'helloworld',
      })
    ).rejects.toThrow(/not a valid custom element name/);
  });

  it('should generate a component for an app', async () => {
    await componentGenerator(tree, {
      path: 'my-app/src/app/hello-world/hello-world',
    });

    expect(
      tree.read('my-app/src/app/hello-world/hello-world.ts', 'utf-8')
    ).toContain("@customElement('hello-world')");
  });

  it('should add to the barrel with --export', async () => {
    await componentGenerator(tree, {
      path: 'my-lib/src/lib/hello-world/hello-world',
      export: true,
    });

    expect(tree.read('my-lib/src/index.ts', 'utf-8')).toContain(
      "export * from './lib/hello-world/hello-world';"
    );
  });

  it('should not export from an app barrel', async () => {
    await componentGenerator(tree, {
      path: 'my-app/src/app/hello-world/hello-world',
      export: true,
    });

    expect(tree.exists('my-app/src/index.ts')).toBe(false);
  });

  it('should generate JavaScript components without decorators', async () => {
    await componentGenerator(tree, {
      path: 'my-lib/src/lib/hello-world/hello-world',
      js: true,
    });

    const content = tree.read(
      'my-lib/src/lib/hello-world/hello-world.js',
      'utf-8'
    );
    expect(content).not.toContain('@customElement');
    expect(content).toContain(
      "customElements.define('hello-world', HelloWorldElement);"
    );
    expect(content).toContain('static properties');
  });

  it('should not generate a spec file with --inSourceTests', async () => {
    await componentGenerator(tree, {
      path: 'my-lib/src/lib/hello-world/hello-world',
      inSourceTests: true,
    });

    expect(tree.exists('my-lib/src/lib/hello-world/hello-world.ts')).toBe(
      true
    );
    expect(tree.exists('my-lib/src/lib/hello-world/hello-world.spec.ts')).toBe(
      false
    );
  });

  it('should skip the spec file with --skipTests', async () => {
    await componentGenerator(tree, {
      path: 'my-lib/src/lib/hello-world/hello-world',
      skipTests: true,
    });

    expect(tree.exists('my-lib/src/lib/hello-world/hello-world.spec.ts')).toBe(
      false
    );
  });
});
