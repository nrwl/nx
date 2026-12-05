import type { Configuration } from '@rspack/core';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as devkit from '@nx/devkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AngularRspackPluginOptions } from '../models';
import * as postcssConfiguration from '../utils/postcss-configuration';
import type { NgRspackPlugin } from '../plugins/ng-rspack';
import { READY_SIGNAL_PLUGIN } from '../utils/dev-server-ready-signal';
import { isRspackV2 } from '../utils/rspack-version';
import { handleConfigurations } from './config-utils/user-defined-config-helpers';
import { _createConfig, createConfig } from './create-config';

vi.mock('../utils/rspack-version', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/rspack-version')>();
  return { isRspackV2: vi.fn(actual.isRspackV2) };
});

vi.mock('@nx/devkit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nx/devkit')>()),
  createProjectGraphAsync: async () => null,
  readCachedProjectGraph: () => null,
}));

function findNgRspackPlugin(config: Configuration) {
  const plugin = config.plugins?.find(
    (candidate): candidate is NgRspackPlugin =>
      candidate?.constructor.name === 'NgRspackPlugin'
  );
  if (!plugin) {
    throw new Error('Config has no NgRspackPlugin.');
  }
  return plugin;
}

describe('createConfig', () => {
  const configBase: AngularRspackPluginOptions = {
    browser: './src/main.ts',
    index: './src/index.html',
    tsConfig: './tsconfig.base.json',
    outputPath: './dist',
    inlineStyleLanguage: 'css',
    polyfills: [],
    styles: [],
    assets: [],
    fileReplacements: [],
    optimization: true,
    outputHashing: 'all',
    scripts: [],
    aot: true,
    skipTypeChecking: false,
    deleteOutputPath: false,
  };

  beforeEach(() => {
    vi.stubEnv('NODE_ENV', '');
    vi.stubEnv('NGRS_CONFIG', '');
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('should create config for mode "production" when optimization=true', async () => {
    await expect(_createConfig(configBase)).resolves.toStrictEqual([
      expect.objectContaining({ mode: 'production' }),
    ]);
  }, 10000);

  it('should create config for mode "development" when optimization=false', async () => {
    await expect(
      _createConfig({ ...configBase, optimization: false })
    ).resolves.toStrictEqual([
      expect.objectContaining({ mode: 'development' }),
    ]);
  });

  it('should derive the TS transpilation rule semantics from the tsconfig', async () => {
    const root = await mkdtemp(join(tmpdir(), 'create-config-swc-'));
    try {
      await writeFile(
        join(root, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            experimentalDecorators: true,
            emitDecoratorMetadata: true,
            target: 'ES2022',
          },
          files: [],
        })
      );
      const configs = await _createConfig({
        ...configBase,
        root,
        tsConfig: join(root, 'tsconfig.json'),
      });

      const tsRule = configs[0].module?.rules?.find(
        (rule) =>
          typeof rule === 'object' &&
          rule !== null &&
          (
            rule as { use?: Array<{ loader?: string }> }
          ).use?.[0]?.loader?.includes('swc-loader')
      ) as unknown as {
        use: Array<{
          options: {
            jsc: {
              parser: { decorators?: boolean };
              transform?: {
                legacyDecorator?: boolean;
                decoratorMetadata?: boolean;
                useDefineForClassFields?: boolean;
              };
            };
          };
        }>;
      };

      expect(tsRule).toBeDefined();
      expect(tsRule.use[0].options.jsc.parser.decorators).toBe(true);
      expect(tsRule.use[0].options.jsc.transform).toMatchObject({
        legacyDecorator: true,
        decoratorMetadata: true,
        useDefineForClassFields: true,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('should derive the TS transpilation rule semantics from an overridden tsconfig', async () => {
    const root = await mkdtemp(join(tmpdir(), 'create-config-swc-override-'));
    try {
      await writeFile(
        join(root, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            experimentalDecorators: true,
            target: 'ES2022',
          },
          files: [],
        })
      );
      await writeFile(
        join(root, 'tsconfig.custom.json'),
        JSON.stringify({
          compilerOptions: { target: 'ES2022' },
          files: [],
        })
      );
      const configs = await _createConfig(
        { ...configBase, root, tsConfig: join(root, 'tsconfig.json') },
        { resolve: { tsConfig: join(root, 'tsconfig.custom.json') } }
      );

      const tsRule = configs[0].module?.rules?.find(
        (rule) =>
          typeof rule === 'object' &&
          rule !== null &&
          (
            rule as { use?: Array<{ loader?: string }> }
          ).use?.[0]?.loader?.includes('swc-loader')
      ) as unknown as {
        use: Array<{
          options: { jsc: { transform?: { legacyDecorator?: boolean } } };
        }>;
      };

      expect(tsRule).toBeDefined();
      // The override tsconfig omits experimentalDecorators, so the rule uses
      // standard decorator semantics even though options.tsConfig enables the
      // legacy ones.
      expect(tsRule.use[0].options.jsc.transform).toMatchObject({
        legacyDecorator: false,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('should split the TS transpilation rules by extension for JSX support', async () => {
    const root = await mkdtemp(join(tmpdir(), 'create-config-swc-jsx-'));
    try {
      await writeFile(
        join(root, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: { target: 'ES2022', jsx: 'react-jsx' },
          files: [],
        })
      );
      const configs = await _createConfig({
        ...configBase,
        root,
        tsConfig: join(root, 'tsconfig.json'),
      });

      const swcRules = (configs[0].module?.rules ?? []).filter(
        (rule) =>
          typeof rule === 'object' &&
          rule !== null &&
          (
            rule as { use?: Array<{ loader?: string }> }
          ).use?.[0]?.loader?.includes('swc-loader')
      ) as unknown as Array<{
        use: Array<{
          options: {
            jsc: {
              parser: { tsx?: boolean };
              transform?: { react?: { runtime?: string } };
            };
          };
        }>;
      }>;

      expect(swcRules).toHaveLength(2);
      expect(swcRules[0].use[0].options.jsc.parser.tsx).toBe(false);
      expect(swcRules[1].use[0].options.jsc.parser.tsx).toBe(true);
      expect(swcRules[1].use[0].options.jsc.transform?.react).toMatchObject({
        runtime: 'automatic',
      });
      // The tsconfig is parsed once; both rules share the same transform.
      expect(swcRules[0].use[0].options.jsc.transform).toBe(
        swcRules[1].use[0].options.jsc.transform
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('should share the license inputs between the browser and server configs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'create-config-ssr-'));
    try {
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'src', 'main.server.ts'), '');
      await writeFile(join(root, 'src', 'server.ts'), '');

      const configs = await _createConfig({
        ...configBase,
        root,
        server: './src/main.server.ts',
        ssr: { entry: './src/server.ts' },
      });

      expect(configs).toHaveLength(2);
      const [browserPlugin, serverPlugin] = configs.map((config) =>
        config.plugins?.find(
          (plugin): plugin is NgRspackPlugin =>
            plugin?.constructor.name === 'NgRspackPlugin'
        )
      );
      expect(browserPlugin?.['sharedLicenseInputs']).toBeInstanceOf(Map);
      expect(browserPlugin?.['sharedLicenseInputs']).toBe(
        serverPlugin?.['sharedLicenseInputs']
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);

  it('should share one Angular compilation between the browser and server configs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'create-config-ssr-'));
    try {
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'src', 'main.server.ts'), '');
      await writeFile(join(root, 'src', 'server.ts'), '');

      const configs = await _createConfig({
        ...configBase,
        root,
        server: './src/main.server.ts',
        ssr: { entry: './src/server.ts' },
      });

      expect(configs).toHaveLength(2);
      const [browserPlugin, serverPlugin] = configs.map((config) =>
        config.plugins?.find(
          (plugin): plugin is NgRspackPlugin =>
            plugin?.constructor.name === 'NgRspackPlugin'
        )
      );
      expect(browserPlugin?.['sharedAngularPlugin']).toBeDefined();
      expect(browserPlugin?.['sharedAngularPlugin']).toBe(
        serverPlugin?.['sharedAngularPlugin']
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);

  async function createSsrProjectRoot(
    ssrPackageVersion = '22.0.0',
    rspackCoreVersion: string | null = '2.0.0',
    zoneJsInstalled = false
  ): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'create-config-ssr-'));
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'main.server.ts'), '');
    await writeFile(join(root, 'src', 'server.ts'), '');
    // The engine wiring is only set up when @angular/ssr is installed.
    const ssrPackageDir = join(root, 'node_modules', '@angular', 'ssr');
    await mkdir(ssrPackageDir, { recursive: true });
    await writeFile(
      join(ssrPackageDir, 'package.json'),
      JSON.stringify({
        name: '@angular/ssr',
        version: ssrPackageVersion,
        main: 'index.js',
      })
    );
    await writeFile(join(ssrPackageDir, 'index.js'), '');
    // The manifest virtual module is only used when the project's own
    // @rspack/core supports it.
    if (rspackCoreVersion !== null) {
      const rspackPackageDir = join(root, 'node_modules', '@rspack', 'core');
      await mkdir(rspackPackageDir, { recursive: true });
      await writeFile(
        join(rspackPackageDir, 'package.json'),
        JSON.stringify({
          name: '@rspack/core',
          version: rspackCoreVersion,
          main: 'index.js',
        })
      );
      await writeFile(join(rspackPackageDir, 'index.js'), '');
    }
    if (zoneJsInstalled) {
      const zoneJsPackageDir = join(root, 'node_modules', 'zone.js');
      await mkdir(zoneJsPackageDir, { recursive: true });
      await writeFile(
        join(zoneJsPackageDir, 'package.json'),
        JSON.stringify({
          name: 'zone.js',
          version: '0.16.2',
          main: 'index.js',
        })
      );
      await writeFile(join(zoneJsPackageDir, 'index.js'), '');
    }
    return root;
  }

  function findServerExportsRule(
    config: Configuration
  ): { options: Record<string, unknown> } | undefined {
    return config.module?.rules?.find(
      (rule) =>
        typeof rule === 'object' &&
        rule !== null &&
        'loader' in rule &&
        typeof rule.loader === 'string' &&
        rule.loader.includes('platform-server-exports')
    ) as { options: Record<string, unknown> } | undefined;
  }

  function findSideEffectsRules(
    config: Configuration
  ): { include?: unknown; sideEffects?: unknown }[] {
    return (config.module?.rules ?? []).filter(
      (rule) =>
        typeof rule === 'object' &&
        rule !== null &&
        'sideEffects' in rule &&
        rule.sideEffects === true
    ) as { include?: unknown; sideEffects?: unknown }[];
  }

  it('should not enable zone.js for a zoneless SSR app when the package is installed', async () => {
    const root = await createSsrProjectRoot('22.0.0', '2.0.0', true);
    try {
      const configs = await _createConfig({
        ...configBase,
        root,
        polyfills: [],
        server: './src/main.server.ts',
        ssr: { entry: './src/server.ts' },
      });

      const serverExportsRule = findServerExportsRule(configs[1]);
      expect(serverExportsRule.options.zoneJsImport).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);

  it.each(['zone.js'])(
    'should enable zone.js when %s is configured as a polyfill',
    async (polyfill) => {
      const root = await createSsrProjectRoot('22.0.0', '2.0.0', true);
      try {
        const configs = await _createConfig({
          ...configBase,
          root,
          polyfills: [polyfill],
          server: './src/main.server.ts',
          ssr: { entry: './src/server.ts' },
        });

        const serverExportsRule = findServerExportsRule(configs[1]);
        expect(serverExportsRule.options.zoneJsImport).toBe('zone.js/node');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    10000
  );

  it.each(['2.0.0', '1.5.0'])(
    'should wire the server entry loader with the engine manifest inputs when the project @rspack/core is %s',
    async (rspackCoreVersion) => {
      const root = await createSsrProjectRoot('22.0.0', rspackCoreVersion);
      try {
        const configs = await _createConfig({
          ...configBase,
          root,
          server: './src/main.server.ts',
          ssr: { entry: './src/server.ts' },
          baseHref: '/app/',
          security: { allowedHosts: ['example.com'] },
        });

        expect(configs).toHaveLength(2);
        const serverExportsRule = findServerExportsRule(configs[1]);

        expect(serverExportsRule).toBeDefined();
        expect(serverExportsRule?.options.engineWiring).toMatchObject({
          mainServerEntry: join(root, 'src', 'main.server.ts'),
          baseHref: '/app/',
          // Posix-normalized by the config, so a native join would fail on
          // Windows.
          browserOutputRelativePath: '../browser',
          allowedHosts: ['example.com'],
          manifestModuleRequest: expect.stringContaining(
            '__ng-rspack-ssr-entry-manifest__'
          ),
        });
        expect(
          configs[1].plugins?.some(
            (plugin) => plugin?.constructor.name === 'EngineManifestPlugin'
          )
        ).toBe(true);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    10000
  );

  it('should mark the engine manifest virtual module as having side effects', async () => {
    const root = await createSsrProjectRoot('22.0.0', '2.0.0');
    try {
      const configs = await _createConfig({
        ...configBase,
        root,
        server: './src/main.server.ts',
        ssr: { entry: './src/server.ts' },
      });

      const manifestModuleRequest = (
        findServerExportsRule(configs[1])?.options.engineWiring as Record<
          string,
          unknown
        >
      ).manifestModuleRequest;
      expect(manifestModuleRequest).toEqual(
        expect.stringContaining('__ng-rspack-ssr-entry-manifest__')
      );
      // Without it, a package.json `sideEffects` setting lets rspack drop
      // the side-effect-only import of the manifest from the SSR entry.
      expect(findSideEffectsRules(configs[1])).toContainEqual({
        include: [manifestModuleRequest],
        sideEffects: true,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);

  it.each([
    ['does not support virtual modules', '1.4.5'],
    ['is not installed', null],
  ])(
    'should inline the manifest registration when the project @rspack/core %s',
    async (_, rspackCoreVersion) => {
      const root = await createSsrProjectRoot('22.0.0', rspackCoreVersion);
      try {
        const configs = await _createConfig({
          ...configBase,
          root,
          server: './src/main.server.ts',
          ssr: { entry: './src/server.ts' },
        });

        const serverExportsRule = findServerExportsRule(configs[1]);
        expect(serverExportsRule?.options.engineWiring).toBeDefined();
        expect(
          (serverExportsRule?.options.engineWiring as Record<string, unknown>)
            .manifestModuleRequest
        ).toBeUndefined();
        expect(
          findSideEffectsRules(configs[1]).some((rule) =>
            JSON.stringify(rule.include ?? '').includes(
              '__ng-rspack-ssr-entry-manifest__'
            )
          )
        ).toBe(false);
        expect(
          configs[1].plugins?.some(
            (plugin) => plugin?.constructor.name === 'EngineManifestPlugin'
          )
        ).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    10000
  );

  it.each(['20.3.16', '21.0.6', '21.1.0', '21.1.4'])(
    'should reject the "security.allowedHosts" option when @angular/ssr %s does not support it',
    async (ssrVersion) => {
      const root = await createSsrProjectRoot(ssrVersion);
      try {
        await expect(
          _createConfig({
            ...configBase,
            root,
            server: './src/main.server.ts',
            ssr: { entry: './src/server.ts' },
            security: { allowedHosts: ['example.com'] },
          })
        ).rejects.toThrow(
          `The "security.allowedHosts" option requires "@angular/ssr" version 21.2.0 or greater, 21.1.5 or greater within 21.1, or 20.3.17 or greater within 20.3. You are currently using version ${ssrVersion}.`
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    10000
  );

  it.each(['20.3.17', '21.1.5', '21.2.0'])(
    'should accept the "security.allowedHosts" option when @angular/ssr %s supports it',
    async (ssrVersion) => {
      const root = await createSsrProjectRoot(ssrVersion);
      try {
        const configs = await _createConfig({
          ...configBase,
          root,
          server: './src/main.server.ts',
          ssr: { entry: './src/server.ts' },
          security: { allowedHosts: ['example.com'] },
        });

        const serverExportsRule = findServerExportsRule(configs[1]);
        expect(serverExportsRule?.options.engineWiring).toMatchObject({
          allowedHosts: ['example.com'],
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    10000
  );

  it('should ignore an empty "security.allowedHosts" when @angular/ssr does not support the option', async () => {
    const root = await createSsrProjectRoot('21.1.0');
    try {
      const configs = await _createConfig({
        ...configBase,
        root,
        server: './src/main.server.ts',
        ssr: { entry: './src/server.ts' },
        security: { allowedHosts: [] },
      });

      const serverExportsRule = findServerExportsRule(configs[1]);
      expect(serverExportsRule?.options.engineWiring).toBeDefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);

  it('should reload on source changes only for SSR apps served by a separate server', async () => {
    const root = await createSsrProjectRoot();
    vi.stubEnv('WEBPACK_SERVE', 'true');
    try {
      const [forkedSsrConfig] = await _createConfig({
        ...configBase,
        root,
        server: './src/main.server.ts',
        ssr: { entry: './src/server.ts' },
      });
      expect((forkedSsrConfig.devServer || {}).watchFiles).toEqual([
        './src/**/*.*',
        './public/**/*.*',
      ]);

      const [devServerSsrConfig] = await _createConfig({
        ...configBase,
        root,
        server: './src/main.server.ts',
        ssr: { entry: './src/server.ts', serveFromDevServer: true },
      });
      const [browserOnlyConfig] = await _createConfig({ ...configBase, root });
      for (const config of [devServerSsrConfig, browserOnlyConfig]) {
        expect(config.devServer).not.toHaveProperty('watchFiles');
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);

  it('should keep devServer overrides off the server build while serving', async () => {
    const root = await createSsrProjectRoot();
    vi.stubEnv('WEBPACK_SERVE', 'true');
    try {
      const [browserConfig, serverConfig] = await _createConfig(
        {
          ...configBase,
          root,
          server: './src/main.server.ts',
          ssr: { entry: './src/server.ts' },
        },
        { devServer: { headers: { 'x-override': '1' } } }
      );

      expect(browserConfig.devServer).toMatchObject({
        headers: { 'x-override': '1' },
      });
      expect(serverConfig.devServer).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);

  it('should warn once per process that serving SSR from a separate server is deprecated', async () => {
    // A fresh module, since earlier tests already printed the warning.
    vi.resetModules();
    const { _createConfig: createFreshConfig } =
      await import('./create-config.js');
    const root = await createSsrProjectRoot();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deprecationWarnings = () =>
      warnSpy.mock.calls.filter(([message]) =>
        String(message).includes('Serving SSR from a separate server')
      );
    const options: AngularRspackPluginOptions = {
      ...configBase,
      root,
      server: './src/main.server.ts',
      ssr: { entry: './src/server.ts' },
    };
    try {
      await createFreshConfig(options);
      vi.stubEnv('WEBPACK_SERVE', 'true');
      await createFreshConfig({
        ...options,
        ssr: { entry: './src/server.ts', serveFromDevServer: true },
      });
      await createFreshConfig({ ...configBase, root });
      // Graph creation inside `rspack serve` inherits its environment.
      global.NX_GRAPH_CREATION = true;
      await createFreshConfig(options);
      delete global.NX_GRAPH_CREATION;
      expect(deprecationWarnings()).toHaveLength(0);

      await createFreshConfig(options);
      await createFreshConfig(options);
      expect(deprecationWarnings()).toEqual([
        [
          'WARNING: Serving SSR from a separate server on PORT is deprecated and will be removed in Nx 25. Set "ssr.serveFromDevServer: true" in the createConfig options to serve SSR from the dev server.',
        ],
      ]);
    } finally {
      delete global.NX_GRAPH_CREATION;
      vi.unstubAllEnvs();
      warnSpy.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  }, 20000);

  it.each([
    ['prerender', { prerender: { discoverRoutes: true } }],
    ['appShell', { appShell: true }],
  ])(
    'should prerender with %s only outside the dev server',
    async (_option, prerenderOptions) => {
      const root = await createSsrProjectRoot();
      const hasPrerenderPlugin = (config: Configuration) =>
        config.plugins?.some(
          (plugin) => plugin?.constructor.name === 'PrerenderPlugin'
        );
      const options: AngularRspackPluginOptions = {
        ...configBase,
        root,
        server: './src/main.server.ts',
        ssr: { entry: './src/server.ts' },
        ...prerenderOptions,
      };
      try {
        const [, buildServerConfig] = await _createConfig(options);
        expect(hasPrerenderPlugin(buildServerConfig)).toBe(true);

        vi.stubEnv('WEBPACK_SERVE', 'true');
        const [, serveServerConfig] = await _createConfig(options);
        expect(hasPrerenderPlugin(serveServerConfig)).toBe(false);
      } finally {
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
      }
    },
    10000
  );

  it('should leave documents to the SSR middleware only with ssr.serveFromDevServer while serving', async () => {
    const root = await createSsrProjectRoot();
    vi.stubEnv('WEBPACK_SERVE', 'true');
    try {
      const ssrOptions: AngularRspackPluginOptions = {
        ...configBase,
        root,
        server: './src/main.server.ts',
      };
      const [devServerSsrConfig] = await _createConfig({
        ...ssrOptions,
        ssr: { entry: './src/server.ts', serveFromDevServer: true },
      });
      expect(devServerSsrConfig.devServer).toMatchObject({
        historyApiFallback: false,
        devMiddleware: { index: false },
      });

      const [forkedSsrConfig] = await _createConfig({
        ...ssrOptions,
        ssr: { entry: './src/server.ts' },
      });
      const [browserOnlyConfig] = await _createConfig({ ...configBase, root });
      for (const config of [forkedSsrConfig, browserOnlyConfig]) {
        expect(config.devServer).toMatchObject({
          historyApiFallback: expect.objectContaining({
            index: '/index.html',
          }),
        });
        expect((config.devServer || {}).devMiddleware).not.toHaveProperty(
          'index'
        );
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);

  it('should allow the dev-server hosts in the engine manifest while serving', async () => {
    const root = await createSsrProjectRoot();
    vi.stubEnv('WEBPACK_SERVE', 'true');
    try {
      const configs = await _createConfig({
        ...configBase,
        root,
        server: './src/main.server.ts',
        ssr: { entry: './src/server.ts' },
        devServer: { allowedHosts: ['.example.com', 'foo.dev'] },
        security: { allowedHosts: ['prod.example.com'] },
      });

      const serverExportsRule = findServerExportsRule(configs[1]);
      expect(serverExportsRule?.options.engineWiring).toMatchObject({
        allowedHosts: [
          'example.com',
          '*.example.com',
          'foo.dev',
          'localhost',
          '*.localhost',
          '127.0.0.1',
          '[::1]',
        ],
      });
      expect(
        (serverExportsRule?.options.engineWiring as Record<string, unknown>)
          .disableHostCheck
      ).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);

  it('should keep the dev-server hosts in the engine manifest when the host check is disabled', async () => {
    const root = await createSsrProjectRoot();
    vi.stubEnv('WEBPACK_SERVE', 'true');
    try {
      const configs = await _createConfig({
        ...configBase,
        root,
        server: './src/main.server.ts',
        ssr: { entry: './src/server.ts' },
        devServer: {
          disableHostCheck: true,
          allowedHosts: ['.example.com', 'foo.dev'],
        },
      });

      const serverExportsRule = findServerExportsRule(configs[1]);
      expect(serverExportsRule?.options.engineWiring).toMatchObject({
        allowedHosts: [
          'example.com',
          '*.example.com',
          'foo.dev',
          'localhost',
          '*.localhost',
          '127.0.0.1',
          '[::1]',
        ],
        disableHostCheck: true,
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);

  it('should disable the engine host check when every dev-server host is allowed', async () => {
    const root = await createSsrProjectRoot();
    vi.stubEnv('WEBPACK_SERVE', 'true');
    try {
      const configs = await _createConfig({
        ...configBase,
        root,
        server: './src/main.server.ts',
        ssr: { entry: './src/server.ts' },
        devServer: { allowedHosts: true },
      });

      const serverExportsRule = findServerExportsRule(configs[1]);
      expect(serverExportsRule?.options.engineWiring).toMatchObject({
        allowedHosts: ['localhost', '*.localhost', '127.0.0.1', '[::1]'],
        disableHostCheck: true,
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);

  it.each([
    ['0.0.0.0', ['0.0.0.0']],
    ['::', ['[::]']],
    ['[::]', ['[::]']],
    ['fe80::1', ['[fe80::1]']],
    ['host.docker.internal', ['host.docker.internal']],
    ['192.168.1.10', ['192.168.1.10']],
  ] as [string, string[]][])(
    'should seed the engine allowlist with the dev-server host "%s"',
    async (host, expected) => {
      const root = await createSsrProjectRoot();
      vi.stubEnv('WEBPACK_SERVE', 'true');
      try {
        const configs = await _createConfig({
          ...configBase,
          root,
          server: './src/main.server.ts',
          ssr: { entry: './src/server.ts' },
          devServer: { host },
        });

        const serverExportsRule = findServerExportsRule(configs[1]);
        expect(serverExportsRule?.options.engineWiring).toMatchObject({
          allowedHosts: [
            'localhost',
            '*.localhost',
            '127.0.0.1',
            '[::1]',
            ...expected,
          ],
        });
      } finally {
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
      }
    },
    10000
  );

  it.each(['20.3.17', '20.3.24', '21.1.5', '21.2.0'])(
    'should warn when @angular/ssr %s cannot disable the engine host check',
    async (ssrVersion) => {
      const root = await createSsrProjectRoot(ssrVersion);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.stubEnv('WEBPACK_SERVE', 'true');
      try {
        await _createConfig({
          ...configBase,
          root,
          server: './src/main.server.ts',
          ssr: { entry: './src/server.ts' },
          devServer: { disableHostCheck: true },
        });

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            'cannot disable the application engine host validation'
          )
        );
      } finally {
        vi.unstubAllEnvs();
        warnSpy.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
    10000
  );

  it.each(['20.3.25', '21.2.1', '22.0.0'])(
    'should not warn about the engine host check when @angular/ssr %s can disable it',
    async (ssrVersion) => {
      const root = await createSsrProjectRoot(ssrVersion);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.stubEnv('WEBPACK_SERVE', 'true');
      try {
        await _createConfig({
          ...configBase,
          root,
          server: './src/main.server.ts',
          ssr: { entry: './src/server.ts' },
          devServer: { disableHostCheck: true },
        });

        expect(warnSpy).not.toHaveBeenCalledWith(
          expect.stringContaining(
            'cannot disable the application engine host validation'
          )
        );
      } finally {
        vi.unstubAllEnvs();
        warnSpy.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
    10000
  );

  it('should not wire the engine when locale inlining is enabled', async () => {
    const root = await createSsrProjectRoot();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const configs = await _createConfig({
        ...configBase,
        root,
        server: './src/main.server.ts',
        ssr: { entry: './src/server.ts' },
        localize: ['fr'],
        i18nMetadata: {
          sourceLocale: 'en-US',
          locales: { fr: { translation: [] } },
        },
      });

      const serverExportsRule = findServerExportsRule(configs[1]);
      expect(serverExportsRule).toBeDefined();
      expect(serverExportsRule?.options.engineWiring).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Locale inlining ("localize") disables the "@angular/ssr" application engine wiring'
        )
      );
    } finally {
      warnSpy.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);

  describe('option checks', () => {
    let root: string;
    let ssrOptions: AngularRspackPluginOptions;
    let warnSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(async () => {
      // No @angular/ssr package, so an output mode fails its install check.
      root = await mkdtemp(join(tmpdir(), 'create-config-checks-'));
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'src', 'main.server.ts'), '');
      await writeFile(join(root, 'src', 'server.ts'), '');
      ssrOptions = {
        ...configBase,
        root,
        server: './src/main.server.ts',
        ssr: { entry: './src/server.ts' },
      };
      warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(async () => {
      delete global.NX_GRAPH_CREATION;
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    });

    it.each<[string, Partial<AngularRspackPluginOptions>, string, string[]]>([
      [
        '"ssr" set to true',
        { ssr: true },
        'The "ssr" option should be an object or false.',
        ['browser'],
      ],
      [
        'the "static" output mode',
        { outputMode: 'static' },
        'The "static" value for the "outputMode" option is not supported.',
        ['browser', 'server'],
      ],
      [
        'an output mode with a missing server file',
        { outputMode: 'server', server: './src/missing.server.ts' },
        'The "outputMode" option is set to "server", but "./src/missing.server.ts" does not exist.',
        ['browser', 'server'],
      ],
      [
        'an output mode without @angular/ssr installed',
        { outputMode: 'server' },
        'The "outputMode" option requires the "@angular/ssr" package to be installed.',
        ['browser', 'server'],
      ],
      [
        'a missing proxy configuration file',
        { devServer: { proxyConfig: './proxy.conf.json' } },
        'proxy.conf.json does not exist.',
        ['browser', 'server'],
      ],
      [
        '"security.autoCsp"',
        { security: { autoCsp: true } },
        'The "security.autoCsp" option is not supported by @nx/angular-rspack yet.',
        ['browser', 'server'],
      ],
    ])(
      'should reject %s when a task loads the config, but not when the project graph does',
      async (_, options, error, outputDirs) => {
        await expect(
          _createConfig({ ...ssrOptions, ...options })
        ).rejects.toThrow(error);
        warnSpy.mockClear();

        global.NX_GRAPH_CREATION = true;
        const configs = await _createConfig({ ...ssrOptions, ...options });

        expect(configs.map((config) => config.output?.path)).toEqual(
          outputDirs.map((dir) => join(root, 'dist', dir))
        );
        expect(
          configs[0].plugins?.some(
            (plugin) =>
              !!plugin &&
              READY_SIGNAL_PLUGIN in plugin &&
              !!plugin[READY_SIGNAL_PLUGIN]
          )
        ).toBe(true);
        expect(warnSpy).not.toHaveBeenCalled();
      },
      10000
    );

    it('should check the options on every load when a failed project graph build leaves its flag set', async () => {
      vi.spyOn(devkit, 'readCachedProjectGraph').mockImplementation(() => {
        throw new Error('No cached ProjectGraph is available.');
      });
      vi.spyOn(devkit, 'createProjectGraphAsync').mockImplementation(
        async () => {
          global.NX_GRAPH_CREATION = true;
          throw new Error('Failed to load 1 Nx plugin(s)');
        }
      );
      const options = {
        ...ssrOptions,
        devServer: { proxyConfig: './proxy.conf.json' },
      };

      await expect(_createConfig(options)).rejects.toThrow(
        'proxy.conf.json does not exist.'
      );
      await expect(_createConfig(options)).rejects.toThrow(
        'proxy.conf.json does not exist.'
      );
      expect(global.NX_GRAPH_CREATION).toBeUndefined();
    }, 10000);
  });

  it('should reject locale inlining when an output mode is set', async () => {
    const root = await mkdtemp(join(tmpdir(), 'create-config-ssr-'));
    try {
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'src', 'main.server.ts'), '');
      await writeFile(join(root, 'src', 'server.ts'), '');

      await expect(
        _createConfig({
          ...configBase,
          root,
          server: './src/main.server.ts',
          ssr: { entry: './src/server.ts' },
          outputMode: 'server',
          localize: ['fr'],
          i18nMetadata: {
            sourceLocale: 'en-US',
            locales: { fr: { translation: [] } },
          },
        })
      ).rejects.toThrow(
        'Locale inlining ("localize") is not supported when "outputMode" is set. Please build each locale separately.'
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);

  it('should define a runtime import.meta.url for the server bundle', async () => {
    const root = await mkdtemp(join(tmpdir(), 'create-config-ssr-'));
    try {
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'src', 'main.server.ts'), '');
      await writeFile(join(root, 'src', 'server.ts'), '');

      const configs = await _createConfig({
        ...configBase,
        root,
        server: './src/main.server.ts',
        ssr: { entry: './src/server.ts' },
      });

      const findImportMetaUrlDefine = (config: (typeof configs)[0]) =>
        config.plugins?.find(
          (plugin) =>
            plugin?.constructor.name === 'DefinePlugin' &&
            'import.meta.url' in
              ((plugin as unknown as { _args: Record<string, string>[] })
                ._args[0] ?? {})
        );
      expect(findImportMetaUrlDefine(configs[1])).toBeDefined();
      expect(findImportMetaUrlDefine(configs[0])).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);

  it('should not create a shared Angular compilation for a browser-only build', async () => {
    const configs = await _createConfig(configBase);

    expect(configs).toHaveLength(1);
    expect(
      findNgRspackPlugin(configs[0])['sharedAngularPlugin']
    ).toBeUndefined();
  }, 10000);

  it('should turn lazy compilation off on rspack 2 unless overridden, keep overrides off the server, and leave it unset on rspack 1', async () => {
    const [browserConfig] = await _createConfig(configBase);
    expect(browserConfig.lazyCompilation).toBe(false);

    const root = await mkdtemp(join(tmpdir(), 'create-config-lazy-'));
    try {
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'src', 'main.server.ts'), '');
      await writeFile(join(root, 'src', 'server.ts'), '');

      const [overriddenBrowserConfig, overriddenServerConfig] =
        await _createConfig(
          {
            ...configBase,
            root,
            server: './src/main.server.ts',
            ssr: { entry: './src/server.ts' },
          },
          {
            lazyCompilation: true,
            // rspack 1.x shape, absent from the rspack 2 types
            experiments: {
              lazyCompilation: true,
            } as Configuration['experiments'],
          }
        );
      expect(overriddenBrowserConfig.lazyCompilation).toBe(true);
      expect(overriddenServerConfig).not.toHaveProperty('lazyCompilation');
      expect(overriddenServerConfig.experiments).not.toHaveProperty(
        'lazyCompilation'
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }

    vi.mocked(isRspackV2).mockReturnValue(false);
    try {
      const [rspackV1Config] = await _createConfig(configBase);
      expect(rspackV1Config).not.toHaveProperty('lazyCompilation');
    } finally {
      vi.mocked(isRspackV2).mockReset();
    }
  }, 10000);

  describe('createConfig', () => {
    const runCreateConfig = () => {
      return createConfig(
        { options: configBase },
        {
          development: {
            options: {
              browser: './src/dev.main.ts',
              skipTypeChecking: true,
            },
          },
          production: {
            options: {
              browser: './src/prod.main.ts',
              skipTypeChecking: false,
            },
          },
        }
      );
    };

    it('should create config from options', async () => {
      const { scripts, styles, ...rest } = configBase;

      await expect(
        createConfig({ options: configBase })
      ).resolves.toMatchObject([
        expect.objectContaining({
          mode: 'production',
          devServer: expect.objectContaining({
            port: 4200,
          }),
          plugins: expect.arrayContaining([
            {
              i18n: expect.objectContaining({}),
              isPlatformServer: false,
              pluginOptions: expect.objectContaining({
                ...rest,
                outputPath: {
                  base: join(process.cwd(), 'dist'),
                  browser: join(process.cwd(), 'dist', 'browser'),
                  server: join(process.cwd(), 'dist', 'server'),
                  media: join(process.cwd(), 'dist', 'browser', 'media'),
                },
                index: expect.objectContaining({
                  input: join(process.cwd(), 'src/index.html'),
                  output: 'index.html',
                }),
                tsConfig: join(process.cwd(), 'tsconfig.base.json'),
                sourceMap: {
                  scripts: false,
                  styles: false,
                  hidden: false,
                  vendor: false,
                },
                optimization: {
                  fonts: {
                    inline: true,
                  },
                  styles: {
                    minify: true,
                    inlineCritical: true,
                  },
                  scripts: true,
                },
                advancedOptimizations: true,
                useTsProjectReferences: false,
                polyfills: [],
                globalScripts: scripts,
                globalStyles: styles,
                devServer: expect.objectContaining({
                  host: 'localhost',
                  port: 4200,
                }),
              }),
            },
          ]),
        }),
      ]);
    });

    it('should create i18n options correctly', async () => {
      await expect(
        createConfig({
          options: {
            ...configBase,
            i18nMetadata: {
              locales: {
                fr: {
                  translation: 'src/locale/messages.fr.xlf',
                },
              },
              sourceLocale: 'en-GB',
            },
          },
        })
      ).resolves.toStrictEqual([
        expect.objectContaining({
          mode: 'production',
          devServer: expect.objectContaining({
            port: 4200,
          }),
          plugins: expect.arrayContaining([
            expect.objectContaining({
              i18n: expect.objectContaining({
                hasDefinedSourceLocale: true,
                locales: {
                  'en-GB': expect.objectContaining({
                    subPath: 'en-GB',
                    dataPath: expect.stringContaining(
                      '@angular/common/locales/global/en-GB.js'
                    ),
                  }),
                  fr: expect.objectContaining({
                    subPath: 'fr',
                    files: [
                      expect.objectContaining({
                        path: 'src/locale/messages.fr.xlf',
                      }),
                    ],
                  }),
                },
              }),
              pluginOptions: expect.objectContaining({}),
            }),
          ]),
        }),
      ]);
    });

    it('should create config from options with a custom root', async () => {
      const customRoot = join(process.cwd(), 'custom-root');
      vi.spyOn(
        postcssConfiguration,
        'generateSearchDirectories'
      ).mockResolvedValue([]);

      await expect(
        createConfig({
          options: { ...configBase, root: customRoot },
        })
      ).resolves.toMatchObject([
        expect.objectContaining({
          mode: 'production',
          devServer: expect.objectContaining({
            port: 4200,
          }),
          plugins: expect.arrayContaining([
            {
              i18n: expect.objectContaining({}),
              isPlatformServer: false,
              pluginOptions: expect.objectContaining({
                outputPath: {
                  base: join(customRoot, 'dist'),
                  browser: join(customRoot, 'dist', 'browser'),
                  server: join(customRoot, 'dist', 'server'),
                  media: join(customRoot, 'dist', 'browser', 'media'),
                },
                index: expect.objectContaining({
                  input: join(customRoot, 'src/index.html'),
                  output: 'index.html',
                }),
                tsConfig: join(customRoot, 'tsconfig.base.json'),
              }),
            },
          ]),
        }),
      ]);
    });

    it('should allow turning off optimizations', async () => {
      const { scripts, styles, ...rest } = configBase;
      await expect(
        createConfig({ options: { ...configBase, optimization: false } })
      ).resolves.toMatchObject([
        expect.objectContaining({
          mode: 'development',
          devServer: expect.objectContaining({
            port: 4200,
          }),
          plugins: expect.arrayContaining([
            {
              i18n: expect.objectContaining({}),
              isPlatformServer: false,
              pluginOptions: expect.objectContaining({
                ...rest,
                outputPath: {
                  base: join(process.cwd(), 'dist'),
                  browser: join(process.cwd(), 'dist', 'browser'),
                  server: join(process.cwd(), 'dist', 'server'),
                  media: join(process.cwd(), 'dist', 'browser', 'media'),
                },
                index: expect.objectContaining({
                  input: join(process.cwd(), 'src/index.html'),
                  output: 'index.html',
                }),
                tsConfig: join(process.cwd(), 'tsconfig.base.json'),
                sourceMap: {
                  scripts: false,
                  styles: false,
                  hidden: false,
                  vendor: false,
                },
                polyfills: [],
                optimization: {
                  fonts: {
                    inline: false,
                  },
                  styles: {
                    minify: false,
                    inlineCritical: false,
                  },
                  scripts: false,
                },
                advancedOptimizations: false,
              }),
            },
          ]),
        }),
      ]);
    });

    it('should allow changing the devServer port', async () => {
      await expect(
        createConfig({
          options: {
            ...configBase,
            devServer: { port: 8080 },
          },
        })
      ).resolves.toStrictEqual([
        expect.objectContaining({
          devServer: expect.objectContaining({
            port: 8080,
          }),
        }),
      ]);
    });

    it('should allow changing the devServer host', async () => {
      await expect(
        createConfig({
          options: {
            ...configBase,
            devServer: { host: '0.0.0.0' },
          },
        })
      ).resolves.toStrictEqual([
        expect.objectContaining({
          devServer: expect.objectContaining({
            host: '0.0.0.0',
            client: expect.objectContaining({
              webSocketURL: 'auto://0.0.0.0:0/ng-cli-ws',
            }),
          }),
        }),
      ]);
    });

    it('should set default watchOptions with aggregateTimeout of 50ms', async () => {
      await expect(
        createConfig({ options: configBase })
      ).resolves.toStrictEqual([
        expect.objectContaining({
          watchOptions: expect.objectContaining({
            aggregateTimeout: 50,
          }),
        }),
      ]);
    });

    it('should allow overriding watchOptions.aggregateTimeout', async () => {
      await expect(
        createConfig({
          options: {
            ...configBase,
            watchOptions: { aggregateTimeout: 200 },
          },
        })
      ).resolves.toStrictEqual([
        expect.objectContaining({
          watchOptions: expect.objectContaining({
            aggregateTimeout: 200,
          }),
        }),
      ]);
    });

    it('should merge watchOptions with poll option', async () => {
      await expect(
        createConfig({
          options: {
            ...configBase,
            poll: 1000,
            watchOptions: { aggregateTimeout: 100 },
          },
        })
      ).resolves.toStrictEqual([
        expect.objectContaining({
          watchOptions: expect.objectContaining({
            aggregateTimeout: 100,
            poll: 1000,
            ignored: '**/node_modules/**',
          }),
        }),
      ]);
    });

    it.each([
      ['development', 'dev', true],
      ['production', 'prod', false],
    ])(
      'should create config for mode "development" if env variable NGRS_CONFIG is "%s"',
      async (configuration, fileNameSegment, skipTypeChecking) => {
        vi.stubEnv('NGRS_CONFIG', configuration);

        const config = await runCreateConfig();

        const plugins = config[0].plugins;
        const NgRspackPlugin = plugins?.find(
          (plugin): plugin is NgRspackPlugin =>
            plugin?.constructor.name === 'NgRspackPlugin'
        );
        expect(NgRspackPlugin).toBeDefined();
        expect(NgRspackPlugin?.pluginOptions).toEqual(
          expect.objectContaining({
            browser: `./src/${fileNameSegment}.main.ts`,
            skipTypeChecking,
          })
        );
      }
    );

    it('should merge user stats options via rspackConfigOverrides', async () => {
      const config = await createConfig({
        options: configBase,
        rspackConfigOverrides: {
          stats: { all: false, chunks: false },
        },
      });

      expect(config[0].stats).toEqual(
        expect.objectContaining({ all: false, chunks: false })
      );
    });

    it('should allow user to fully override stats options', async () => {
      const customStats = {
        all: false,
        assets: true,
        errors: true,
        warnings: true,
      };

      const config = await createConfig({
        options: configBase,
        rspackConfigOverrides: {
          stats: customStats,
        },
      });

      expect(config[0].stats).toEqual(expect.objectContaining(customStats));
    });

    it('should successfully merge multiple configurations', () => {
      const config = handleConfigurations(
        {
          options: {
            ...configBase,
            i18nMetadata: {
              locales: {
                fr: {
                  translation: 'src/locale/messages.fr.xlf',
                },
                de: {
                  translation: 'src/locale/messages.de.xlf',
                },
              },
              sourceLocale: 'en-GB',
            },
          },
        },
        {
          fr: {
            options: {
              localize: ['fr'],
            },
          },
          de: {
            options: {
              localize: ['de'],
            },
          },
        },
        ['fr', 'de']
      );
      expect(config).toStrictEqual(
        expect.objectContaining({
          mergedConfigurationBuildOptions: expect.objectContaining({
            localize: ['fr', 'de'],
          }),
        })
      );
    });
  });
});
