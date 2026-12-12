import { withPnpm } from '@nx/devkit/internal-testing-utils';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import {
  getProjects,
  readJson,
  readNxJson,
  readProjectConfiguration,
  Tree,
  updateJson,
  writeJson,
} from '@nx/devkit/generators';
import { logger } from '@nx/devkit/utils';

import { Schema } from './schema';
import { applicationGenerator } from './application';
import { join } from 'path';

describe('app', () => {
  it('declares Node types without a unit test runner or linter', async () => {
    const workspace = createTreeWithEmptyWorkspace();
    await applicationGenerator(workspace, {
      directory: 'app',
      style: 'css',
      unitTestRunner: 'none',
      e2eTestRunner: 'none',
      linter: 'none',
      skipFormat: true,
    });
    expect(
      readJson(workspace, 'package.json').devDependencies['@types/node']
    ).toBeDefined();
  });

  let tree: Tree;
  let envBackup: string | undefined;

  beforeEach(() => {
    envBackup = process.env.ESLINT_USE_FLAT_CONFIG;
    delete process.env.ESLINT_USE_FLAT_CONFIG;
    tree = createTreeWithEmptyWorkspace();
  });

  afterEach(() => {
    if (envBackup === undefined) delete process.env.ESLINT_USE_FLAT_CONFIG;
    else process.env.ESLINT_USE_FLAT_CONFIG = envBackup;
  });

  describe('pnpm 11 build scripts', () => {
    it('should deny the @swc/core build script for the swc custom server setup', async () => {
      await withPnpm(tree, '11.2.2', () =>
        applicationGenerator(tree, { directory: uniq(), style: 'css' })
      );

      expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toMatch(
        /['"]@swc\/core['"]: false/
      );
    });

    it('should deny the unrs-resolver build script pulled in by eslint-config-next', async () => {
      await withPnpm(tree, '11.2.2', () =>
        applicationGenerator(tree, {
          directory: uniq(),
          style: 'css',
          linter: 'eslint',
          unitTestRunner: 'none',
        })
      );

      expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toMatch(
        /['"]?unrs-resolver['"]?: false/
      );
    });

    it('should deny the @parcel/watcher build script pulled in by sass', async () => {
      await withPnpm(tree, '11.2.2', () =>
        applicationGenerator(tree, {
          directory: uniq(),
          style: 'scss',
          unitTestRunner: 'none',
        })
      );

      expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toMatch(
        /['"]@parcel\/watcher['"]: false/
      );
    });

    it('should not record a @parcel/watcher decision without scss', async () => {
      await withPnpm(tree, '11.2.2', () =>
        applicationGenerator(tree, {
          directory: uniq(),
          style: 'css',
          unitTestRunner: 'none',
        })
      );

      expect(tree.read('pnpm-workspace.yaml', 'utf-8') ?? '').not.toContain(
        '@parcel/watcher'
      );
    });
  });

  it('should add a .gitkeep file to the public directory', async () => {
    const name = uniq();
    await applicationGenerator(tree, {
      directory: name,
      style: 'css',
    });

    expect(tree.exists(`${name}/public/.gitkeep`)).toBe(true);
  });

  it('should update tags and implicit dependencies', async () => {
    const name = uniq();
    await applicationGenerator(tree, {
      directory: name,
      style: 'css',
      tags: 'one,two',
    });

    const projects = Object.fromEntries(getProjects(tree));

    expect(projects).toMatchObject({
      [`${name}`]: {
        tags: ['one', 'two'],
      },
      [`${name}-e2e`]: {
        tags: [],
        implicitDependencies: [name],
      },
    });
  });

  it('should extend from root tsconfig.json when no tsconfig.base.json', async () => {
    tree.rename('tsconfig.base.json', 'tsconfig.json');

    const name = uniq();
    await applicationGenerator(tree, {
      directory: name,
      style: 'css',
    });

    const tsConfig = readJson(tree, `${name}/tsconfig.json`);
    expect(tsConfig.extends).toBe('../tsconfig.json');
  });

  describe('App Router', () => {
    it('should generate files for app layout', async () => {
      const name = uniq();
      await applicationGenerator(tree, {
        directory: name,
        style: 'css',
      });

      const tsConfig = readJson(tree, `${name}/tsconfig.json`);
      expect(tsConfig.include).toEqual([
        '**/*.ts',
        '**/*.tsx',
        '**/*.js',
        '**/*.jsx',
        `../${name}/.next/types/**/*.ts`,
        `../dist/${name}/.next/types/**/*.ts`,
        'index.d.ts',
        'next-env.d.ts',
      ]);
      expect(tree.exists(`${name}/src/pages/styles.css`)).toBeFalsy();
      expect(tree.exists(`${name}/src/app/global.css`)).toBeTruthy();
      expect(tree.exists(`${name}/src/app/page.tsx`)).toBeTruthy();
      expect(tree.exists(`${name}/src/app/layout.tsx`)).toBeTruthy();
      expect(tree.exists(`${name}/src/app/api/hello/route.ts`)).toBeTruthy();
      expect(tree.exists(`${name}/src/app/page.module.css`)).toBeTruthy();
      expect(tree.exists(`${name}/public/favicon.ico`)).toBeTruthy();
    });

    it('should include the @nx/next style reference in the generated index.d.ts', async () => {
      const name = uniq();
      await applicationGenerator(tree, {
        directory: name,
        style: 'css',
      });

      const content = tree.read(`${name}/index.d.ts`, 'utf-8');
      expect(content).toContain(
        '/// <reference types="@nx/next/typings/style.d.ts" />'
      );
    });

    it('should add layout types correctly for standalone apps', async () => {
      const name = uniq();
      await applicationGenerator(tree, {
        name,
        directory: '.',
        style: 'css',
        appDir: true,
      });

      const tsConfig = readJson(tree, 'tsconfig.json');
      expect(tsConfig.include).toEqual([
        'src/**/*.ts',
        'src/**/*.tsx',
        'src/**/*.js',
        'src/**/*.jsx',
        '.next/types/**/*.ts',
        `dist/${name}/.next/types/**/*.ts`,
        'index.d.ts',
        'next-env.d.ts',
      ]);
    });

    it('should generate an unstyled component page', async () => {
      const name = uniq();
      await applicationGenerator(tree, {
        name,
        directory: '.',
        style: 'none',
        appDir: true,
      });

      const content = tree.read('src/app/page.tsx').toString();

      expect(content).not.toContain('import styles from');
      expect(content).not.toContain('const StyledPage');
      expect(content).not.toContain('className={styles.page}');
    });
  });

  describe('Pages Router', () => {
    it('should generate files for pages layout', async () => {
      const name = uniq();
      await applicationGenerator(tree, {
        directory: name,
        style: 'css',
        appDir: false,
        src: false,
      });
      expect(tree.exists(`${name}/tsconfig.json`)).toBeTruthy();
      expect(tree.exists(`${name}/pages/index.tsx`)).toBeTruthy();
      expect(tree.exists(`${name}/specs/index.spec.tsx`)).toBeTruthy();
      expect(tree.exists(`${name}/pages/index.module.css`)).toBeTruthy();
    });

    it('should update configurations', async () => {
      const name = uniq();
      await applicationGenerator(tree, {
        directory: name,
        style: 'css',
      });

      expect(readProjectConfiguration(tree, name).root).toEqual(name);
      expect(readProjectConfiguration(tree, name).sourceRoot).toEqual(
        `${name}/src`
      );
      expect(readProjectConfiguration(tree, `${name}-e2e`).root).toEqual(
        `${name}-e2e`
      );
    });

    it('should set sourceRoot to the project root when --src=false', async () => {
      const name = uniq();
      await applicationGenerator(tree, {
        directory: name,
        style: 'css',
        src: false,
      });

      expect(readProjectConfiguration(tree, name).sourceRoot).toEqual(name);
    });

    it('should generate an unstyled component page', async () => {
      const name = uniq();
      await applicationGenerator(tree, {
        directory: name,
        style: 'none',
        appDir: false,
        src: false,
      });

      const content = tree.read(`${name}/pages/index.tsx`).toString();

      expect(content).not.toContain('import styles from');
      expect(content).not.toContain('const StyledPage');
      expect(content).not.toContain('className={styles.page}');
    });
  });

  describe('--style scss', () => {
    it('should generate scss styles', async () => {
      await applicationGenerator(tree, {
        directory: 'myapp',
        style: 'scss',
      });

      expect(tree.exists(`myapp/src/app/page.module.scss`)).toBeTruthy();
      expect(tree.exists(`myapp/src/app/global.css`)).toBeTruthy();

      const indexContent = tree.read(`myapp/src/app/page.tsx`, 'utf-8');
      expect(indexContent).toContain(`import styles from './page.module.scss'`);
      expect(tree.read(`myapp/src/app/layout.tsx`, 'utf-8'))
        .toMatchInlineSnapshot(`
        "import './global.css';

        export const metadata = {
          title: 'Welcome to myapp',
          description: 'Generated by create-nx-workspace',
        };

        export default function RootLayout({ children }: { children: React.ReactNode }) {
          return (
            <html lang="en">
              <body>{children}</body>
            </html>
          );
        }
        "
      `);
    });
  });

  it('should setup jest with tsx support', async () => {
    const name = uniq();

    await applicationGenerator(tree, {
      directory: name,
      style: 'css',
    });

    expect(tree.read(`${name}/jest.config.cts`, 'utf-8')).toContain(
      `moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx'],`
    );
    expect(
      readJson(tree, 'package.json').devDependencies['@testing-library/react']
    ).toBeDefined();
  });

  it('should setup jest with SVGR support', async () => {
    const name = uniq();

    await applicationGenerator(tree, {
      directory: name,
      style: 'css',
    });

    expect(tree.read(`${name}/jest.config.cts`, 'utf-8')).toContain(
      `'^(?!.*\\\\.(js|jsx|ts|tsx|css|json)$)': '@nx/react/plugins/jest'`
    );
  });

  it('should generate a plain next.config.js for the inferred plugin', async () => {
    const name = uniq();

    await applicationGenerator(tree, {
      directory: name,
      style: 'css',
    });

    expect(tree.read(join(name, 'next.config.js'), 'utf-8'))
      .toMatchInlineSnapshot(`
        "//@ts-check

        /** @type {import('next').NextConfig} */
        const nextConfig = {
          // Next.js options go here
          // See: https://nextjs.org/docs/app/api-reference/config/next-config-js
        };

        module.exports = nextConfig;
        "
      `);
  });

  describe('--unit-test-runner none', () => {
    it('should not generate test configuration', async () => {
      const name = uniq();
      await applicationGenerator(tree, {
        directory: name,
        style: 'css',
        unitTestRunner: 'none',
      });
      expect(tree.exists('jest.config.cts')).toBeFalsy();
      expect(tree.exists(`${name}/specs/index.spec.tsx`)).toBeFalsy();
    });
  });

  describe('--e2e-test-runner none', () => {
    it('should not generate test configuration', async () => {
      const name = uniq();

      await applicationGenerator(tree, {
        directory: name,
        style: 'css',
        e2eTestRunner: 'none',
      });
      expect(tree.exists(`${name}-e2e`)).toBeFalsy();
    });
  });

  it('should run playwright against the dev server locally and the production server in ci', async () => {
    const name = uniq();

    await applicationGenerator(tree, {
      directory: name,
      style: 'css',
      e2eTestRunner: 'playwright',
    });

    const config = tree.read(`${name}-e2e/playwright.config.mts`, 'utf-8');
    expect(config).toContain(
      `getReadyUrl(isCI ? 'http://localhost:3000' : 'http://127.0.0.1:3000')`
    );
    expect(config).toContain(
      `command: isCI ? 'npx nx run ${name}:start' : 'npx nx run ${name}:dev'`
    );
  });

  it('should generate functional components by default', async () => {
    const name = uniq();

    await applicationGenerator(tree, {
      directory: name,
      style: 'css',
    });

    const appContent = tree.read(`${name}/src/app/page.tsx`, 'utf-8');

    expect(appContent).not.toMatch(/extends Component/);
  });

  describe('--linter', () => {
    // The ESLint config shaping is guarded per-linter, but the dependency
    // install below it is a separate block that has to be guarded too.
    it.each(['none', 'oxlint'] as const)(
      'should not install ESLint packages for --linter=%s',
      async (linter) => {
        const name = uniq();

        await applicationGenerator(tree, {
          directory: name,
          style: 'css',
          linter,
        });

        const { devDependencies } = readJson(tree, 'package.json');
        // One assertion per package, not `not.arrayContaining([...])`: that
        // matcher negates "contains all of", so it passes as soon as any single
        // one is absent — it would miss two of the three leaking back.
        for (const pkg of [
          'eslint-config-next',
          '@next/eslint-plugin-next',
          'eslint-plugin-react',
        ]) {
          expect(devDependencies ?? {}).not.toHaveProperty(pkg);
        }
      }
    );

    // The Playwright branch forwarded `options.linter` while the Cypress branch
    // passed a literal `'eslint'`, so a Cypress e2e project ignored the app's
    // linter entirely.
    it.each(['cypress', 'playwright'] as const)(
      'should give the %s e2e project the same linter as the app',
      async (e2eTestRunner) => {
        const name = uniq();

        await applicationGenerator(tree, {
          directory: name,
          style: 'css',
          linter: 'oxlint',
          e2eTestRunner,
        });

        const { devDependencies } = readJson(tree, 'package.json');
        expect(devDependencies ?? {}).not.toHaveProperty('@nx/eslint');
        expect(devDependencies ?? {}).not.toHaveProperty('eslint');
      }
    );

    describe('default (eslint)', () => {
      it('should add flat config as needed MJS', async () => {
        tree.write('eslint.config.mjs', 'export default {};');
        const name = uniq();

        await applicationGenerator(tree, {
          linter: 'eslint',
          directory: name,
          style: 'css',
        });

        expect(tree.read(`${name}/eslint.config.mjs`, 'utf-8'))
          .toMatchInlineSnapshot(`
          "import nx from '@nx/eslint-plugin';
          import nextVitals from 'eslint-config-next/core-web-vitals';
          import baseConfig from '../eslint.config.mjs';

          const eslintConfig = [
            ...nextVitals,
            ...nx.configs['flat/react-typescript'],
            ...baseConfig,
            {
              ignores: ['.next/**/*'],
            },
          ];

          export default eslintConfig;
          "
        `);
      });

      it('should add flat config as needed CJS', async () => {
        tree.write('eslint.config.cjs', '');
        const name = uniq();

        await applicationGenerator(tree, {
          linter: 'eslint',
          directory: name,
          style: 'css',
        });

        expect(tree.read(`${name}/eslint.config.cjs`, 'utf-8'))
          .toMatchInlineSnapshot(`
          "const nx = require('@nx/eslint-plugin');
          const nextVitals = require('eslint-config-next/core-web-vitals');
          const baseConfig = require('../eslint.config.cjs');

          module.exports = [
            ...nextVitals,

            ...nx.configs['flat/react-typescript'],
            ...baseConfig,
            {
              ignores: ['.next/**/*'],
            },
          ];
          "
        `);
      });

      it('should install eslint-config-next@15 when generating a new Next.js application in an empty Nx workspace', async () => {
        const name = uniq();
        await applicationGenerator(tree, {
          linter: 'eslint',
          directory: name,
          style: 'css',
        });

        const packageJson = readJson(tree, '/package.json');
        expect(packageJson).toMatchObject({
          devDependencies: {
            'eslint-config-next': '^16.4.0',
            '@next/eslint-plugin-next': '^16.4.0',
          },
        });
      });

      it('should install ESLint v10 without the React plugins in an empty Nx workspace', async () => {
        delete process.env.ESLINT_USE_FLAT_CONFIG;
        const name = uniq();
        await applicationGenerator(tree, {
          directory: name,
          style: 'css',
          linter: 'eslint',
        });

        const { devDependencies } = readJson(tree, '/package.json');
        expect(devDependencies.eslint).toMatch(/^\^?10\./);
        // eslint-config-next 16 depends on and registers its own React plugins
        for (const pkg of [
          'eslint-plugin-import',
          'eslint-plugin-import-x',
          'eslint-plugin-jsx-a11y',
          'eslint-plugin-react',
          'eslint-plugin-react-hooks',
        ]) {
          expect(devDependencies).not.toHaveProperty(pkg);
        }
      });

      it('should install eslint-config-next@15 when an existing Next.js 15 project is detected', async () => {
        tree.write(
          '/package.json',
          JSON.stringify({
            name: '@proj/source',
            dependencies: {
              next: '~15.2.4',
            },
            devDependencies: {},
          })
        );

        const name = uniq();
        await applicationGenerator(tree, {
          linter: 'eslint',
          directory: name,
          style: 'css',
        });

        const packageJson = readJson(tree, '/package.json');
        expect(packageJson).toMatchObject({
          devDependencies: {
            'eslint-config-next': '^15.5.18',
            '@next/eslint-plugin-next': '^15.5.18',
          },
        });
      });

      it('should install eslint-config-next@15 when an existing Next.js 14 project is detected', async () => {
        tree.write(
          '/package.json',
          JSON.stringify({
            name: '@proj/source',
            dependencies: {
              next: '~14.2.16',
            },
            devDependencies: {},
          })
        );

        const name = uniq();
        await applicationGenerator(tree, {
          linter: 'eslint',
          directory: name,
          style: 'css',
        });

        const packageJson = readJson(tree, '/package.json');
        // Next.js 14 projects get eslint-config-next@15; config 14 only
        // supports ESLint v8, which is no longer supported.
        expect(packageJson).toMatchObject({
          devDependencies: {
            'eslint-config-next': '^15.5.18',
            '@next/eslint-plugin-next': '^15.5.18',
          },
        });
      });

      it('should use the FlatCompat config in a Next.js 16 project that keeps eslint-config-next 15', async () => {
        tree.write(
          '/package.json',
          JSON.stringify({
            name: '@proj/source',
            dependencies: { next: '~16.1.0' },
            devDependencies: { 'eslint-config-next': '15.5.29' },
          })
        );
        const name = uniq();

        await applicationGenerator(tree, {
          linter: 'eslint',
          directory: name,
          style: 'css',
        });

        const config = tree.read(`${name}/eslint.config.mjs`, 'utf-8');
        expect(config).toMatch(
          /fixupConfigRules\(compat\.extends\(['"]next\/core-web-vitals['"]\)\)/
        );
        expect(config).not.toContain('nextVitals');
        const { devDependencies } = readJson(tree, '/package.json');
        expect(devDependencies.eslint).toMatch(/^\^9\./);
        expect(devDependencies['eslint-config-next']).toBe('15.5.29');
        expect(devDependencies['@next/eslint-plugin-next']).toBe('^15.5.18');
      });

      it('should load the core-web-vitals config of a kept @next/eslint-plugin-next 15 through FlatCompat when the root config registers React plugins', async () => {
        tree.write(
          '/package.json',
          JSON.stringify({
            name: '@proj/source',
            dependencies: { next: '~16.1.6' },
            devDependencies: {
              eslint: '^9.8.0',
              'eslint-config-next': '^16.1.6',
              '@next/eslint-plugin-next': '^15.5.18',
            },
          })
        );
        tree.write(
          'eslint.config.mjs',
          "import react from 'eslint-plugin-react';\n\nexport default [{ plugins: { react } }];\n"
        );
        const name = uniq();

        await applicationGenerator(tree, {
          linter: 'eslint',
          directory: name,
          style: 'css',
        });

        const config = tree.read(`${name}/eslint.config.mjs`, 'utf-8');
        expect(config).toMatch(
          /fixupConfigRules\(\s*compat\.extends\(['"]plugin:@next\/next\/core-web-vitals['"]\)\s*\)/
        );
        expect(config).not.toMatch(/compat\.extends\(['"]next/);
        expect(config).not.toContain('nextVitals');
        expect(config).not.toMatch(/configs\[['"]core-web-vitals['"]\]/);
        const { devDependencies } = readJson(tree, '/package.json');
        expect(devDependencies['@next/eslint-plugin-next']).toBe('^15.5.18');
        expect(devDependencies['eslint-config-next']).toBe('^16.1.6');
        expect(devDependencies['@eslint/compat']).toBeDefined();
      });

      it('should add .eslintrc.json and dependencies', async () => {
        process.env.ESLINT_USE_FLAT_CONFIG = 'false';
        await applicationGenerator(tree, {
          linter: 'eslint',
          directory: 'myapp',
          style: 'css',
        });

        // eslint-config-next 16 ships only a flat config, which eslintrc
        // cannot extend.
        const { devDependencies } = readJson(tree, '/package.json');
        expect(devDependencies['eslint-config-next']).toBe('^15.5.18');
        expect(devDependencies['@next/eslint-plugin-next']).toBe('^15.5.18');
        expect(devDependencies['eslint-plugin-react']).toBeDefined();

        const eslintJson = readJson(tree, `myapp/.eslintrc.json`);
        expect(eslintJson).toMatchInlineSnapshot(`
          {
            "extends": [
              "plugin:@nx/react-typescript",
              "next",
              "next/core-web-vitals",
              "../.eslintrc.json",
            ],
            "ignorePatterns": [
              "!**/*",
              ".next/**/*",
            ],
            "overrides": [
              {
                "files": [
                  "*.ts",
                  "*.tsx",
                  "*.js",
                  "*.jsx",
                ],
                "rules": {
                  "@next/next/no-html-link-for-pages": [
                    "error",
                    "myapp/pages",
                  ],
                },
              },
              {
                "files": [
                  "*.ts",
                  "*.tsx",
                ],
                "rules": {},
              },
              {
                "files": [
                  "*.js",
                  "*.jsx",
                ],
                "rules": {},
              },
            ],
          }
        `);
      });

      it('should install eslint-config-next 15 when the root eslintrc config cannot be edited', async () => {
        tree.write(
          '/package.json',
          JSON.stringify({
            name: '@proj/source',
            dependencies: { next: '~16.1.6' },
            devDependencies: { eslint: '^9.8.0' },
          })
        );
        tree.write('.eslintrc.js', 'module.exports = {};\n');

        await applicationGenerator(tree, {
          linter: 'eslint',
          directory: uniq(),
          style: 'css',
        });

        const { devDependencies } = readJson(tree, '/package.json');
        expect(devDependencies['eslint-config-next']).toBe('^15.5.18');
        expect(devDependencies['@next/eslint-plugin-next']).toBe('^15.5.18');
      });

      it('should reject a declared eslint-config-next 16 in an eslintrc workspace before writing a config', async () => {
        tree.write(
          '/package.json',
          JSON.stringify({
            name: '@proj/source',
            dependencies: { next: '~16.1.6' },
            devDependencies: {
              eslint: '^9.8.0',
              'eslint-config-next': '^16.4.0',
            },
          })
        );
        tree.write('.eslintrc.json', '{}');
        const name = uniq();

        await expect(
          applicationGenerator(tree, {
            linter: 'eslint',
            directory: name,
            style: 'css',
          })
        ).rejects.toThrow(
          'The workspace uses the eslintrc config format and declares eslint-config-next v16.'
        );
        expect(tree.exists(`${name}/.eslintrc.json`)).toBe(false);
      });
    });

    describe('root level', () => {
      it('should adjust eslint config for root level projects', async () => {
        process.env.ESLINT_USE_FLAT_CONFIG = 'false';
        const name = uniq();

        await applicationGenerator(tree, {
          linter: 'eslint',
          name,
          directory: '.',
          style: 'css',
          appDir: true,
        });

        const eslintJSON = readJson(tree, '.eslintrc.json');

        expect(eslintJSON.extends).toMatchInlineSnapshot(
          {},
          `
          [
            "plugin:@nx/react-typescript",
            "next",
            "next/core-web-vitals",
          ]
        `
        );
      });

      it('should setup eslint config for standalone projects', async () => {
        const name = uniq();
        const prevEslintUseFlatConfigEnvVarValue =
          process.env['ESLINT_USE_FLAT_CONFIG'];
        process.env['ESLINT_USE_FLAT_CONFIG'] = 'true';
        await applicationGenerator(tree, {
          name,
          directory: '.',
          style: 'css',
          linter: 'eslint',
          appDir: true,
          rootProject: true,
        });

        const eslintContents = tree.read('eslint.config.mjs', 'utf-8');

        expect(eslintContents).toMatchInlineSnapshot(`
          "import nextVitals from 'eslint-config-next/core-web-vitals';
          import nx from '@nx/eslint-plugin';

          const eslintConfig = [
            ...nextVitals,
            ...nx.configs['flat/base'],
            ...nx.configs['flat/typescript'],
            ...nx.configs['flat/javascript'],
            {
              ignores: ['**/dist', '**/out-tsc', '.next/**/*'],
            },
            {
              files: [
                '**/*.ts',
                '**/*.tsx',
                '**/*.cts',
                '**/*.mts',
                '**/*.js',
                '**/*.jsx',
                '**/*.cjs',
                '**/*.mjs',
              ],
              // Override or add rules here
              rules: {
                '@next/next/no-html-link-for-pages': ['error', './pages'],
              },
            },
            ...nx.configs['flat/react-typescript'],
          ];

          export default eslintConfig;
          "
        `);
        process.env['ESLINT_USE_FLAT_CONFIG'] =
          prevEslintUseFlatConfigEnvVarValue;
      });

      describe('with an existing root config', () => {
        // The generator writes its Next.js rule only into a block whose files cover these extensions.
        const rulesBlock = `{ files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'], rules: {} }`;
        let warnSpy: ReturnType<typeof vi.spyOn>;

        beforeEach(() => {
          warnSpy = vi.spyOn(logger, 'warn');
        });

        afterEach(() => {
          warnSpy.mockRestore();
        });

        it.each([
          [
            'imports eslint-config-next',
            `import vitals from 'eslint-config-next/core-web-vitals';\nimport coreWebVitals from 'eslint-config-next/core-web-vitals';\n\nexport default [...coreWebVitals, ${rulesBlock}];\n`,
          ],
          [
            'loads @next/eslint-plugin-next',
            `import nextPlugin from '@next/eslint-plugin-next';\n\nexport default [nextPlugin.configs.recommended, ${rulesBlock}];\n`,
          ],
          [
            'registers the @next/next plugin',
            `import { next } from './eslint.shared.mjs';\n\nexport default [{ plugins: { '@next/next': next } }, ${rulesBlock}];\n`,
          ],
          [
            'sets a @next/next rule',
            `export default [{ rules: { '@next/next/no-img-element': 'off' } }, ${rulesBlock}];\n`,
          ],
          [
            'extends next through FlatCompat',
            `import { FlatCompat } from '@eslint/eslintrc';\n\nconst compat = new FlatCompat({ baseDirectory: import.meta.dirname });\n\nexport default [...compat.extends('next'), ${rulesBlock}];\n`,
          ],
          [
            'extends next/core-web-vitals through FlatCompat',
            `import { FlatCompat } from '@eslint/eslintrc';\n\nconst compat = new FlatCompat({ baseDirectory: import.meta.dirname });\n\nexport default [...compat.extends('next/core-web-vitals'), ${rulesBlock}];\n`,
          ],
        ])(
          'should not add the Next.js lint config when the root config %s',
          async (_, config) => {
            tree.write('eslint.config.mjs', config);

            await applicationGenerator(tree, {
              name: uniq(),
              directory: '.',
              style: 'css',
              linter: 'eslint',
              appDir: true,
            });

            const eslintContents = tree.read('eslint.config.mjs', 'utf-8');
            expect(eslintContents).not.toContain('nextVitals');
            expect(eslintContents).not.toContain('no-html-link-for-pages');
            expect(warnSpy).toHaveBeenCalledWith(
              expect.stringContaining(
                'eslint.config.mjs already sets up Next.js linting'
              )
            );
          }
        );

        it.each([
          [
            'uses the name nextVitals',
            `const nextVitals = { rules: {} };\n\nexport default [nextVitals, ${rulesBlock}];\n`,
          ],
          [
            'references nextVitals in a shorthand property',
            `export default [{ settings: { nextVitals } }, ${rulesBlock}];\n`,
          ],
          [
            'references nextVitals in a computed key',
            `export default [{ settings: { [nextVitals]: true } }, ${rulesBlock}];\n`,
          ],
          [
            'does not export an array literal',
            `import { defineConfig } from 'eslint/config';\n\nexport default defineConfig([]);\n`,
          ],
        ])(
          'should warn and leave the root config without the Next.js lint config when it %s',
          async (_, config) => {
            tree.write('eslint.config.mjs', config);

            await applicationGenerator(tree, {
              name: uniq(),
              directory: '.',
              style: 'css',
              linter: 'eslint',
              appDir: true,
            });

            const eslintContents = tree.read('eslint.config.mjs', 'utf-8');
            expect(eslintContents).not.toContain('eslint-config-next');
            expect(eslintContents).not.toContain('no-html-link-for-pages');
            expect(warnSpy).toHaveBeenCalledWith(
              expect.stringContaining(
                'The Next.js lint config was not added to eslint.config.mjs'
              )
            );
          }
        );

        it.each([
          [
            'nextVitals as a property key',
            `const options = { nextVitals: true };\n\nexport default [];\n`,
          ],
          [
            'nextVitals as a member name',
            `import shared from './shared.mjs';\n\nexport default [{ settings: shared.nextVitals }];\n`,
          ],
          [
            'the eslint-config-next TypeScript preset',
            `import nextTs from 'eslint-config-next/typescript';\n\nexport default [...nextTs];\n`,
          ],
          [
            'the eslint-config-next parser',
            `import parser from 'eslint-config-next/parser.js';\n\nexport default [{ languageOptions: { parser } }];\n`,
          ],
          [
            'a FlatCompat extend of next/typescript',
            `import { FlatCompat } from '@eslint/eslintrc';\n\nconst compat = new FlatCompat({ baseDirectory: import.meta.dirname });\n\nexport default [...compat.extends('next/typescript')];\n`,
          ],
          [
            'a FlatCompat config extending next/typescript.js',
            `import { FlatCompat } from '@eslint/eslintrc';\n\nconst compat = new FlatCompat({ baseDirectory: import.meta.dirname });\n\nexport default [...compat.config({ extends: ['next/typescript.js'] })];\n`,
          ],
        ])(
          'should add the Next.js lint config when the root config only has %s',
          async (_, config) => {
            tree.write('eslint.config.mjs', config);

            await applicationGenerator(tree, {
              name: uniq(),
              directory: '.',
              style: 'css',
              linter: 'eslint',
              appDir: true,
            });

            expect(tree.read('eslint.config.mjs', 'utf-8')).toContain(
              '...nextVitals'
            );
          }
        );
      });

      it('should scope tsconfig to the src/ project directory', async () => {
        const name = uniq();

        await applicationGenerator(tree, {
          name,
          directory: '.',
          style: 'css',
          appDir: true,
          src: true,
        });

        const tsconfigJSON = readJson(tree, `tsconfig.json`);

        expect(tsconfigJSON.include).toEqual([
          'src/**/*.ts',
          'src/**/*.tsx',
          'src/**/*.js',
          'src/**/*.jsx',
          '.next/types/**/*.ts',
          `dist/${name}/.next/types/**/*.ts`,
          'index.d.ts',
          'next-env.d.ts',
        ]);
      });

      it('should scope tsconfig to the app/ project directory', async () => {
        const name = uniq();

        await applicationGenerator(tree, {
          name,
          directory: '.',
          style: 'css',
          appDir: true,
          src: false,
        });

        const tsconfigJSON = readJson(tree, `tsconfig.json`);

        expect(tsconfigJSON.include).toEqual([
          'app/**/*.ts',
          'app/**/*.tsx',
          'app/**/*.js',
          'app/**/*.jsx',
          '.next/types/**/*.ts',
          `dist/${name}/.next/types/**/*.ts`,
          'index.d.ts',
          'next-env.d.ts',
        ]);
      });

      it('should scope tsconfig to the pages/ project directory', async () => {
        const name = uniq();

        await applicationGenerator(tree, {
          name,
          directory: '.',
          style: 'css',
          appDir: false,
          src: false,
        });

        const tsconfigJSON = readJson(tree, `tsconfig.json`);
        expect(tsconfigJSON.include).toEqual([
          'pages/**/*.ts',
          'pages/**/*.tsx',
          'pages/**/*.js',
          'pages/**/*.jsx',
          'index.d.ts',
          'next-env.d.ts',
        ]);
      });
    });

    it('should not ignore "out-tsc" from eslint', async () => {
      process.env.ESLINT_USE_FLAT_CONFIG = 'false';
      await applicationGenerator(tree, {
        linter: 'eslint',
        directory: 'myapp',
        style: 'css',
        skipFormat: true,
      });

      const eslintConfig = readJson(tree, 'myapp/.eslintrc.json');
      expect(eslintConfig.ignorePatterns).not.toContain('**/out-tsc');
    });

    it('should not ignore "out-tsc" from eslint with flat config', async () => {
      tree.write('eslint.config.mjs', 'export default [];');

      await applicationGenerator(tree, {
        linter: 'eslint',
        directory: 'myapp',
        style: 'css',
        skipFormat: true,
      });

      const eslintConfig = tree.read('myapp/eslint.config.mjs', 'utf-8');
      expect(eslintConfig).not.toContain('**/out-tsc');
    });
  });

  describe('--js', () => {
    it('generates JS files', async () => {
      const name = uniq();

      await applicationGenerator(tree, {
        directory: name,
        style: 'css',
        js: true,
      });

      expect(tree.exists(`${name}/src/app/page.js`)).toBeTruthy();
      expect(tree.exists(`${name}/specs/index.spec.js`)).toBeTruthy();
      expect(tree.exists(`${name}/index.d.js`)).toBeFalsy();
      expect(tree.exists(`${name}/index.d.ts`)).toBeFalsy();

      const tsConfig = readJson(tree, `${name}/tsconfig.json`);
      expect(tsConfig.compilerOptions.allowJs).toEqual(true);

      const tsConfigApp = readJson(tree, `${name}/tsconfig.json`);
      expect(tsConfigApp.include).toContain('**/*.js');
      expect(tsConfigApp.exclude).not.toContain('**/*.spec.js');
    });
  });

  describe('TS solution setup', () => {
    let tree: Tree;

    beforeEach(() => {
      tree = createTreeWithEmptyWorkspace();
      updateJson(tree, 'package.json', (json) => {
        json.workspaces = ['packages/*', 'apps/*'];
        return json;
      });
      writeJson(tree, 'tsconfig.base.json', {
        compilerOptions: {
          composite: true,
          declaration: true,
        },
      });
      writeJson(tree, 'tsconfig.json', {
        extends: './tsconfig.base.json',
        files: [],
        references: [],
      });
    });

    it('should emit the @/* alias in the vitest config', async () => {
      await applicationGenerator(tree, {
        linter: 'eslint',
        directory: 'apps/myapp',
        unitTestRunner: 'vitest',
        style: 'css',
        useTsSolution: true,
        skipFormat: true,
      });

      const vitestConfig = tree.read('apps/myapp/vitest.config.mts', 'utf-8');
      expect(vitestConfig).toContain(
        `'@': join(import.meta.dirname, './src'),`
      );
      const tsconfigSpec = readJson(tree, 'apps/myapp/tsconfig.spec.json');
      expect(tsconfigSpec.compilerOptions.paths).toEqual({
        '@/*': ['./src/*'],
      });
    });

    it('should emit the @/* alias for --no-src apps', async () => {
      await applicationGenerator(tree, {
        linter: 'eslint',
        directory: 'apps/myapp',
        unitTestRunner: 'vitest',
        style: 'css',
        src: false,
        useTsSolution: true,
        skipFormat: true,
      });

      const vitestConfig = tree.read('apps/myapp/vitest.config.mts', 'utf-8');
      expect(vitestConfig).toContain(`'@': join(import.meta.dirname, '.'),`);
      const tsconfigSpec = readJson(tree, 'apps/myapp/tsconfig.spec.json');
      expect(tsconfigSpec.compilerOptions.paths).toEqual({ '@/*': ['./*'] });
    });

    it('should add project references when using TS solution', async () => {
      await applicationGenerator(tree, {
        linter: 'eslint',
        directory: 'myapp',
        appDir: true,
        unitTestRunner: 'jest',
        style: 'css',
        e2eTestRunner: 'cypress',
        useProjectJson: false,
      });

      expect(readJson(tree, 'tsconfig.json').references).toMatchInlineSnapshot(`
          [
            {
              "path": "./myapp-e2e",
            },
            {
              "path": "./myapp",
            },
          ]
        `);
      const packageJson = readJson(tree, 'myapp/package.json');
      expect(packageJson.name).toBe('@proj/myapp');
      expect(packageJson.nx).toEqual({ sourceRoot: 'myapp/src' });
      // Make sure keys are in idiomatic order
      expect(Object.keys(packageJson)).toMatchInlineSnapshot(`
          [
            "name",
            "version",
            "private",
            "dependencies",
            "nx",
          ]
        `);
      expect(readJson(tree, 'myapp/tsconfig.json')).toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "allowJs": true,
            "allowSyntheticDefaultImports": true,
            "emitDeclarationOnly": false,
            "esModuleInterop": true,
            "forceConsistentCasingInFileNames": true,
            "incremental": true,
            "isolatedModules": true,
            "jsx": "preserve",
            "lib": [
              "dom",
              "dom.iterable",
              "esnext",
            ],
            "module": "esnext",
            "moduleResolution": "bundler",
            "noEmit": true,
            "outDir": "dist",
            "paths": {
              "@/*": [
                "./src/*",
              ],
            },
            "plugins": [
              {
                "name": "next",
              },
            ],
            "resolveJsonModule": true,
            "rootDir": "src",
            "strict": true,
            "tsBuildInfoFile": "dist/tsconfig.tsbuildinfo",
            "types": [
              "jest",
              "node",
            ],
          },
          "exclude": [
            "out-tsc",
            "dist",
            "node_modules",
            "jest.config.ts",
            "jest.config.cts",
            "src/**/*.spec.ts",
            "src/**/*.test.ts",
            ".next",
            "eslint.config.js",
            "eslint.config.cjs",
            "eslint.config.mjs",
          ],
          "extends": "../tsconfig.base.json",
          "include": [
            "src/**/*.ts",
            "src/**/*.tsx",
            "src/**/*.js",
            "src/**/*.jsx",
            "../myapp/.next/types/**/*.ts",
            "../dist/myapp/.next/types/**/*.ts",
            "index.d.ts",
            "next-env.d.ts",
          ],
        }
      `);
      expect(readJson(tree, 'myapp/tsconfig.spec.json')).toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "jsx": "preserve",
            "module": "esnext",
            "moduleResolution": "bundler",
            "outDir": "./out-tsc/jest",
            "rootDir": ".",
            "types": [
              "jest",
              "node",
            ],
          },
          "extends": "../tsconfig.base.json",
          "include": [
            "jest.config.ts",
            "jest.config.cts",
            "src/**/*.test.ts",
            "src/**/*.spec.ts",
            "src/**/*.test.tsx",
            "src/**/*.spec.tsx",
            "src/**/*.test.js",
            "src/**/*.spec.js",
            "src/**/*.test.jsx",
            "src/**/*.spec.jsx",
            "src/**/*.d.ts",
          ],
          "references": [
            {
              "path": "./tsconfig.json",
            },
          ],
        }
      `);
      expect(readJson(tree, 'myapp-e2e/tsconfig.json')).toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "allowJs": true,
            "outDir": "out-tsc/cypress",
            "rootDir": ".",
            "sourceMap": false,
            "types": [
              "cypress",
              "node",
            ],
          },
          "exclude": [
            "out-tsc",
            "test-output",
            "eslint.config.js",
            "eslint.config.cjs",
            "eslint.config.mjs",
          ],
          "extends": "../tsconfig.base.json",
          "include": [
            "**/*.ts",
            "**/*.js",
            "cypress.config.ts",
            "**/*.cy.ts",
            "**/*.cy.tsx",
            "**/*.cy.js",
            "**/*.cy.jsx",
            "**/*.d.ts",
          ],
        }
      `);
    });

    it('should respect the provided name', async () => {
      await applicationGenerator(tree, {
        directory: 'myapp',
        name: 'myapp',
        appDir: true,
        unitTestRunner: 'jest',
        style: 'css',
        e2eTestRunner: 'cypress',
        useProjectJson: false,
      });

      const packageJson = readJson(tree, 'myapp/package.json');
      expect(packageJson.name).toBe('@proj/myapp');
      expect(packageJson.nx.name).toBe('myapp');
      expect(packageJson.nx.sourceRoot).toBe('myapp/src');
      // Make sure keys are in idiomatic order
      expect(Object.keys(packageJson)).toMatchInlineSnapshot(`
        [
          "name",
          "version",
          "private",
          "dependencies",
          "nx",
        ]
      `);
    });

    it('should generate project.json if useProjectJson is true', async () => {
      await applicationGenerator(tree, {
        linter: 'eslint',
        directory: 'myapp',
        appDir: true,
        unitTestRunner: 'jest',
        style: 'css',
        e2eTestRunner: 'cypress',
        useProjectJson: true,
        skipFormat: true,
      });

      expect(tree.exists('myapp/project.json')).toBeTruthy();
      expect(readProjectConfiguration(tree, '@proj/myapp'))
        .toMatchInlineSnapshot(`
        {
          "$schema": "../node_modules/nx/schemas/project-schema.json",
          "name": "@proj/myapp",
          "projectType": "application",
          "root": "myapp",
          "sourceRoot": "myapp/src",
          "tags": [],
          "targets": {},
        }
      `);
      expect(readJson(tree, 'myapp/package.json').nx).toBeUndefined();
      expect(tree.exists('myapp-e2e/project.json')).toBeTruthy();
      expect(readProjectConfiguration(tree, '@proj/myapp-e2e'))
        .toMatchInlineSnapshot(`
        {
          "$schema": "../node_modules/nx/schemas/project-schema.json",
          "implicitDependencies": [
            "@proj/myapp",
          ],
          "name": "@proj/myapp-e2e",
          "projectType": "application",
          "root": "myapp-e2e",
          "sourceRoot": "myapp-e2e/src",
          "tags": [],
          "targets": {},
        }
      `);
      expect(readJson(tree, 'myapp-e2e/package.json').nx).toBeUndefined();
    });

    it('should set sourceRoot in project.json to the project root when --src=false', async () => {
      await applicationGenerator(tree, {
        directory: 'myapp',
        appDir: true,
        unitTestRunner: 'jest',
        style: 'css',
        e2eTestRunner: 'none',
        useProjectJson: true,
        src: false,
        skipFormat: true,
      });

      expect(readProjectConfiguration(tree, '@proj/myapp').sourceRoot).toBe(
        'myapp'
      );
      expect(tree.exists('myapp/app/page.tsx')).toBeTruthy();
      expect(tree.exists('myapp/src/app/page.tsx')).toBeFalsy();
    });

    it('should set sourceRoot in package.json to the src directory by default', async () => {
      await applicationGenerator(tree, {
        directory: 'myapp',
        appDir: true,
        unitTestRunner: 'jest',
        style: 'css',
        e2eTestRunner: 'none',
        useProjectJson: false,
        skipFormat: true,
      });

      expect(readJson(tree, 'myapp/package.json').nx).toEqual({
        sourceRoot: 'myapp/src',
      });
      expect(tree.exists('myapp/src/app/page.tsx')).toBeTruthy();
    });

    it('should set sourceRoot in package.json to the project root when --src=false', async () => {
      await applicationGenerator(tree, {
        directory: 'myapp',
        appDir: true,
        unitTestRunner: 'jest',
        style: 'css',
        e2eTestRunner: 'none',
        useProjectJson: false,
        src: false,
        skipFormat: true,
      });

      expect(readJson(tree, 'myapp/package.json').nx).toEqual({
        sourceRoot: 'myapp',
      });
      expect(tree.exists('myapp/app/page.tsx')).toBeTruthy();
      expect(tree.exists('myapp/src/app/page.tsx')).toBeFalsy();
    });

    it('should ignore "out-tsc" from eslint', async () => {
      process.env.ESLINT_USE_FLAT_CONFIG = 'false';
      await applicationGenerator(tree, {
        linter: 'eslint',
        directory: 'myapp',
        style: 'css',
        skipFormat: true,
      });

      const eslintConfig = readJson(tree, 'myapp/.eslintrc.json');
      expect(eslintConfig.ignorePatterns).toContain('**/out-tsc');
    });

    it('should ignore "out-tsc" from eslint with flat config', async () => {
      tree.write('eslint.config.mjs', 'export default [];');

      await applicationGenerator(tree, {
        linter: 'eslint',
        directory: 'myapp',
        style: 'css',
        skipFormat: true,
      });

      const eslintConfig = tree.read('myapp/eslint.config.mjs', 'utf-8');
      expect(eslintConfig).toContain('**/out-tsc');
    });
  });

  describe('--unit-test-runner vitest', () => {
    it('should generate a vitest config and no jest config', async () => {
      const name = 'myapp';
      await applicationGenerator(tree, {
        directory: name,
        style: 'css',
        unitTestRunner: 'vitest',
        skipFormat: true,
      });

      expect(tree.exists(`${name}/jest.config.cts`)).toBeFalsy();
      expect(tree.exists(`${name}/specs/index.spec.tsx`)).toBeTruthy();
      expect(
        readJson(tree, 'package.json').devDependencies['@nx/vite']
      ).toBeUndefined();
      expect(
        readJson(tree, 'package.json').devDependencies['vitest']
      ).toBeDefined();
      expect(tree.read(`${name}/vitest.config.mts`, 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { defineConfig } from 'vitest/config';
        import react from '@vitejs/plugin-react';

        export default defineConfig(() => ({
          root: import.meta.dirname,
          cacheDir: '../node_modules/.vite/myapp',
          plugins: [react()],
          test: {
            name: 'myapp',
            watch: false,
            globals: true,
            environment: 'jsdom',
            include: ['{src,app,pages,specs}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
            reporters: ['default'],
            coverage: {
              reportsDirectory: '../coverage/myapp',
              provider: 'v8' as const,
            }
          },
        }));
        "
      `);
    });

    it('should add test types to tsconfig.json so specs outside src type-check', async () => {
      const name = 'myapp';
      await applicationGenerator(tree, {
        directory: name,
        style: 'css',
        unitTestRunner: 'vitest',
        skipFormat: true,
      });

      const tsconfig = readJson(tree, `${name}/tsconfig.json`);
      expect(tsconfig.compilerOptions.types).toEqual(
        expect.arrayContaining(['vitest/globals', 'node'])
      );
      const tsconfigSpec = readJson(tree, `${name}/tsconfig.spec.json`);
      expect(tsconfigSpec.compilerOptions.types).toEqual(
        expect.arrayContaining(['vitest/globals', 'vite/client', 'node'])
      );
    });
  });

  describe('--unit-test-runner vitest workspace aliases', () => {
    it('should mirror root tsconfig paths as aliases in non-ts-solution workspaces', async () => {
      updateJson(tree, 'tsconfig.base.json', (json) => {
        json.compilerOptions ??= {};
        json.compilerOptions.paths = {
          '@proj/mylib': ['libs/mylib/src/index.ts'],
          '@proj/other/*': ['libs/other/src/*'],
        };
        return json;
      });

      await applicationGenerator(tree, {
        directory: 'myapp',
        style: 'css',
        unitTestRunner: 'vitest',
        skipFormat: true,
      });

      const vitestConfig = tree.read('myapp/vitest.config.mts', 'utf-8');
      expect(vitestConfig).toContain(
        `'@proj/mylib': join(import.meta.dirname, '../libs/mylib/src/index.ts'),`
      );
      expect(vitestConfig).toContain(
        `'@proj/other': join(import.meta.dirname, '../libs/other/src'),`
      );
    });

    it('should resolve root tsconfig paths against its baseUrl', async () => {
      updateJson(tree, 'tsconfig.base.json', (json) => {
        json.compilerOptions ??= {};
        json.compilerOptions.baseUrl = 'src';
        json.compilerOptions.paths = {
          'shared/*': ['shared/*'],
        };
        return json;
      });

      await applicationGenerator(tree, {
        directory: 'myapp',
        style: 'css',
        unitTestRunner: 'vitest',
        skipFormat: true,
      });

      const vitestConfig = tree.read('myapp/vitest.config.mts', 'utf-8');
      expect(vitestConfig).toContain(
        `'shared': join(import.meta.dirname, '../src/shared'),`
      );
    });

    it('should enable allowJs in tsconfig.spec.json for --js apps', async () => {
      await applicationGenerator(tree, {
        directory: 'myapp',
        style: 'css',
        unitTestRunner: 'vitest',
        js: true,
        skipFormat: true,
      });

      const tsconfigSpec = readJson(tree, 'myapp/tsconfig.spec.json');
      expect(tsconfigSpec.compilerOptions.allowJs).toBe(true);
    });
  });

  describe('--unit-test-runner jest', () => {
    it('should use next/jest.js for Jest configuration', async () => {
      const name = 'myapp';
      await applicationGenerator(tree, {
        directory: name,
        style: 'css',
        unitTestRunner: 'jest',
      });

      const jestConfig = tree.read(`${name}/jest.config.cts`, 'utf-8');
      expect(jestConfig).toMatchInlineSnapshot(`
        "const nextJest = require('next/jest.js');

        const createJestConfig = nextJest({
          dir: './',
        });

        const config = {
          displayName: 'myapp',
          preset: '../jest.preset.js',
          transform: {
            '^(?!.*\\\\.(js|jsx|ts|tsx|css|json)$)': '@nx/react/plugins/jest',
          },
          moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx'],
          coverageDirectory: '../coverage/myapp',
          testEnvironment: 'jsdom',
        };

        const jestConfig = createJestConfig(config);

        module.exports = async () => {
          const resolved = await jestConfig();
          // Disable SWC path alias resolution — handled by Nx jest resolver.
          for (const value of Object.values(resolved.transform)) {
            if (Array.isArray(value) && value[1]?.resolvedBaseUrl) {
              value[1] = { ...value[1], resolvedBaseUrl: undefined };
            }
          }
          return resolved;
        };
        "
      `);
    });

    it('should generate JS jest config when --js is used', async () => {
      const name = 'myapp';
      await applicationGenerator(tree, {
        directory: name,
        style: 'css',
        unitTestRunner: 'jest',
        js: true,
      });

      const jestConfig = tree.read(`${name}/jest.config.js`, 'utf-8');
      expect(jestConfig).toMatchInlineSnapshot(`
        "const nextJest = require('next/jest.js');

        const createJestConfig = nextJest({
          dir: './',
        });

        const config = {
          displayName: 'myapp',
          preset: '../jest.preset.js',
          transform: {
            '^(?!.*\\\\.(js|jsx|ts|tsx|css|json)$)': '@nx/react/plugins/jest',
          },
          moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx'],
          coverageDirectory: '../coverage/myapp',
          testEnvironment: 'jsdom',
        };

        const jestConfig = createJestConfig(config);

        module.exports = async () => {
          const resolved = await jestConfig();
          // Disable SWC path alias resolution — handled by Nx jest resolver.
          for (const value of Object.values(resolved.transform)) {
            if (Array.isArray(value) && value[1]?.resolvedBaseUrl) {
              value[1] = { ...value[1], resolvedBaseUrl: undefined };
            }
          }
          return resolved;
        };
        "
      `);
    });
  });
});

describe('app (legacy)', () => {
  let tree: Tree;
  let originalEnv;

  const schema: Schema = {
    directory: 'app',
    appDir: true,
    unitTestRunner: 'jest',
    style: 'css',
    e2eTestRunner: 'cypress',
  };

  beforeAll(() => {
    tree = createTreeWithEmptyWorkspace();
    originalEnv = process.env['NX_ADD_PLUGINS'];
    process.env['NX_ADD_PLUGINS'] = 'false';
  });

  afterAll(() => {
    if (originalEnv) {
      process.env['NX_ADD_PLUGINS'] = originalEnv;
    } else {
      delete process.env['NX_ADD_PLUGINS'];
    }
  });

  it('should infer build and serve targets even for legacy callers', async () => {
    const name = uniq();

    await applicationGenerator(tree, {
      ...schema,
      name,
    });

    const projectConfiguration = readProjectConfiguration(tree, name);
    expect(projectConfiguration.targets.build).toBeUndefined();
    expect(projectConfiguration.targets.serve).toBeUndefined();
  });

  describe('--unit-test-runner jest', () => {
    it('should use next/jest.js for Jest configuration', async () => {
      const name = 'myapp';
      await applicationGenerator(tree, {
        directory: name,
        style: 'css',
        unitTestRunner: 'jest',
      });

      const jestConfig = tree.read(`${name}/jest.config.cts`, 'utf-8');
      expect(jestConfig).toMatchInlineSnapshot(`
        "const nextJest = require('next/jest.js');

        const createJestConfig = nextJest({
          dir: './',
        });

        const config = {
          displayName: 'myapp',
          preset: '../jest.preset.js',
          transform: {
            '^(?!.*\\\\.(js|jsx|ts|tsx|css|json)$)': '@nx/react/plugins/jest',
          },
          moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx'],
          coverageDirectory: '../coverage/myapp',
          testEnvironment: 'jsdom',
        };

        const jestConfig = createJestConfig(config);

        module.exports = async () => {
          const resolved = await jestConfig();
          // Disable SWC path alias resolution — handled by Nx jest resolver.
          for (const value of Object.values(resolved.transform)) {
            if (Array.isArray(value) && value[1]?.resolvedBaseUrl) {
              value[1] = { ...value[1], resolvedBaseUrl: undefined };
            }
          }
          return resolved;
        };
        "
      `);
    });

    it('should generate JS jest config when --js is used', async () => {
      const name = 'myapp2';
      await applicationGenerator(tree, {
        directory: name,
        style: 'css',
        unitTestRunner: 'jest',
        js: true,
      });

      const jestConfig = tree.read(`${name}/jest.config.js`, 'utf-8');
      expect(jestConfig).toMatchInlineSnapshot(`
        "const nextJest = require('next/jest.js');

        const createJestConfig = nextJest({
          dir: './',
        });

        const config = {
          displayName: 'myapp2',
          preset: '../jest.preset.js',
          transform: {
            '^(?!.*\\\\.(js|jsx|ts|tsx|css|json)$)': '@nx/react/plugins/jest',
          },
          moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx'],
          coverageDirectory: '../coverage/myapp2',
          testEnvironment: 'jsdom',
        };

        const jestConfig = createJestConfig(config);

        module.exports = async () => {
          const resolved = await jestConfig();
          // Disable SWC path alias resolution — handled by Nx jest resolver.
          for (const value of Object.values(resolved.transform)) {
            if (Array.isArray(value) && value[1]?.resolvedBaseUrl) {
              value[1] = { ...value[1], resolvedBaseUrl: undefined };
            }
          }
          return resolved;
        };
        "
      `);
    });

    it('should configure tsconfig.spec.json to reference tsconfig.json as runtime config', async () => {
      const name = uniq();
      await applicationGenerator(tree, {
        directory: name,
        style: 'css',
        unitTestRunner: 'jest',
      });

      const tsConfigSpec = readJson(tree, `${name}/tsconfig.spec.json`);

      // Verify that the runtime tsconfig is properly referenced (tsconfig.json for Next.js apps)
      expect(tree.exists(`${name}/tsconfig.json`)).toBe(true);
      expect(tree.exists(`${name}/tsconfig.app.json`)).toBe(false);

      // Verify the jest config and spec config are properly set up
      expect(tsConfigSpec.compilerOptions.jsx).toBe('react');
    });
  });
});

function uniq() {
  return `str-${(Math.random() * 10000).toFixed(0)}`;
}
