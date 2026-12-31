import {
  addDefaultCTConfig,
  addDefaultE2EConfig,
  addMountDefinition,
  resolveCypressConfigObject,
} from './config';

describe('Cypress Config parser', () => {
  it('should add CT config to existing e2e config', async () => {
    const actual = await addDefaultCTConfig(
      `import { defineConfig } from 'cypress';
import { nxE2EPreset } from '@nx/cypress/plugins/cypress-preset';

export default defineConfig({
  e2e: nxE2EPreset(__filename),
});
`
    );
    expect(actual).toMatchInlineSnapshot(`
      "import { defineConfig } from 'cypress';
      import { nxE2EPreset } from '@nx/cypress/plugins/cypress-preset';

      export default defineConfig({
        e2e: nxE2EPreset(__filename),
        component: nxComponentTestingPreset(import.meta.url),
      });
      "
    `);
  });

  it('should add CT config to a config holding a call with an object argument', async () => {
    const actual = await addDefaultCTConfig(
      `import { defineConfig } from 'cypress';
import { nxE2EPreset } from '@nx/cypress/plugins/cypress-preset';
import createBundler from '@bahmutov/cypress-esbuild-preprocessor';

export default defineConfig({
  e2e: {
    ...nxE2EPreset(__filename),
    setupNodeEvents(on) {
      on('file:preprocessor', createBundler({ plugins: [] }));
    },
  },
});
`
    );
    expect(actual).toMatchInlineSnapshot(`
      "import { defineConfig } from 'cypress';
      import { nxE2EPreset } from '@nx/cypress/plugins/cypress-preset';
      import createBundler from '@bahmutov/cypress-esbuild-preprocessor';

      export default defineConfig({
        e2e: {
          ...nxE2EPreset(__filename),
          setupNodeEvents(on) {
            on('file:preprocessor', createBundler({ plugins: [] }));
          },
        },
        component: nxComponentTestingPreset(import.meta.url),
      });
      "
    `);
  });

  it('should keep the comments and indentation of the existing options', async () => {
    const actual = await addDefaultE2EConfig(
      `import { defineConfig } from 'cypress';

export default defineConfig({
    // Shared by every suite.
    video: false, // Slow on CI.

    /* Flaky below this. */
    viewportWidth: 1280,
    env: { label: '__nxConfigValue__' },
    // retries: 2,
});
`,
      {
        cypressDir: 'cypress',
      },
      undefined
    );
    expect(actual).toMatchInlineSnapshot(`
      "import { nxE2EPreset } from '@nx/cypress/plugins/cypress-preset';
      import { defineConfig } from 'cypress';

      export default defineConfig({
          // Shared by every suite.
          video: false, // Slow on CI.

          /* Flaky below this. */
          viewportWidth: 1280,
          env: { label: '__nxConfigValue__' },
          e2e: {
          ...nxE2EPreset(import.meta.url, {
            "cypressDir": "cypress"
          })
        },
          // retries: 2,
      });
      "
    `);
  });

  it('should disable justInTimeCompile for webpack on Cypress 14+', async () => {
    const actual = await addDefaultCTConfig(
      `import { defineConfig } from 'cypress';

export default defineConfig({});
`,
      { bundler: 'webpack' },
      '@nx/react/plugins/component-testing',
      15
    );
    expect(actual).toContain('...nxComponentTestingPreset(import.meta.url)');
    expect(actual).toContain('justInTimeCompile: false');
  });

  it('should not disable justInTimeCompile for the vite bundler', async () => {
    const actual = await addDefaultCTConfig(
      `import { defineConfig } from 'cypress';

export default defineConfig({});
`,
      { bundler: 'vite' },
      '@nx/react/plugins/component-testing',
      15
    );
    expect(actual).not.toContain('justInTimeCompile');
  });

  it('should not disable justInTimeCompile on Cypress < 14', async () => {
    const actual = await addDefaultCTConfig(
      `import { defineConfig } from 'cypress';

export default defineConfig({});
`,
      { bundler: 'webpack' },
      '@nx/react/plugins/component-testing',
      13
    );
    expect(actual).not.toContain('justInTimeCompile');
  });

  it('should not add the preset import again when re-run on an existing CT config', async () => {
    const firstRun = await addDefaultCTConfig(
      `import { defineConfig } from 'cypress';

export default defineConfig({});
`,
      { bundler: 'webpack' },
      '@nx/react/plugins/component-testing',
      15
    );
    const secondRun = await addDefaultCTConfig(
      firstRun,
      { bundler: 'webpack' },
      '@nx/react/plugins/component-testing',
      15
    );
    expect(secondRun).toBe(firstRun);
    expect(
      secondRun.match(/import \{ nxComponentTestingPreset \}/g)
    ).toHaveLength(1);
  });

  it('should add e2e config to existing CT config', async () => {
    const actual = await addDefaultE2EConfig(
      `import { defineConfig } from 'cypress';
import { nxComponentTestingPreset } from '@nx/angular/plugins/component-testing';

export default defineConfig({
  component: nxComponentTestingPreset(__filename)
});
`,
      {
        cypressDir: 'cypress',
      },
      undefined
    );
    expect(actual).toMatchInlineSnapshot(`
      "import { nxE2EPreset } from '@nx/cypress/plugins/cypress-preset';
      import { defineConfig } from 'cypress';
      import { nxComponentTestingPreset } from '@nx/angular/plugins/component-testing';

      export default defineConfig({
        component: nxComponentTestingPreset(__filename),
        e2e: {
          ...nxE2EPreset(import.meta.url, {
            "cypressDir": "cypress"
          })
        }
      });
      "
    `);
  });

  it('should not overwrite existing config', async () => {
    const actual = await addDefaultE2EConfig(
      `import { defineConfig } from 'cypress';
import { nxE2EPreset } from '@nx/cypress/plugins/cypress-preset';

export default defineConfig({
  e2e: nxE2EPreset(__filename),
});
`,

      {
        cypressDir: 'cypress',
      },
      undefined
    );

    expect(actual).toMatchInlineSnapshot(`
      "import { defineConfig } from 'cypress';
      import { nxE2EPreset } from '@nx/cypress/plugins/cypress-preset';

      export default defineConfig({
        e2e: nxE2EPreset(__filename),
      });
      "
    `);
  });

  it('should merge if there are existing root level properties', async () => {
    const actual = await addDefaultE2EConfig(
      `import { defineConfig } from 'cypress';
import { nxE2EPreset } from '@nx/cypress/plugins/cypress-preset';

export default defineConfig({
  // should not remove single comment
  foo: 'bar',
  /**
  * should not remove multiline comments
  **/
  video: false
  e2e: nxE2EPreset(__filename),
});
`,

      {
        cypressDir: 'cypress',
      },
      undefined
    );
    expect(actual).toMatchInlineSnapshot(`
      "import { defineConfig } from 'cypress';
      import { nxE2EPreset } from '@nx/cypress/plugins/cypress-preset';

      export default defineConfig({
        // should not remove single comment
        foo: 'bar',
        /**
        * should not remove multiline comments
        **/
        video: false
        e2e: nxE2EPreset(__filename),
      });
      "
    `);
  });

  it('should add baseUrl config', async () => {
    const actual = await addDefaultE2EConfig(
      `import { defineConfig } from 'cypress';
import { nxComponentTestingPreset } from '@nx/angular/plugins/component-testing';

export default defineConfig({
});
`,
      {
        cypressDir: 'cypress',
      },
      'https://example.com'
    );
    expect(actual).toMatchInlineSnapshot(`
      "import { nxE2EPreset } from '@nx/cypress/plugins/cypress-preset';
      import { defineConfig } from 'cypress';
      import { nxComponentTestingPreset } from '@nx/angular/plugins/component-testing';

      export default defineConfig({
        e2e: {
          ...nxE2EPreset(import.meta.url, {
            "cypressDir": "cypress"
          }),
          baseUrl: 'https://example.com'
        }
      });
      "
    `);
  });

  it('should add nx metadata for @nx/cypress/plugin', async () => {
    const actual = await addDefaultE2EConfig(
      `import { defineConfig } from 'cypress';
import { nxComponentTestingPreset } from '@nx/angular/plugins/component-testing';

export default defineConfig({
});
`,
      {
        cypressDir: 'cypress',
        webServerCommands: {
          default: 'my-app:serve',
          production: 'my-app:serve:production',
        },
        ciWebServerCommand: 'my-app:serve-static',
      },
      undefined
    );
    expect(actual).toMatchInlineSnapshot(`
      "import { nxE2EPreset } from '@nx/cypress/plugins/cypress-preset';
      import { defineConfig } from 'cypress';
      import { nxComponentTestingPreset } from '@nx/angular/plugins/component-testing';

      export default defineConfig({
        e2e: {
          ...nxE2EPreset(import.meta.url, {
            "cypressDir": "cypress",
            "webServerCommands": {
              "default": process.env['CI'] ? 'my-app:serve-static' : 'my-app:serve',
              "production": "my-app:serve:production"
            },
            "ciWebServerCommand": "my-app:serve-static"
          })
        }
      });
      "
    `);
  });

  it('should add a mount config', async () => {
    const actual = await addMountDefinition(
      `/// <reference types="cypress" />
declare global {
// eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Cypress {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    interface Chainable<Subject> {
      login(email: string, password: string): void;
      blah: string;
    }
  }
}
`
    );

    expect(actual).toMatchInlineSnapshot(`
      "/// <reference types="cypress" />
      declare global {
      // eslint-disable-next-line @typescript-eslint/no-namespace
        namespace Cypress {
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          interface Chainable<Subject> {
            login(email: string, password: string): void;
            blah: string;
            mount: typeof mount;
          }
        }
      }

      Cypress.Commands.add('mount', mount);"
    `);
  });

  it('should not overwrite mount config', async () => {
    const actual = await addMountDefinition(
      `/// <reference types="cypress" />
import { customMount } from 'something-else';
declare global {
// eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Cypress {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    interface Chainable<Subject> {
      login(email: string, password: string): void;
      mount: 'something-else';
    }
  }
}
Cypress.Commands.add('mount', customMount);
`
    );

    expect(actual).toMatchInlineSnapshot(`
      "/// <reference types="cypress" />
      import { customMount } from 'something-else';
      declare global {
      // eslint-disable-next-line @typescript-eslint/no-namespace
        namespace Cypress {
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          interface Chainable<Subject> {
            login(email: string, password: string): void;
            mount: 'something-else';
          }
        }
      }
      Cypress.Commands.add('mount', customMount);
      "
    `);
  });

  it('should prepend a CJS require when the config uses module.exports', async () => {
    const actual = await addDefaultCTConfig(
      `const { defineConfig } = require('cypress');
module.exports = defineConfig({});
`,
      {},
      '@nx/angular/plugins/component-testing'
    );
    expect(actual).toMatchInlineSnapshot(`
      "const { nxComponentTestingPreset } = require('@nx/angular/plugins/component-testing');
      const { defineConfig } = require('cypress');
      module.exports = defineConfig({
        component: nxComponentTestingPreset(__filename)
      });
      "
    `);
  });

  it('should prepend an ESM import when the config uses export default', async () => {
    const actual = await addDefaultCTConfig(
      `import { defineConfig } from 'cypress';
export default defineConfig({});
`,
      {},
      '@nx/react/plugins/component-testing'
    );
    expect(actual).toMatchInlineSnapshot(`
      "import { nxComponentTestingPreset } from '@nx/react/plugins/component-testing';
      import { defineConfig } from 'cypress';
      export default defineConfig({
        component: nxComponentTestingPreset(import.meta.url)
      });
      "
    `);
  });

  it('should pass presetImportPath through verbatim', async () => {
    // No auto-suffixing: @nx/react and @nx/angular only export the bare
    // `./plugins/component-testing` subpath; appending `.js` would break
    // strict ESM resolution with ERR_PACKAGE_PATH_NOT_EXPORTED.
    const actual = await addDefaultCTConfig(
      `const { defineConfig } = require('cypress');
module.exports = defineConfig({});
`,
      {},
      '@nx/next/plugins/component-testing'
    );
    expect(actual).toMatch(
      /^const \{ nxComponentTestingPreset \} = require\('@nx\/next\/plugins\/component-testing'\);/
    );
    expect(actual).not.toMatch(/component-testing\.js/);
  });

  it('should not prepend any import when presetImportPath is omitted', async () => {
    const actual = await addDefaultCTConfig(
      `const { defineConfig } = require('cypress');
module.exports = defineConfig({});
`,
      {}
    );
    expect(actual).not.toMatch(
      /nxComponentTestingPreset.*require|import.*nxComponentTestingPreset/
    );
  });
});

describe('resolveCypressConfigObject', () => {
  it('should handle "export default defineConfig()"', async () => {
    const config = resolveCypressConfigObject(
      `import { defineConfig } from 'cypress';

export default defineConfig({
  e2e: {
    baseUrl: 'https://example.com',
  },
});
`
    );

    expect(config).toBeDefined();
    expect(config.getText()).toMatchInlineSnapshot(`
      "{
        e2e: {
          baseUrl: 'https://example.com',
        },
      }"
    `);
  });

  it('should handle "export default {}"', async () => {
    const config = resolveCypressConfigObject(
      `export default {
  e2e: {
    baseUrl: 'https://example.com',
  },
};
  `
    );

    expect(config).toBeDefined();
    expect(config.getText()).toMatchInlineSnapshot(`
      "{
        e2e: {
          baseUrl: 'https://example.com',
        },
      }"
    `);
  });

  it('should handle "export default <variable>" when <variable> is defined in the file and is an object literal', async () => {
    const config = resolveCypressConfigObject(
      `const config = {
  e2e: {
    baseUrl: 'https://example.com',
  },
};

export default config;
`
    );

    expect(config).toBeDefined();
    expect(config.getText()).toMatchInlineSnapshot(`
      "{
        e2e: {
          baseUrl: 'https://example.com',
        },
      }"
    `);
  });

  it('should handle "export default <variable>" when <variable> holds defineConfig()', async () => {
    const config = resolveCypressConfigObject(
      `import { defineConfig } from 'cypress';

const config = defineConfig({
  e2e: {
    baseUrl: 'https://example.com',
  },
});

export default config;
`
    );

    expect(config).toBeDefined();
    expect(config.getText()).toMatchInlineSnapshot(`
      "{
        e2e: {
          baseUrl: 'https://example.com',
        },
      }"
    `);
  });

  it('should follow a chain of variables', async () => {
    const config = resolveCypressConfigObject(
      `const base = {
  e2e: {
    baseUrl: 'https://example.com',
  },
};
const config = base;

export default config;
`
    );

    expect(config).toBeDefined();
    expect(config.getText()).toMatchInlineSnapshot(`
      "{
        e2e: {
          baseUrl: 'https://example.com',
        },
      }"
    `);
  });

  it('should return null for a variable that is not an object literal', async () => {
    expect(
      resolveCypressConfigObject(`import { getConfig } from './config';
const config = getConfig();

export default config;
`)
    ).toBeNull();
    expect(
      resolveCypressConfigObject(`let config;

export default config;
`)
    ).toBeNull();
    expect(
      resolveCypressConfigObject(`const a = b;
const b = a;

export default a;
`)
    ).toBeNull();
  });

  it('should handle "module.exports = defineConfig()"', async () => {
    const config = resolveCypressConfigObject(
      `const { defineConfig } = require('cypress');

module.exports = defineConfig({
  e2e: {
    baseUrl: 'https://example.com',
  },
});
`
    );

    expect(config).toBeDefined();
    expect(config.getText()).toMatchInlineSnapshot(`
      "{
        e2e: {
          baseUrl: 'https://example.com',
        },
      }"
    `);
  });

  it('should handle "module.exports = {}"', async () => {
    const config = resolveCypressConfigObject(
      `module.exports = {
  e2e: {
    baseUrl: 'https://example.com',
  },
};
`
    );

    expect(config).toBeDefined();
    expect(config.getText()).toMatchInlineSnapshot(`
      "{
        e2e: {
          baseUrl: 'https://example.com',
        },
      }"
    `);
  });

  it('should handle "module.exports = <variable>" when <variable> holds defineConfig()', async () => {
    const config = resolveCypressConfigObject(
      `const { defineConfig } = require('cypress');

const config = defineConfig({
  e2e: {
    baseUrl: 'https://example.com',
  },
});

module.exports = config;
`
    );

    expect(config).toBeDefined();
    expect(config.getText()).toMatchInlineSnapshot(`
      "{
        e2e: {
          baseUrl: 'https://example.com',
        },
      }"
    `);
  });

  it('should handle "module.exports = <variable>" when <variable> is defined in the file and is an object literal', async () => {
    const config = resolveCypressConfigObject(
      `const config = {
  e2e: {
    baseUrl: 'https://example.com',
  },
};

module.exports = config;
`
    );

    expect(config).toBeDefined();
    expect(config.getText()).toMatchInlineSnapshot(`
      "{
        e2e: {
          baseUrl: 'https://example.com',
        },
      }"
    `);
  });
});
