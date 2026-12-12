import '@nx/devkit/internal-testing-utils/mock-project-graph';

import {
  readJson,
  readProjectConfiguration,
  Tree,
} from '@nx/devkit/generators';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { validateOptsAgainstSchema } from '@nx/devkit/internals/executors';
import { readFileSync } from 'fs';
import { join } from 'path';
import { presetGenerator, supportedStyles } from './preset';
import { Preset } from '../utils/presets';

const presetSchema = require('./schema.json');

describe('preset', () => {
  let tree: Tree;
  let envBackup: string | undefined;

  beforeEach(() => {
    envBackup = process.env.ESLINT_USE_FLAT_CONFIG;
    delete process.env.ESLINT_USE_FLAT_CONFIG;
    // The tree carries no formatter config, so detection resolves to none and
    // the snapshots record raw generator output - double quotes, no comma
    // spacing, `server:{`. That is
    // valid code that simply has not been formatted; do not "tidy" it, or the
    // snapshots stop matching what a caller who asked for no formatter gets.
    tree = createTreeWithEmptyWorkspace({
      layout: 'apps-libs',
      formatter: 'none',
    });
  });

  afterEach(() => {
    if (envBackup === undefined) delete process.env.ESLINT_USE_FLAT_CONFIG;
    else process.env.ESLINT_USE_FLAT_CONFIG = envBackup;
  });

  describe('formatter', () => {
    // The apps preset generates no project, so nothing downstream configures
    // the formatter and the choice the user passed would be dropped - the next
    // generator to run would then pick the default instead.
    it.each([
      ['prettier', '.prettierrc', '.oxfmtrc.json'],
      ['oxfmt', '.oxfmtrc.json', '.prettierrc'],
    ])(
      'should honour --formatter=%s on the apps preset',
      async (formatter, expected, notExpected) => {
        tree.delete('.prettierrc');

        await presetGenerator(tree, {
          name: 'apps-preset',
          preset: Preset.Apps,
          linter: 'eslint',
          formatter,
        } as any);

        expect(tree.exists(expected)).toBe(true);
        expect(tree.exists(notExpected)).toBe(false);
        // The config alone is not enough: a workspace configured for a
        // formatter it never installed fails `nx format` outright.
        expect(readJson(tree, 'package.json').devDependencies).toHaveProperty(
          formatter
        );
      }
    );

    it.each([
      ['prettier', '.prettierrc', '.oxfmtrc.json'],
      ['oxfmt', '.oxfmtrc.json', '.prettierrc'],
    ])(
      'should honour --formatter=%s on the npm preset',
      async (formatter, expected, notExpected) => {
        // The npm preset generates no project either, so it had been dropping
        // --formatter the same way the apps preset did.
        tree.delete('.prettierrc');

        await presetGenerator(tree, {
          name: 'npm-preset',
          preset: Preset.NPM,
          linter: 'eslint',
          formatter,
        } as any);

        expect(tree.exists(expected)).toBe(true);
        expect(tree.exists(notExpected)).toBe(false);
        expect(readJson(tree, 'package.json').devDependencies).toHaveProperty(
          formatter
        );
      }
    );

    it.each([['prettier'], ['oxfmt']])(
      'should honour --formatter=%s on the ts preset',
      async (formatter) => {
        tree.delete('.prettierrc');

        await presetGenerator(tree, {
          name: 'ts-preset',
          preset: Preset.TS,
          linter: 'eslint',
          formatter,
        } as any);

        expect(readJson(tree, 'package.json').devDependencies).toHaveProperty(
          formatter
        );
      }
    );

    it.each([['prettier'], ['oxfmt']])(
      'should not touch package.json on the ts preset with --skipInstall and --formatter=%s',
      async (formatter) => {
        tree.delete('.prettierrc');
        // The whole file, not just the formatter entry: any change here makes
        // `installPackagesTask` run a real install, which is exactly what
        // `--skipInstall` promises not to do.
        const packageJsonBefore = tree.read('package.json', 'utf-8');

        await presetGenerator(tree, {
          name: 'ts-preset',
          preset: Preset.TS,
          linter: 'eslint',
          formatter,
          skipInstall: true,
        } as any);

        expect(tree.read('package.json', 'utf-8')).toBe(packageJsonBefore);
        // The choice is not dropped: the config survives, so formatter
        // detection re-adds the dependency on the next @nx/js:init run.
        expect(
          tree.exists(formatter === 'oxfmt' ? '.oxfmtrc.json' : '.prettierrc')
        ).toBe(true);
      }
    );

    it('should configure nothing when the formatter is none', async () => {
      tree.delete('.prettierrc');

      await presetGenerator(tree, {
        name: 'apps-preset',
        preset: Preset.Apps,
        linter: 'eslint',
        formatter: 'none',
      } as any);

      expect(tree.exists('.prettierrc')).toBe(false);
      expect(tree.exists('.oxfmtrc.json')).toBe(false);
    });
  });

  it(`should create files (preset = angular-monorepo)`, async () => {
    const name = `angular-preset-monorepo`;
    await presetGenerator(tree, {
      name,
      preset: Preset.AngularMonorepo,
      style: 'css',
      linter: 'eslint',
    });
    expect(tree.children(`apps/${name}`).sort()).toMatchInlineSnapshot(`
      [
        "eslint.config.mjs",
        "project.json",
        "public",
        "src",
        "tsconfig.app.json",
        "tsconfig.json",
        "tsconfig.spec.json",
      ]
    `);
    expect(tree.children(`apps/${name}/src/`).sort()).toMatchInlineSnapshot(`
      [
        "app",
        "index.html",
        "main.ts",
        "styles.css",
      ]
    `);
    expect(tree.children(`apps/${name}/src/app`).sort()).toMatchInlineSnapshot(`
      [
        "app-module.ts",
        "app.css",
        "app.html",
        "app.spec.ts",
        "app.ts",
        "nx-welcome.ts",
      ]
    `);
  }, 60_000);

  it(`should create files (preset = web-components)`, async () => {
    const name = `webcomponents-preset`;
    await presetGenerator(tree, {
      name,
      preset: Preset.WebComponents,
    });
    expect(tree.exists(`/apps/${name}/src/main.ts`)).toBe(true);
  });

  it(`should create files (preset = react-monorepo)`, async () => {
    const name = `react-preset-monorepo`;
    await presetGenerator(tree, {
      name,
      preset: Preset.ReactMonorepo,
      style: 'css',
      linter: 'eslint',
    });
    expect(tree.exists(`/apps/${name}/src/main.tsx`)).toBe(true);
    expect(tree.read(`apps/${name}/webpack.config.js`, 'utf-8'))
      .toMatchInlineSnapshot(`
        "const { NxAppWebpackPlugin } = require('@nx/webpack/app-plugin');
        const { NxReactWebpackPlugin } = require('@nx/react/webpack-plugin');
        const { join } = require('path');

        module.exports = {
          output: {
            path: join(__dirname, '../../dist/apps/react-preset-monorepo'),
            clean: true,
          },
          devServer: {
            port: 4200,
            historyApiFallback: {
              index: '/index.html',
              disableDotRule: true,
              htmlAcceptHeaders: ['text/html', 'application/xhtml+xml'],
            },
          },
          plugins: [
            new NxAppWebpackPlugin({
              tsConfig: './tsconfig.app.json',
              compiler: 'babel',
              main: './src/main.tsx',
              index: './src/index.html',
              baseHref: '/',
              assets: ["./src/favicon.ico","./src/assets"],
              styles: ["./src/styles.css"],
              outputHashing: process.env['NODE_ENV'] === 'production' ? 'all' : 'none',
              optimization: process.env['NODE_ENV'] === 'production',
            }),
            new NxReactWebpackPlugin(),
          ],
        };
        "
      `);
  });

  it(`should create files (preset = vue-monorepo)`, async () => {
    const name = `vue-preset-monorepo`;
    await presetGenerator(tree, {
      name,
      preset: Preset.VueMonorepo,
      style: 'css',
      linter: 'eslint',
    });
    expect(tree.exists(`apps/${name}/src/main.ts`)).toBe(true);
    expect(tree.read(`apps/${name}/vite.config.mts`, 'utf-8'))
      .toMatchInlineSnapshot(`
        "/// <reference types='vitest' />
        import { defineConfig } from 'vite';
        import vue from '@vitejs/plugin-vue';
        import { nxReadySignal } from '@nx/vite/plugins/nx-ready-signal.plugin';

        export default defineConfig(() => ({
          root: import.meta.dirname,
          cacheDir: '../../node_modules/.vite/apps/vue-preset-monorepo',
          server:{
            port: 4200,
            host: 'localhost',
          },
          preview:{
            port: 4300,
            host: 'localhost',
          },
          resolve: {
            tsconfigPaths: true,
          },
          plugins: [vue(), nxReadySignal()],
          // Uncomment this if you are using workers.
          // worker: {
          //  plugins: [],
          // },
          build: {
            outDir: '../../dist/apps/vue-preset-monorepo',
            emptyOutDir: true,
            reportCompressedSize: true,
            commonjsOptions: {
              transformMixedEsModules: true,
            },
          },
          test: {
            name: 'vue-preset-monorepo',
            watch: false,
            globals: true,
            environment: 'jsdom',
            include: ['{src,tests}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
            reporters: ['default'],
            coverage: {
              reportsDirectory: '../../coverage/apps/vue-preset-monorepo',
              provider: 'v8' as const,
            }
          },
        }));
        "
      `);
  });

  it(`should create files (preset = nuxt)`, async () => {
    const name = `nuxt-preset`;
    await presetGenerator(tree, {
      name,
      preset: Preset.Nuxt,
      style: 'css',
      linter: 'eslint',
    });
    // Nuxt v4 uses app directory structure by default
    expect(tree.exists(`apps/${name}/app/app.vue`)).toBe(true);
    expect(readProjectConfiguration(tree, name)).toBeDefined();
  });

  it(`should pass Angular-specific style options to the application generator`, async () => {
    const name = `angular-less-preset-monorepo`;
    await presetGenerator(tree, {
      name,
      preset: Preset.AngularMonorepo,
      style: 'less',
      linter: 'eslint',
    });

    expect(tree.exists(`/apps/${name}/src/styles.less`)).toBe(true);
  });

  it(`should create files (preset = next)`, async () => {
    const name = `next-preset`;
    await presetGenerator(tree, {
      name,
      preset: Preset.NextJs,
      style: 'css',
      linter: 'eslint',
    });
    expect(tree.exists(`/apps/${name}/src/app/page.tsx`)).toBe(true);
  });

  it.each([
    [Preset.ReactMonorepo, 'none'],
    [Preset.NextJs, 'none'],
    [Preset.AngularMonorepo, 'sass'],
    [Preset.AngularMonorepo, 'less'],
  ])('should allow %s to validate its %s style option', (preset, style) => {
    expect(() =>
      validateOptsAgainstSchema(
        {
          name: 'my-app',
          preset,
          style,
        },
        presetSchema
      )
    ).not.toThrow();
  });

  it.each([
    [Preset.AngularMonorepo, 'none'],
    [Preset.AngularStandalone, 'SCSS'],
    [Preset.VueMonorepo, 'less'],
    [Preset.Nuxt, 'less'],
    [Preset.WebComponents, 'none'],
  ])(
    'should reject %s with the unsupported style %s before generating files',
    async (preset, style) => {
      const changesBefore = tree.listChanges();

      await expect(
        presetGenerator(tree, {
          name: 'my-app',
          preset,
          style,
          linter: 'eslint',
        })
      ).rejects.toThrow(`Invalid style: ${style}.`);
      expect(tree.listChanges()).toEqual(changesBefore);
    }
  );

  it.each([
    [Preset.AngularMonorepo, 'angular'],
    [Preset.AngularStandalone, 'angular'],
    [Preset.ReactMonorepo, 'react'],
    [Preset.ReactStandalone, 'react'],
    [Preset.NextJs, 'next'],
    [Preset.NextJsStandalone, 'next'],
    [Preset.VueMonorepo, 'vue'],
    [Preset.VueStandalone, 'vue'],
    [Preset.Nuxt, 'nuxt'],
    [Preset.NuxtStandalone, 'nuxt'],
    [Preset.WebComponents, 'web'],
  ])(
    'should accept exactly the styles the %s application generator supports',
    (preset, pkg) => {
      const schema = JSON.parse(
        readFileSync(
          join(
            __dirname,
            `../../../../${pkg}/src/generators/application/schema.json`
          ),
          'utf-8'
        )
      );

      expect(supportedStyles[preset]).toEqual(schema.properties.style.enum);
    }
  );

  it(`should create files (preset = express)`, async () => {
    const name = `express-preset`;
    await presetGenerator(tree, {
      name,
      preset: Preset.Express,
      linter: 'eslint',
    });

    expect(tree.exists(`apps/${name}/src/main.ts`)).toBe(true);
    expect(tree.exists(`apps/${name}/eslint.config.mjs`)).toBe(true);
  });

  it('should pass the node bundler through (preset = node-monorepo)', async () => {
    const name = 'node-preset';
    await presetGenerator(tree, {
      name,
      preset: Preset.NodeMonorepo,
      bundler: 'rolldown',
      linter: 'none',
      framework: 'none',
    });

    expect(tree.exists(`apps/${name}/rolldown.config.ts`)).toBe(true);
  });

  it('should pass the tsc bundler through instead of falling back (preset = node-monorepo)', async () => {
    // tsc needs a TS solution workspace, so a forwarded value fails loudly.
    await expect(
      presetGenerator(tree, {
        name: 'node-preset',
        preset: Preset.NodeMonorepo,
        bundler: 'tsc',
        linter: 'none',
        framework: 'none',
      })
    ).rejects.toThrow(/requires a TypeScript solution workspace/);
  });

  it('should create files (preset = react-native)', async () => {
    const name = `react-native-preset`;
    await presetGenerator(tree, {
      name,
      preset: Preset.ReactNative,
      linter: 'eslint',
    });

    expect(tree.exists(`/apps/${name}/src/app/App.tsx`)).toBe(true);
  });

  it(`should create files (preset = react-standalone & bundler = webpack)`, async () => {
    const name = `react-standalone-preset-webpack`;
    await presetGenerator(tree, {
      name,
      preset: Preset.ReactStandalone,
      style: 'css',
      linter: 'eslint',
      bundler: 'webpack',
    });
    expect(tree.exists('webpack.config.js')).toBe(true);
    expect(tree.read('webpack.config.js', 'utf-8')).toMatchInlineSnapshot(`
      "const { NxAppWebpackPlugin } = require('@nx/webpack/app-plugin');
      const { NxReactWebpackPlugin } = require('@nx/react/webpack-plugin');
      const { join } = require('path');

      module.exports = {
        output: {
          path: join(__dirname, 'dist/react-standalone-preset-webpack'),
          clean: true,
        },
        devServer: {
          port: 4200,
          historyApiFallback: {
            index: '/index.html',
            disableDotRule: true,
            htmlAcceptHeaders: ['text/html', 'application/xhtml+xml'],
          },
        },
        plugins: [
          new NxAppWebpackPlugin({
            tsConfig: './tsconfig.app.json',
            compiler: 'babel',
            main: './src/main.tsx',
            index: './src/index.html',
            baseHref: '/',
            assets: ["./src/favicon.ico","./src/assets"],
            styles: ["./src/styles.css"],
            outputHashing: process.env['NODE_ENV'] === 'production' ? 'all' : 'none',
            optimization: process.env['NODE_ENV'] === 'production',
          }),
          new NxReactWebpackPlugin(),
        ],
      };
      "
    `);
  });

  it(`should create files (preset = react-standalone & bundler = vite)`, async () => {
    const name = `react-standalone-preset-vite`;
    await presetGenerator(tree, {
      name,
      preset: Preset.ReactStandalone,
      style: 'css',
      linter: 'eslint',
      bundler: 'vite',
    });
    expect(tree.exists('vite.config.mts')).toBe(true);
    expect(tree.read('vite.config.mts', 'utf-8')).toMatchInlineSnapshot(`
      "/// <reference types='vitest' />
      import { defineConfig } from 'vite';
      import react from '@vitejs/plugin-react';
      import { nxReadySignal } from '@nx/vite/plugins/nx-ready-signal.plugin';

      export default defineConfig(() => ({
        root: import.meta.dirname,
        cacheDir: './node_modules/.vite/react-standalone-preset-vite',
        server:{
          port: 4200,
          host: 'localhost',
        },
        preview:{
          port: 4300,
          host: 'localhost',
        },
        resolve: {
          tsconfigPaths: true,
        },
        plugins: [react(), nxReadySignal()],
        // Uncomment this if you are using workers.
        // worker: {
        //  plugins: [],
        // },
        build: {
          outDir: './dist/react-standalone-preset-vite',
          emptyOutDir: true,
          reportCompressedSize: true,
          commonjsOptions: {
            transformMixedEsModules: true,
          },
        },
        test: {
          name: 'react-standalone-preset-vite',
          watch: false,
          globals: true,
          environment: 'jsdom',
          include: ['{src,tests}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
          reporters: ['default'],
          coverage: {
            reportsDirectory: './coverage/react-standalone-preset-vite',
            provider: 'v8' as const,
          }
        },
      }));
      "
    `);
  });

  it(`should create files (preset = vue-standalone)`, async () => {
    const name = `vue-standalone-preset`;
    await presetGenerator(tree, {
      name,
      preset: Preset.VueStandalone,
      style: 'css',
      e2eTestRunner: 'cypress',
    });
    expect(tree.exists('vite.config.mts')).toBe(true);
    expect(tree.read('vite.config.mts', 'utf-8')).toMatchInlineSnapshot(`
      "/// <reference types='vitest' />
      import { defineConfig } from 'vite';
      import vue from '@vitejs/plugin-vue';
      import { nxReadySignal } from '@nx/vite/plugins/nx-ready-signal.plugin';

      export default defineConfig(() => ({
        root: import.meta.dirname,
        cacheDir: './node_modules/.vite/vue-standalone-preset',
        server:{
          port: 4200,
          host: 'localhost',
        },
        preview:{
          port: 4300,
          host: 'localhost',
        },
        resolve: {
          tsconfigPaths: true,
        },
        plugins: [vue(), nxReadySignal()],
        // Uncomment this if you are using workers.
        // worker: {
        //  plugins: [],
        // },
        build: {
          outDir: './dist/vue-standalone-preset',
          emptyOutDir: true,
          reportCompressedSize: true,
          commonjsOptions: {
            transformMixedEsModules: true,
          },
        },
        test: {
          name: 'vue-standalone-preset',
          watch: false,
          globals: true,
          environment: 'jsdom',
          include: ['{src,tests}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
          reporters: ['default'],
          coverage: {
            reportsDirectory: './coverage/vue-standalone-preset',
            provider: 'v8' as const,
          }
        },
      }));
      "
    `);
  });

  it(`should create files (preset = nuxt-standalone)`, async () => {
    const name = `nuxt-standalone-preset`;
    await presetGenerator(tree, {
      name,
      preset: Preset.NuxtStandalone,
      style: 'css',
      e2eTestRunner: 'cypress',
    });
    expect(tree.exists('nuxt.config.ts')).toBe(true);
    expect(readProjectConfiguration(tree, name)).toBeDefined();
  });
});
