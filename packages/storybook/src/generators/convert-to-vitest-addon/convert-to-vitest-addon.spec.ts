import {
  addProjectConfiguration,
  readJson,
  readProjectConfiguration,
  type Tree,
  updateJson,
  writeJson,
} from '@nx/devkit/generators';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { convertToVitestAddonGenerator } from './convert-to-vitest-addon';

function mainConfig(framework: string) {
  return `import type { StorybookConfig } from '${framework}';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const config: StorybookConfig = {
  stories: ['../src/**/*.stories.@(js|jsx|ts|tsx|mdx)'],
  addons: [],
  framework: {
    name: getAbsolutePath('${framework}'),
    options: {},
  },
};

export default config;

function getAbsolutePath(value: string): any {
  return dirname(fileURLToPath(import.meta.resolve(\`\${value}/package.json\`)));
}
`;
}

describe('convert-to-vitest-addon generator', () => {
  let tree: Tree;

  function addStorybookProject(name: string, framework: string) {
    addProjectConfiguration(tree, name, { root: `libs/${name}` });
    tree.write(`libs/${name}/.storybook/main.ts`, mainConfig(framework));
  }

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
    writeJson(tree, 'package.json', {
      name: '@proj/source',
      devDependencies: {
        storybook: '^10.6.2',
        '@storybook/test-runner': '^0.24.0',
        vitest: '^4.1.0',
      },
    });
  });

  it('should set up the Vitest addon and leave the test runner installed', async () => {
    addStorybookProject('ui', '@storybook/react-vite');
    writeJson(tree, 'libs/ui/package.json', {
      name: '@proj/ui',
      devDependencies: { '@storybook/test-runner': '^0.24.0' },
    });

    await convertToVitestAddonGenerator(tree, {});

    expect(tree.read('libs/ui/.storybook/main.ts', 'utf-8')).toContain(
      `addons: ['@storybook/addon-vitest']`
    );
    expect(tree.exists('libs/ui/vitest.storybook.config.mts')).toBe(true);
    const { devDependencies } = readJson(tree, 'package.json');
    expect(devDependencies['@storybook/test-runner']).toBe('^0.24.0');
    expect(devDependencies['@storybook/addon-vitest']).toBe('^10.6.2');
    expect(devDependencies['@vitest/browser-playwright']).toBe('^4.1.0');
    expect(
      readJson(tree, 'libs/ui/package.json').devDependencies[
        '@storybook/test-runner'
      ]
    ).toBe('^0.24.0');
  });

  it.each(['storybook', '@storybook/addon-vitest'])(
    'should not convert when %s is below 10.3',
    async (packageName) => {
      updateJson(tree, 'package.json', (json) => {
        json.devDependencies[packageName] = '10.2.0';
        return json;
      });
      addStorybookProject('ui', '@storybook/react-vite');

      await expect(convertToVitestAddonGenerator(tree, {})).rejects.toThrow(
        `- ui: @storybook/addon-vitest applies ".storybook/preview" to the tests from version 10.3.0, and the workspace uses ${packageName} 10.2.0. Upgrade ${packageName} to 10.3.0 or later.`
      );
      expect(tree.exists('libs/ui/vitest.storybook.config.mts')).toBe(false);
    }
  );

  it.each(['storybook', '@storybook/addon-vitest'])(
    'should not convert when Vitest 5 is used with %s below 10.6.1',
    async (packageName) => {
      updateJson(tree, 'package.json', (json) => {
        json.devDependencies.vitest = '^5.0.0';
        json.devDependencies[packageName] = '10.5.0';
        return json;
      });
      addStorybookProject('ui', '@storybook/react-vite');

      await expect(convertToVitestAddonGenerator(tree, {})).rejects.toThrow(
        `- ui: @storybook/addon-vitest supports Vitest 5 from version 10.6.1, and the workspace uses vitest "^5.0.0" with ${packageName} 10.5.0. Upgrade ${packageName} to 10.6.1 or later, or use Vitest 4.`
      );
      expect(tree.exists('libs/ui/vitest.storybook.config.mts')).toBe(false);
    }
  );

  it.each([
    { vitest: '^5.0.0', storybook: '^10.6.2' },
    { vitest: '^4.1.0', storybook: '10.3.0' },
  ])(
    'should convert when vitest $vitest is used with storybook $storybook',
    async ({ vitest, storybook }) => {
      updateJson(tree, 'package.json', (json) => {
        Object.assign(json.devDependencies, { vitest, storybook });
        return json;
      });
      addStorybookProject('ui', '@storybook/react-vite');

      await convertToVitestAddonGenerator(tree, {});

      expect(tree.exists('libs/ui/vitest.storybook.config.mts')).toBe(true);
    }
  );

  it('should install the browser provider at the installed Vitest version when vitest is an npm alias', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.devDependencies.vitest = 'npm:vitest@^4.1.0';
      return json;
    });
    writeJson(tree, 'node_modules/vitest/package.json', { version: '4.1.3' });
    addStorybookProject('ui', '@storybook/react-vite');

    await convertToVitestAddonGenerator(tree, {});

    const { devDependencies } = readJson(tree, 'package.json');
    expect(devDependencies['@vitest/browser-playwright']).toBe('4.1.3');
  });

  it('should not convert when vitest is an npm alias that is not installed', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.devDependencies.vitest = 'npm:vitest@^4.1.0';
      return json;
    });
    addStorybookProject('ui', '@storybook/react-vite');

    await expect(convertToVitestAddonGenerator(tree, {})).rejects.toThrow(
      `- ui: @vitest/browser-playwright must match the installed Vitest version, and no installed vitest matches the workspace's "npm:vitest@^4.1.0". Install your dependencies first.`
    );
    expect(tree.exists('libs/ui/vitest.storybook.config.mts')).toBe(false);
  });

  it('should leave a project on a webpack-based framework unchanged', async () => {
    addStorybookProject('ui', '@storybook/react-vite');
    addStorybookProject('legacy', '@storybook/react-webpack5');

    await convertToVitestAddonGenerator(tree, {});

    expect(tree.exists('libs/ui/vitest.storybook.config.mts')).toBe(true);
    expect(tree.read('libs/legacy/.storybook/main.ts', 'utf-8')).toBe(
      mainConfig('@storybook/react-webpack5')
    );
    expect(tree.exists('libs/legacy/vitest.storybook.config.mts')).toBe(false);
  });

  it('should leave a project with a test runner config file to convert by hand', async () => {
    addStorybookProject('ui', '@storybook/react-vite');
    addStorybookProject('hooks', '@storybook/react-vite');
    tree.write('libs/hooks/.storybook/test-runner.ts', 'export default {};');

    await convertToVitestAddonGenerator(tree, {});

    expect(tree.exists('libs/ui/vitest.storybook.config.mts')).toBe(true);
    expect(tree.exists('libs/hooks/vitest.storybook.config.mts')).toBe(false);
  });

  it('should point only the test runner target Nx generated at the Vitest config', async () => {
    addStorybookProject('ui', '@storybook/react-vite');
    const otherTargets = {
      'test-storybook-ci': {
        command:
          'test-storybook -c libs/ui/.storybook --url=http://localhost:4400 --maxWorkers=2',
      },
      'test-storybook-env': {
        command: 'CI=true test-storybook -c libs/ui/.storybook',
      },
      'test-storybook-all': {
        executor: 'nx:run-commands',
        options: { commands: ['test-storybook -c libs/ui/.storybook'] },
      },
      'test-storybook-other-config': {
        command: 'test-storybook -c libs/ui/.storybook-ci',
      },
    };
    const project = readProjectConfiguration(tree, 'ui');
    project.targets = {
      'test-storybook': {
        executor: 'nx:run-commands',
        dependsOn: ['^build'],
        inputs: ['default'],
        options: {
          command:
            'test-storybook -c libs/ui/.storybook --url=http://localhost:4400',
        },
      },
      ...otherTargets,
    };
    writeJson(tree, 'libs/ui/project.json', project);

    await convertToVitestAddonGenerator(tree, {});

    expect(readProjectConfiguration(tree, 'ui').targets).toEqual({
      'test-storybook': {
        dependsOn: ['^build'],
        inputs: ['default'],
        command:
          'vitest run --config vitest.storybook.config.mts --passWithNoTests',
        options: { cwd: 'libs/ui' },
      },
      ...otherTargets,
    });
    expect(tree.exists('libs/ui/vitest.storybook.config.mts')).toBe(true);
  });

  it.each([
    {
      scenario: 'its addons list is a shorthand property',
      main: `import type { StorybookConfig } from '@storybook/react-vite';

const addons = ['@storybook/addon-docs'];

const config: StorybookConfig = {
  stories: ['../src/**/*.stories.tsx'],
  addons,
  framework: { name: '@storybook/react-vite', options: {} },
};

export default config;
`,
    },
    {
      scenario: 'its addons list is a variable',
      main: `import type { StorybookConfig } from '@storybook/react-vite';
import { sharedAddons } from '../../../.storybook/addons';

const config: StorybookConfig = {
  stories: ['../src/**/*.stories.tsx'],
  addons: sharedAddons,
  framework: { name: '@storybook/react-vite', options: {} },
};

export default config;
`,
    },
    {
      scenario: 'its config spreads another config',
      main: `import type { StorybookConfig } from '@storybook/react-vite';
import baseConfig from '../../../.storybook/main';

const config: StorybookConfig = {
  ...baseConfig,
  stories: ['../src/**/*.stories.tsx'],
  framework: { name: '@storybook/react-vite', options: {} },
};

export default config;
`,
    },
    {
      scenario: 'its viteConfigPath is not a string',
      main: `import type { StorybookConfig } from '@storybook/react-vite';
import { join } from 'node:path';

const config: StorybookConfig = {
  addons: [],
  framework: {
    name: '@storybook/react-vite',
    options: { builder: { viteConfigPath: join(__dirname, '../vite.config.ts') } },
  },
};

export default config;
`,
    },
    {
      scenario: 'a later spread replaces its addons list',
      main: `import type { StorybookConfig } from '@storybook/react-vite';
import baseConfig from '../../../.storybook/main';

const config: StorybookConfig = {
  addons: [],
  ...baseConfig,
  framework: { name: '@storybook/react-vite', options: {} },
};

export default config;
`,
    },
    {
      scenario: 'a later spread replaces the addons list that registers it',
      main: `import baseConfig from '../../../.storybook/main';

export default {
  addons: ['@storybook/addon-vitest'],
  ...baseConfig,
  framework: '@storybook/react-vite',
};
`,
    },
    {
      scenario: 'an addon option names the Vitest addon',
      main: `export default {
  addons: [{ name: '@storybook/addon-docs', options: { skip: '@storybook/addon-vitest' } }],
  framework: '@storybook/react-vite',
};
`,
    },
    {
      scenario: 'the export is a call other than defineMain',
      main: `import other from '../../../.storybook/main';

export default Object.assign({ addons: [], framework: '@storybook/react-vite' }, other);
`,
    },
    {
      scenario: 'defineMain is not imported from a Storybook framework',
      main: `function defineMain(config) {
  return { ...config, addons: [] };
}

export default defineMain({ addons: [], framework: '@storybook/react-vite' });
`,
    },
    {
      scenario: 'defineMain takes a second argument',
      main: `import { defineMain } from '@storybook/react-vite/node';
import other from '../../../.storybook/main';

export default defineMain({ addons: [], framework: '@storybook/react-vite' }, other);
`,
    },
    {
      scenario: 'its config variable is changed after the declaration',
      main: `const config = { addons: [], framework: '@storybook/react-vite' };

config.addons = [];

export default config;
`,
    },
    {
      scenario: 'a function in its config uses the config variable',
      main: `const config = {
  addons: [],
  framework: '@storybook/react-vite',
  viteFinal: async (viteConfig) => {
    config.addons = [];
    return viteConfig;
  },
};

export default config;
`,
    },
    {
      scenario: 'its config variable is not a const',
      main: `let config = { addons: [], framework: '@storybook/react-vite' };

export default config;
`,
    },
    {
      scenario: 'its addons list spreads another list',
      main: `import { shared } from '../../../.storybook/addons';

export default { addons: [...shared], framework: '@storybook/react-vite' };
`,
    },
    {
      scenario: 'its addons list registers the addon conditionally',
      main: `export default {
  addons: [process.env.CI ? '@storybook/addon-vitest' : '@storybook/addon-docs'],
  framework: '@storybook/react-vite',
};
`,
    },
    {
      scenario: 'its addons list is filtered',
      main: `export default {
  addons: ['@storybook/addon-vitest'].filter((addon) => !process.env.CI),
  framework: '@storybook/react-vite',
};
`,
    },
    {
      scenario: 'it registers the addon through a custom getAbsolutePath',
      main: `function getAbsolutePath(value: string): any {
  return '@storybook/addon-docs';
}

export default {
  addons: [getAbsolutePath('@storybook/addon-vitest')],
  framework: '@storybook/react-vite',
};
`,
    },
    {
      scenario: 'it reassigns getAbsolutePath',
      main: mainConfig('@storybook/react-vite')
        .replace(
          'addons: []',
          "addons: [getAbsolutePath('@storybook/addon-vitest')]"
        )
        .replace(
          'export default config;',
          "getAbsolutePath = () => '@storybook/addon-docs';\n\nexport default config;"
        ),
    },
    {
      scenario: 'its getAbsolutePath calls a dirname from another module',
      main: mainConfig('@storybook/react-vite')
        .replace(
          'addons: []',
          "addons: [getAbsolutePath('@storybook/addon-vitest')]"
        )
        .replace("from 'node:path'", "from '../../../tools/paths'"),
    },
    {
      scenario: 'a spread can replace the name of its addon object',
      main: `import { other } from '../../../.storybook/addons';

export default {
  addons: [{ name: '@storybook/addon-vitest', ...other }],
  framework: '@storybook/react-vite',
};
`,
    },
    {
      scenario: 'a computed method name changes its config variable',
      main: `const config = {
  addons: [],
  framework: '@storybook/react-vite',
  viteFinal(config) {
    return config;
  },
};

const hooks = { [((config.addons = []), 'run')](config) {} };

export default config;
`,
    },
  ])(
    'should leave a project to convert by hand when $scenario',
    async ({ main }) => {
      addStorybookProject('ui', '@storybook/react-vite');
      addProjectConfiguration(tree, 'shared', { root: 'libs/shared' });
      tree.write('libs/shared/.storybook/main.ts', main);

      await convertToVitestAddonGenerator(tree, {});

      expect(tree.exists('libs/ui/vitest.storybook.config.mts')).toBe(true);
      expect(tree.read('libs/shared/.storybook/main.ts', 'utf-8')).toBe(main);
      expect(tree.exists('libs/shared/vitest.storybook.config.mts')).toBe(
        false
      );
    }
  );

  it.each([
    {
      scenario: 'another object has an addons list',
      main: `const unused = { addons: [] };

export default {
  framework: '@storybook/react-vite',
};
`,
      kept: 'const unused = { addons: [] };',
      added: "export default {\n  addons: ['@storybook/addon-vitest'],",
    },
    {
      scenario: 'the exported object has a type assertion',
      main: `import type { StorybookConfig } from '@storybook/react-vite';

export default ({
  addons: [],
  framework: '@storybook/react-vite',
} satisfies StorybookConfig);
`,
      kept: 'satisfies StorybookConfig',
      added: "addons: ['@storybook/addon-vitest'],",
    },
    {
      scenario: "it is wrapped in Storybook's defineMain",
      main: `import { defineMain } from '@storybook/react-vite/node';

export default defineMain({
  addons: ['@storybook/addon-docs'],
  framework: '@storybook/react-vite',
});
`,
      kept: 'export default defineMain({',
      added: "addons: ['@storybook/addon-docs', '@storybook/addon-vitest'],",
    },
    {
      scenario: 'it replaces the addons list of a shared object',
      main: `const shared = { addons: [], framework: '@storybook/react-vite' };

export default { ...shared, addons: ['@storybook/addon-docs'] };
`,
      kept: 'const shared = { addons: [], framework:',
      added: "addons: ['@storybook/addon-docs', '@storybook/addon-vitest'] };",
    },
  ])(
    'should register the addon in the config object when $scenario',
    async ({ main, kept, added }) => {
      addProjectConfiguration(tree, 'ui', { root: 'libs/ui' });
      tree.write('libs/ui/.storybook/main.ts', main);

      await convertToVitestAddonGenerator(tree, { skipFormat: true });

      const updated = tree.read('libs/ui/.storybook/main.ts', 'utf-8');
      expect(updated).toContain(kept);
      expect(updated).toContain(added);
    }
  );

  it.each([
    {
      scenario: 'as a string next to a spread',
      addons: "[...shared, '@storybook/addon-vitest']",
    },
    {
      scenario: 'as the name of an entry with options',
      addons: "[{ name: '@storybook/addon-vitest', options: {} }]",
    },
  ])(
    'should leave the config unchanged when it registers the addon $scenario',
    async ({ addons }) => {
      const main = `import { shared } from '../../../.storybook/addons';

export default { addons: ${addons}, framework: '@storybook/react-vite' };
`;
      addProjectConfiguration(tree, 'ui', { root: 'libs/ui' });
      tree.write('libs/ui/.storybook/main.ts', main);

      await convertToVitestAddonGenerator(tree, { skipFormat: true });

      expect(tree.read('libs/ui/.storybook/main.ts', 'utf-8')).toBe(main);
      expect(tree.exists('libs/ui/vitest.storybook.config.mts')).toBe(true);
    }
  );

  it.each([
    {
      scenario: "the template's helper, as Storybook's upgrade leaves it",
      file: 'main.ts',
      vitestConfig: 'vitest.storybook.config.mts',
      main: mainConfig('@storybook/react-vite').replace(
        'addons: []',
        "addons: [getAbsolutePath('@storybook/addon-vitest')]"
      ),
    },
    {
      scenario: "Storybook's helper with renamed imports, as an entry's name",
      file: 'main.js',
      vitestConfig: 'vitest.storybook.config.mjs',
      main: `import { dirname as pathDirname } from 'path';
import { fileURLToPath as toFilePath } from 'node:url';

export default {
  addons: [{ name: getAbsolutePath('@storybook/addon-vitest'), options: {} }],
  framework: { name: getAbsolutePath('@storybook/react-vite'), options: {} },
};

function getAbsolutePath(_value) {
  return pathDirname(toFilePath(import.meta.resolve(\`\${_value}/package.json\`)));
}
`,
    },
  ])(
    'should leave the config unchanged when it registers the addon through $scenario',
    async ({ file, vitestConfig, main }) => {
      addProjectConfiguration(tree, 'ui', { root: 'libs/ui' });
      tree.write(`libs/ui/.storybook/${file}`, main);

      await convertToVitestAddonGenerator(tree, { skipFormat: true });

      expect(tree.read(`libs/ui/.storybook/${file}`, 'utf-8')).toBe(main);
      expect(tree.exists(`libs/ui/${vitestConfig}`)).toBe(true);
    }
  );

  it.each([
    { installedAt: 'node_modules/vitest', version: '4.1.2', converted: true },
    { installedAt: undefined, version: undefined, converted: false },
    {
      installedAt: 'libs/ui/node_modules/vitest',
      version: '4.1.2',
      converted: true,
    },
    {
      installedAt: 'libs/ui/node_modules/vitest',
      version: '3.2.4',
      converted: false,
      reason:
        '- ui: @storybook/addon-vitest needs Vitest 4 or later, and the project\'s tests would run vitest 3.2.4 from "libs/ui/node_modules/vitest".',
    },
  ])(
    'should convert only when the vitest the tests run is 4 or later (vitest $version in $installedAt)',
    async ({ installedAt, version, converted, reason }) => {
      updateJson(tree, 'package.json', (json) => {
        // A project's own copy is checked whatever the root declares.
        json.devDependencies.vitest = installedAt?.startsWith('libs')
          ? '^4.1.0'
          : '^3.2.0 || ^4.0.0';
        return json;
      });
      if (installedAt) {
        writeJson(tree, `${installedAt}/package.json`, { version });
      }
      addStorybookProject('ui', '@storybook/react-vite');

      const conversion = convertToVitestAddonGenerator(tree, {});

      if (converted) {
        await conversion;
      } else {
        await expect(conversion).rejects.toThrow(
          reason ??
            '- ui: @storybook/addon-vitest needs Vitest 4 or later, and the workspace uses vitest "^3.2.0 || ^4.0.0".'
        );
      }
      expect(tree.exists('libs/ui/vitest.storybook.config.mts')).toBe(
        converted
      );
    }
  );

  it.each([
    { version: '10.2.0', converted: false },
    { version: '10.3.0', converted: true },
  ])(
    "should convert only when the project's own @storybook/addon-vitest is 10.3 or later ($version)",
    async ({ version, converted }) => {
      writeJson(
        tree,
        'libs/ui/node_modules/@storybook/addon-vitest/package.json',
        { version }
      );
      addStorybookProject('ui', '@storybook/react-vite');

      const conversion = convertToVitestAddonGenerator(tree, {});

      if (converted) {
        await conversion;
      } else {
        await expect(conversion).rejects.toThrow(
          `- ui: @storybook/addon-vitest applies ".storybook/preview" to the tests from version 10.3.0, and the project's tests would load @storybook/addon-vitest ${version} from "libs/ui/node_modules/@storybook/addon-vitest". Upgrade it to 10.3.0 or later.`
        );
      }
      expect(tree.exists('libs/ui/vitest.storybook.config.mts')).toBe(
        converted
      );
    }
  );

  it("should load the Vite config Storybook's viteConfigPath points at", async () => {
    addProjectConfiguration(tree, 'ui', { root: 'libs/ui' });
    tree.write(
      'libs/ui/.storybook/main.ts',
      mainConfig('@storybook/react-vite').replace(
        'options: {},',
        "options: { builder: { viteConfigPath: 'vite.storybook.ts' } },"
      )
    );

    await convertToVitestAddonGenerator(tree, {});

    expect(tree.read('libs/ui/vitest.storybook.config.mts', 'utf-8')).toContain(
      "resolve(import.meta.dirname, 'vite.storybook.ts')"
    );
  });

  it('should fail when no project can use the Vitest addon', async () => {
    addStorybookProject('legacy', '@storybook/react-webpack5');

    await expect(
      convertToVitestAddonGenerator(tree, { project: 'legacy' })
    ).rejects.toThrow(/legacy: @storybook\/addon-vitest needs a Vite-based/);
  });

  it('should fail before Storybook 10', async () => {
    addStorybookProject('ui', '@storybook/react-vite');
    writeJson(tree, 'package.json', {
      devDependencies: { storybook: '^9.1.21' },
    });

    await expect(convertToVitestAddonGenerator(tree, {})).rejects.toThrow(
      'needs Storybook 10 or later'
    );
    expect(tree.exists('libs/ui/vitest.storybook.config.mts')).toBe(false);
  });
});
