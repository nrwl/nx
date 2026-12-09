import { joinPathFragments, Tree } from '@nx/devkit';
import { NormalizedSchema } from '../schema';

/**
 * Adds an example `LitElement` to the generated library and exports it
 * from the barrel. Importing the barrel registers the element, which is
 * what consumers need when they import the library. JavaScript libraries
 * get the decorator-free `customElements.define` form, matching the
 * component generator.
 */
export function createLibraryFiles(tree: Tree, options: NormalizedSchema) {
  const libDir = joinPathFragments(options.projectRoot, 'src/lib');
  const elementFileName = `${options.fileName}.element`;
  const ext = options.js ? 'js' : 'ts';

  tree.write(
    joinPathFragments(libDir, `${elementFileName}.${ext}`),
    options.js ? jsElement(options) : tsElement(options)
  );

  if (options.unitTestRunner !== 'none') {
    tree.write(
      joinPathFragments(libDir, `${elementFileName}.spec.${ext}`),
      options.js ? jsSpec(options) : tsSpec(options)
    );
  }

  const barrelPath = joinPathFragments(
    options.projectRoot,
    options.js ? 'src/index.js' : 'src/index.ts'
  );
  const barrel: string | null = tree.read(barrelPath, 'utf-8');
  if (barrel === null) {
    return;
  }
  const exportLine = `export * from './lib/${elementFileName}';`;
  if (!barrel.includes(exportLine)) {
    tree.write(
      barrelPath,
      `${barrel.endsWith('\n') ? barrel : `${barrel}\n`}${exportLine}\n`
    );
  }
}

function tsElement(options: NormalizedSchema): string {
  return `import { LitElement, html, css } from 'lit';
import { customElement, property } from 'lit/decorators.js';

@customElement('${options.tagName}')
export class ${options.className} extends LitElement {
  static styles = css\`
    :host {
      display: block;
    }
  \`;

  @property() label = 'Welcome to ${options.projectName}';

  render() {
    return html\`<h1>\${this.label}</h1>\`;
  }
}
`;
}

function jsElement(options: NormalizedSchema): string {
  return `import { LitElement, html, css } from 'lit';

export class ${options.className} extends LitElement {
  static properties = {
    label: { type: String },
  };

  static styles = css\`
    :host {
      display: block;
    }
  \`;

  constructor() {
    super();
    this.label = 'Welcome to ${options.projectName}';
  }

  render() {
    return html\`<h1>\${this.label}</h1>\`;
  }
}

customElements.define('${options.tagName}', ${options.className});
`;
}

function tsSpec(options: NormalizedSchema): string {
  const elementFileName = `${options.fileName}.element`;
  return `import './${elementFileName}.element';
import type { ${options.className} } from './${elementFileName}.element';

describe('${options.tagName}', () => {
  it('should create successfully', () => {
    const el = document.createElement('${options.tagName}') as ${options.className};
    expect(el).toBeTruthy();
  });

  it('should render the label', async () => {
    const el = document.createElement('${options.tagName}') as ${options.className};
    el.label = 'Hello';
    document.body.appendChild(el);
    await el.updateComplete;

    expect(el.shadowRoot?.querySelector('h1')?.textContent).toContain('Hello');
    el.remove();
  });
});
`;
}

function jsSpec(options: NormalizedSchema): string {
  const elementFileName = `${options.fileName}.element`;
  return `import './${elementFileName}.element';

describe('${options.tagName}', () => {
  it('should create successfully', () => {
    const el = document.createElement('${options.tagName}');
    expect(el).toBeTruthy();
  });

  it('should render the label', async () => {
    const el = document.createElement('${options.tagName}');
    el.label = 'Hello';
    document.body.appendChild(el);
    await el.updateComplete;

    expect(el.shadowRoot?.querySelector('h1')?.textContent).toContain('Hello');
    el.remove();
  });
});
`;
}
