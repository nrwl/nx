import { joinPathFragments, Tree } from '@nx/devkit';
import { NormalizedSchema } from '../schema';

/**
 * Replaces the plain `HTMLElement` root element `@nx/web` generates with
 * a `LitElement`, and the spec to match (Lit renders into shadow DOM, so
 * the heading is under `shadowRoot`, not light DOM children). The old
 * element stylesheet file is removed since styles now live in the
 * component via `static styles`.
 */
export function createLitAppFiles(tree: Tree, options: NormalizedSchema) {
  const appRoot = joinPathFragments(options.appProjectRoot, 'src/app');
  const elementPath = joinPathFragments(appRoot, 'app.element.ts');

  tree.write(
    elementPath,
    `import { LitElement, html, css } from 'lit';
import { customElement, property } from 'lit/decorators.js';

@customElement('${options.prefix}-root')
export class AppElement extends LitElement {
  static styles = css\`
    :host {
      display: block;
      font-family: sans-serif;
    }
  \`;

  @property() title = '${options.projectName}';

  render() {
    return html\`<h1>Welcome to \${this.title}</h1>\`;
  }
}
`
  );

  tree.delete(joinPathFragments(appRoot, `app.element.${options.style}`));

  const specPath = joinPathFragments(appRoot, 'app.element.spec.ts');
  if (tree.exists(specPath)) {
    tree.write(
      specPath,
      `import { AppElement } from './app.element';

describe('AppElement', () => {
  it('should create successfully', () => {
    const app = new AppElement();
    expect(app).toBeTruthy();
  });

  it('should have a greeting', async () => {
    const app = new AppElement();
    document.body.appendChild(app);
    await app.updateComplete;

    expect(app.shadowRoot?.querySelector('h1')?.textContent).toContain(
      'Welcome to ${options.projectName}'
    );
    app.remove();
  });
});
`
    );
  }
}
