import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedAngularRspackPluginOptions } from '../models';
import { NG_RSPACK_SYMBOL_NAME, type NgRspackCompilation } from '../models';
import { AngularRspackPlugin } from './angular-rspack-plugin';

const {
  buildAndAnalyzeMock,
  setupCompilationMock,
  disposeComponentStylesheetBundlerMock,
  transformerCtorMock,
  transformerCloseMock,
  createJavascriptTransformerCacheMock,
  sourceFileCacheCtorMock,
  sourceFileCacheInstances,
  workspaceRootRef,
} = vi.hoisted(() => ({
  buildAndAnalyzeMock: vi.fn(),
  setupCompilationMock: vi.fn(),
  disposeComponentStylesheetBundlerMock: vi.fn(),
  transformerCtorMock: vi.fn(),
  transformerCloseMock: vi.fn(),
  createJavascriptTransformerCacheMock: vi.fn(),
  sourceFileCacheCtorMock: vi.fn(),
  sourceFileCacheInstances: [] as Array<{
    invalidate: ReturnType<typeof vi.fn>;
    prune: ReturnType<typeof vi.fn>;
  }>,
  workspaceRootRef: { current: '', original: '' },
}));

vi.mock('@nx/devkit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@nx/devkit')>();
  workspaceRootRef.original = actual.workspaceRoot;
  workspaceRootRef.current = actual.workspaceRoot;
  return {
    ...actual,
    get workspaceRoot() {
      return workspaceRootRef.current;
    },
  };
});

vi.mock('@nx/angular-rspack-compiler', () => ({
  buildAndAnalyze: buildAndAnalyzeMock,
  createJavaScriptTransformer: (...args: unknown[]) => {
    transformerCtorMock(...args);
    return { close: transformerCloseMock };
  },
  createJavascriptTransformerCache: createJavascriptTransformerCacheMock,
  DiagnosticModes: { All: 7, Semantic: 4 },
  disposeComponentStylesheetBundler: disposeComponentStylesheetBundlerMock,
  SourceFileCache: class {
    typeScriptFileCache = new Map<string, unknown>();
    babelFileCache = new Map<string, string>();
    referencedFiles: string[] = [];
    invalidate = vi.fn();
    prune = vi.fn();
    constructor(persistentCachePath?: string) {
      sourceFileCacheCtorMock(persistentCachePath);
      sourceFileCacheInstances.push(this);
    }
  },
  maxWorkers: () => 1,
  setupCompilationWithAngularCompilation: setupCompilationMock,
  AngularCompilation: class {},
}));

type Tap = { name: string; fn: (...args: unknown[]) => unknown };
function createHook() {
  const taps: Tap[] = [];
  return {
    taps,
    tap: (name: string, fn: Tap['fn']) => taps.push({ name, fn }),
    tapAsync: (name: string, fn: Tap['fn']) => taps.push({ name, fn }),
  };
}

class FakeWebpackError extends Error {}

function createFakeCompiler() {
  const compiler = {
    hooks: {
      beforeRun: createHook(),
      watchRun: createHook(),
      beforeCompile: createHook(),
      compilation: createHook(),
      thisCompilation: createHook(),
      emit: createHook(),
      afterEmit: createHook(),
      done: createHook(),
      afterDone: createHook(),
      shutdown: createHook(),
      normalModuleFactory: createHook(),
    },
    options: {
      resolve: { tsConfig: '/root/tsconfig.json' },
      stats: undefined,
      target: 'web',
    },
    rspack: {
      Compilation: { PROCESS_ASSETS_STAGE_ADDITIONS: 100 },
      WebpackError: FakeWebpackError,
      sources: {},
    },
    watching: undefined,
  };
  return compiler;
}

function createFakeCompilation(
  compiler: ReturnType<typeof createFakeCompiler>
) {
  return {
    errors: [] as Error[],
    warnings: [] as Error[],
    hooks: { afterSeal: createHook(), processAssets: createHook() },
    fileDependencies: { add: vi.fn() },
    compiler,
  };
}

async function fireAsyncTaps(
  hook: ReturnType<typeof createHook>,
  ...args: unknown[]
) {
  for (const tap of [...hook.taps]) {
    await new Promise<void>((resolve, reject) => {
      try {
        const result = tap.fn(...args, resolve);
        // rspack ignores promises returned from tapAsync functions, so a
        // rejection means the tap leaked an error instead of handling it -
        // fail the test in that case.
        if (result instanceof Promise) {
          result.catch(reject);
        }
      } catch (e) {
        reject(e);
      }
    });
  }
}

function fireSyncTaps(hook: ReturnType<typeof createHook>, ...args: unknown[]) {
  for (const tap of [...hook.taps]) {
    tap.fn(...args);
  }
}

describe('AngularRspackPlugin', () => {
  const options = {
    root: '/root',
    aot: true,
    tsConfig: '/root/tsconfig.json',
    inlineStyleLanguage: 'css',
    fileReplacements: [],
    hasServer: false,
    skipTypeChecking: false,
    sourceMap: { scripts: true, styles: true, hidden: false, vendor: false },
    advancedOptimizations: false,
    optimization: {
      fonts: { inline: false },
      scripts: true,
      styles: { minify: true, inlineCritical: false },
    },
    budgets: [],
    verbose: false,
    outputPath: { browser: '/root/dist/browser' },
  } as unknown as NormalizedAngularRspackPluginOptions;

  beforeEach(() => {
    vi.clearAllMocks();
    // The persistent cache is disabled when a CI environment is detected;
    // clear the variable so tests behave the same locally and in CI.
    vi.stubEnv('CI', '');
    transformerCloseMock.mockResolvedValue(undefined);
    disposeComponentStylesheetBundlerMock.mockResolvedValue(undefined);
    buildAndAnalyzeMock.mockResolvedValue(undefined);
    setupCompilationMock.mockResolvedValue({
      angularCompilation: { diagnoseFiles: vi.fn().mockResolvedValue({}) },
      collectedStylesheetAssets: [],
      collectedStylesheetMetafileInputs: [],
      useTypeScriptTranspilation: true,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function applyPlugin() {
    const compiler = createFakeCompiler();
    const plugin = new AngularRspackPlugin(options);
    plugin.apply(compiler as never);
    return compiler;
  }

  it.each([true, false])(
    'passes component style minification to the compiler (%s)',
    async (minify) => {
      const compiler = createFakeCompiler();
      const plugin = new AngularRspackPlugin({
        ...options,
        optimization: {
          ...options.optimization,
          styles: { ...options.optimization.styles, minify },
        },
      });
      plugin.apply(compiler as never);

      await fireAsyncTaps(compiler.hooks.beforeRun, compiler);
      await fireAsyncTaps(compiler.hooks.beforeCompile, {});

      expect(setupCompilationMock.mock.calls[0][1]).toEqual(
        expect.objectContaining({ minifyStyles: minify })
      );
    }
  );

  async function runBuildStart(
    compiler: ReturnType<typeof createFakeCompiler>
  ) {
    // beforeRun registers the beforeCompile tap that runs build and analyze
    await fireAsyncTaps(compiler.hooks.beforeRun, compiler);
    await fireAsyncTaps(compiler.hooks.beforeCompile, {});
  }

  it('should report an initialization failure as a compilation error and skip further compilation steps', async () => {
    setupCompilationMock.mockRejectedValue(new Error('NgtscProgram failed'));
    const compiler = applyPlugin();

    await runBuildStart(compiler);

    expect(buildAndAnalyzeMock).not.toHaveBeenCalled();

    const compilation = createFakeCompilation(compiler);
    fireSyncTaps(compiler.hooks.thisCompilation, compilation);
    expect(compilation.errors).toHaveLength(1);
    expect(compilation.errors[0].message).toContain(
      'Angular compilation initialization failed.'
    );
    expect(compilation.errors[0].message).toContain('NgtscProgram failed');

    // the loaders are signaled to short-circuit
    fireSyncTaps(compiler.hooks.compilation, compilation);
    const state = (compilation as unknown as NgRspackCompilation)[
      NG_RSPACK_SYMBOL_NAME
    ]();
    expect(state.angularCompilationFailed).toBe(true);

    // emit skips diagnostics (no angular compilation to diagnose) and does not throw
    await fireAsyncTaps(compiler.hooks.emit, compilation);
    expect(compilation.errors).toHaveLength(1);
  });

  it('should report an emit failure as a compilation error and still run diagnostics', async () => {
    const diagnoseFiles = vi.fn().mockResolvedValue({});
    setupCompilationMock.mockResolvedValue({
      angularCompilation: { diagnoseFiles },
      collectedStylesheetAssets: [],
    });
    buildAndAnalyzeMock.mockRejectedValue(new Error('worker crashed'));
    const compiler = applyPlugin();

    await runBuildStart(compiler);

    const compilation = createFakeCompilation(compiler);
    fireSyncTaps(compiler.hooks.thisCompilation, compilation);
    expect(compilation.errors).toHaveLength(1);
    expect(compilation.errors[0].message).toContain(
      'Angular compilation emit failed.'
    );
    expect(compilation.errors[0].message).toContain('worker crashed');

    // the loaders are signaled to short-circuit
    fireSyncTaps(compiler.hooks.compilation, compilation);
    const state = (compilation as unknown as NgRspackCompilation)[
      NG_RSPACK_SYMBOL_NAME
    ]();
    expect(state.angularCompilationFailed).toBe(true);

    // unlike an initialization failure, diagnostics still run - they
    // usually carry the root cause of the emit failure
    await fireAsyncTaps(compiler.hooks.emit, compilation);
    expect(diagnoseFiles).toHaveBeenCalled();
  });

  it('should surface a diagnostics failure as a build error instead of hanging the build', async () => {
    const diagnoseFiles = vi
      .fn()
      .mockRejectedValue(new Error('diagnostics crashed'));
    setupCompilationMock.mockResolvedValue({
      angularCompilation: { diagnoseFiles },
      collectedStylesheetAssets: [],
    });
    const compiler = applyPlugin();

    await runBuildStart(compiler);

    const compilation = createFakeCompilation(compiler);
    // emit must resolve (the callback fires) rather than leak the rejection
    await fireAsyncTaps(compiler.hooks.emit, compilation);

    expect(
      compilation.errors.some((error) =>
        error.message.includes('Angular diagnostics failed.')
      )
    ).toBe(true);
  });

  it('should not close the JS transformer worker pool on emit', async () => {
    const compiler = applyPlugin();

    await runBuildStart(compiler);

    const compilation = createFakeCompilation(compiler);
    await fireAsyncTaps(compiler.hooks.emit, compilation);

    expect(transformerCloseMock).not.toHaveBeenCalled();
  });

  it('should clear the error and recover on a rebuild that initializes successfully', async () => {
    setupCompilationMock.mockRejectedValueOnce(new Error('transient failure'));
    const compiler = applyPlugin();

    // first watch build fails to initialize
    await fireAsyncTaps(compiler.hooks.watchRun, compiler);
    await fireAsyncTaps(compiler.hooks.beforeCompile, {});
    const failedCompilation = createFakeCompilation(compiler);
    fireSyncTaps(compiler.hooks.thisCompilation, failedCompilation);
    expect(failedCompilation.errors).toHaveLength(1);
    expect(buildAndAnalyzeMock).not.toHaveBeenCalled();

    // next rebuild initializes successfully and recovers
    await fireAsyncTaps(compiler.hooks.watchRun, compiler);
    await fireAsyncTaps(compiler.hooks.beforeCompile, {});
    const compilation = createFakeCompilation(compiler);
    fireSyncTaps(compiler.hooks.thisCompilation, compilation);
    expect(compilation.errors).toHaveLength(0);
    expect(buildAndAnalyzeMock).toHaveBeenCalledTimes(1);

    fireSyncTaps(compiler.hooks.compilation, compilation);
    const state = (compilation as unknown as NgRspackCompilation)[
      NG_RSPACK_SYMBOL_NAME
    ]();
    expect(state.angularCompilationFailed).toBe(false);
  });

  it('should keep reporting setup warnings while initialization fails and clear them after success', async () => {
    const setupError = Object.assign(new Error('transient failure'), {
      setupWarnings: ['target raised'],
    });
    setupCompilationMock.mockResolvedValue({
      angularCompilation: { diagnoseFiles: vi.fn().mockResolvedValue({}) },
      collectedStylesheetAssets: [],
      collectedStylesheetMetafileInputs: [],
      useTypeScriptTranspilation: true,
      setupWarnings: ['target raised'],
    });
    setupCompilationMock.mockRejectedValueOnce(setupError);
    const compiler = applyPlugin();

    // initial build fails to initialize; the setup warnings ride along on
    // the failure and land on this build alongside the error
    await runBuildStart(compiler);
    const failedCompilation = createFakeCompilation(compiler);
    fireSyncTaps(compiler.hooks.thisCompilation, failedCompilation);
    expect(failedCompilation.warnings).toHaveLength(1);
    expect(failedCompilation.warnings[0].message).toContain('target raised');

    // the successful rebuild reports the warnings again (isInitialSetup is
    // still true since no compilation was ever assigned)
    await fireAsyncTaps(compiler.hooks.watchRun, compiler);
    await fireAsyncTaps(compiler.hooks.beforeCompile, {});
    const recoveredCompilation = createFakeCompilation(compiler);
    fireSyncTaps(compiler.hooks.thisCompilation, recoveredCompilation);
    expect(recoveredCompilation.warnings).toHaveLength(1);
    expect(recoveredCompilation.warnings[0].message).toContain('target raised');

    // and clears them so later rebuilds stay quiet
    const laterCompilation = createFakeCompilation(compiler);
    fireSyncTaps(compiler.hooks.thisCompilation, laterCompilation);
    expect(laterCompilation.warnings).toHaveLength(0);
  });

  it('should run only option and syntactic diagnostics when type checking is skipped', async () => {
    const diagnoseFiles = vi.fn().mockResolvedValue({});
    setupCompilationMock.mockResolvedValue({
      angularCompilation: { diagnoseFiles },
      collectedStylesheetAssets: [],
    });
    const compiler = createFakeCompiler();
    const plugin = new AngularRspackPlugin({
      ...options,
      skipTypeChecking: true,
    } as never);
    plugin.apply(compiler as never);

    await runBuildStart(compiler);

    // DiagnosticModes.All & ~DiagnosticModes.Semantic === 7 & ~4 === 3
    expect(diagnoseFiles).toHaveBeenCalledWith(3);

    // the diagnostics result is still consumed on emit without erroring
    const compilation = createFakeCompilation(compiler);
    await fireAsyncTaps(compiler.hooks.emit, compilation);
    expect(compilation.errors).toHaveLength(0);
  });

  it('should also silently run semantic diagnostics when type checking is skipped, to keep the incremental compilation state warm', async () => {
    const diagnoseFiles = vi.fn().mockResolvedValue({});
    setupCompilationMock.mockResolvedValue({
      angularCompilation: { diagnoseFiles },
      collectedStylesheetAssets: [],
    });
    const compiler = createFakeCompiler();
    const plugin = new AngularRspackPlugin({
      ...options,
      skipTypeChecking: true,
    } as never);
    plugin.apply(compiler as never);

    await runBuildStart(compiler);

    // DiagnosticModes.All & ~DiagnosticModes.Semantic === 7 & ~4 === 3
    expect(diagnoseFiles).toHaveBeenCalledWith(3);
    // DiagnosticModes.Semantic === 4
    expect(diagnoseFiles).toHaveBeenCalledWith(4);
    expect(diagnoseFiles).toHaveBeenCalledTimes(2);
  });

  it('should discard errors and warnings from the silent semantic warm-up pass', async () => {
    const diagnoseFiles = vi.fn().mockImplementation((modes: number) =>
      // DiagnosticModes.Semantic === 4
      modes === 4
        ? Promise.resolve({
            errors: [{ text: 'semantic error' }],
            warnings: [{ text: 'semantic warning' }],
          })
        : Promise.resolve({})
    );
    setupCompilationMock.mockResolvedValue({
      angularCompilation: { diagnoseFiles },
      collectedStylesheetAssets: [],
    });
    const compiler = createFakeCompiler();
    const plugin = new AngularRspackPlugin({
      ...options,
      skipTypeChecking: true,
    } as never);
    plugin.apply(compiler as never);

    await runBuildStart(compiler);

    const compilation = createFakeCompilation(compiler);
    await fireAsyncTaps(compiler.hooks.emit, compilation);

    expect(compilation.errors).toHaveLength(0);
    expect(compilation.warnings).toHaveLength(0);
  });

  it('should not fail or hang the build when the silent semantic warm-up pass rejects', async () => {
    const diagnoseFiles = vi.fn().mockImplementation((modes: number) =>
      // DiagnosticModes.Semantic === 4
      modes === 4
        ? Promise.reject(new Error('semantic warm-up crashed'))
        : Promise.resolve({})
    );
    setupCompilationMock.mockResolvedValue({
      angularCompilation: { diagnoseFiles },
      collectedStylesheetAssets: [],
    });
    const compiler = createFakeCompiler();
    const plugin = new AngularRspackPlugin({
      ...options,
      skipTypeChecking: true,
    } as never);
    plugin.apply(compiler as never);

    await runBuildStart(compiler);

    const compilation = createFakeCompilation(compiler);
    // emit must resolve (the callback fires) rather than leak the rejection
    await fireAsyncTaps(compiler.hooks.emit, compilation);

    expect(compilation.errors).toHaveLength(0);
  });

  it('should start the silent semantic warm-up pass without waiting for the surfaced diagnostics to resolve first', async () => {
    let resolveSurfaced: (value: unknown) => void = () => undefined;
    const diagnoseFiles = vi.fn().mockImplementation((modes: number) =>
      // DiagnosticModes.All & ~DiagnosticModes.Semantic === 3
      modes === 3
        ? new Promise((resolve) => {
            resolveSurfaced = resolve;
          })
        : Promise.resolve({})
    );
    setupCompilationMock.mockResolvedValue({
      angularCompilation: { diagnoseFiles },
      collectedStylesheetAssets: [],
    });
    const compiler = createFakeCompiler();
    const plugin = new AngularRspackPlugin({
      ...options,
      skipTypeChecking: true,
    } as never);
    plugin.apply(compiler as never);

    // Keep surfaced diagnostics pending while both build-start hooks settle.
    await fireAsyncTaps(compiler.hooks.beforeRun, compiler);
    await fireAsyncTaps(compiler.hooks.beforeCompile, {});

    // both calls were already started - the semantic warm-up was not
    // gated behind the surfaced diagnostics call resolving first
    expect(diagnoseFiles).toHaveBeenCalledWith(3);
    expect(diagnoseFiles).toHaveBeenCalledWith(4);

    resolveSurfaced({});
  });

  it('should not throw from afterDone when the run failed before producing stats', async () => {
    const compiler = applyPlugin();

    expect(() =>
      fireSyncTaps(compiler.hooks.afterDone, undefined)
    ).not.toThrow();
  });

  it('should release the worker pool and the stylesheet bundler on shutdown', async () => {
    const compiler = applyPlugin();
    await runBuildStart(compiler);

    await fireAsyncTaps(compiler.hooks.shutdown);

    expect(transformerCloseMock).toHaveBeenCalled();
    expect(disposeComponentStylesheetBundlerMock).toHaveBeenCalled();
  });

  it('should not start the JS transformer worker pool before a compilation uses it', async () => {
    const compiler = applyPlugin();

    expect(transformerCtorMock).not.toHaveBeenCalled();
    expect(createJavascriptTransformerCacheMock).not.toHaveBeenCalled();

    await fireAsyncTaps(compiler.hooks.shutdown);

    expect(transformerCloseMock).not.toHaveBeenCalled();
    expect(disposeComponentStylesheetBundlerMock).toHaveBeenCalled();
  });

  it('should close the Angular compilation on shutdown', async () => {
    const close = vi.fn();
    setupCompilationMock.mockResolvedValue({
      angularCompilation: {
        diagnoseFiles: vi.fn().mockResolvedValue({}),
        close,
      },
      collectedStylesheetAssets: [],
    });
    const compiler = applyPlugin();
    await runBuildStart(compiler);

    await fireAsyncTaps(compiler.hooks.shutdown);

    expect(close).toHaveBeenCalled();
  });

  it('should still close the Angular compilation and the stylesheet bundler when an earlier shutdown close fails', async () => {
    transformerCloseMock.mockRejectedValue(
      new Error('worker pool destroy failed')
    );
    const close = vi.fn();
    setupCompilationMock.mockResolvedValue({
      angularCompilation: {
        diagnoseFiles: vi.fn().mockResolvedValue({}),
        close,
      },
      collectedStylesheetAssets: [],
    });
    const compiler = applyPlugin();
    await runBuildStart(compiler);

    await fireAsyncTaps(compiler.hooks.shutdown);

    expect(close).toHaveBeenCalled();
    expect(disposeComponentStylesheetBundlerMock).toHaveBeenCalled();
  });

  it('should start diagnostics with the build and reuse the result, with locations, on emit', async () => {
    const diagnoseFiles = vi.fn().mockResolvedValue({
      errors: [
        {
          text: 'type error',
          location: { file: '/root/src/app.ts', line: 5, column: 8 },
        },
        { text: 'global error' },
        { text: 'file-only error', location: { file: '/root/src/app.html' } },
      ],
      warnings: [
        {
          text: 'type warning',
          location: { file: '/root/src/app.ts', line: 3, column: 2 },
        },
      ],
    });
    setupCompilationMock.mockResolvedValue({
      angularCompilation: { diagnoseFiles },
      collectedStylesheetAssets: [],
    });
    const compiler = applyPlugin();

    await runBuildStart(compiler);
    expect(diagnoseFiles).toHaveBeenCalledTimes(1);

    const compilation = createFakeCompilation(compiler);
    await fireAsyncTaps(compiler.hooks.emit, compilation);

    expect(diagnoseFiles).toHaveBeenCalledTimes(1);
    expect(compilation.errors).toEqual([
      expect.objectContaining({
        message: 'type error',
        file: '/root/src/app.ts',
        loc: { start: { line: 5, column: 9 } },
      }),
      expect.objectContaining({ message: 'global error', file: undefined }),
      expect.objectContaining({
        message: 'file-only error',
        file: '/root/src/app.html',
      }),
    ]);
    expect(compilation.errors[1]).not.toHaveProperty('loc');
    expect(compilation.errors[2]).not.toHaveProperty('loc');
    expect(compilation.warnings).toEqual([
      expect.objectContaining({
        message: 'type warning',
        file: '/root/src/app.ts',
        loc: { start: { line: 3, column: 3 } },
      }),
    ]);
  });

  it('should use a persistent cache path scoped to the project', () => {
    new AngularRspackPlugin({ ...options, projectName: 'app' });

    expect(sourceFileCacheCtorMock).toHaveBeenCalledWith(
      expect.stringContaining(join('.angular', 'cache'))
    );
    expect(sourceFileCacheCtorMock).toHaveBeenCalledWith(
      expect.stringContaining(join('app', 'angular-rspack'))
    );
  });

  it('should scope the persistent cache path by the project root without a project name', () => {
    new AngularRspackPlugin(options);

    expect(sourceFileCacheCtorMock).toHaveBeenCalledWith(
      expect.stringContaining(join('.angular', 'cache'))
    );
    expect(sourceFileCacheCtorMock).toHaveBeenCalledWith(
      expect.stringContaining(join('root', 'angular-rspack'))
    );
  });

  it('should give the transformer a persistent cache when a cache path is available', async () => {
    const cache = { get: vi.fn(), put: vi.fn() };
    const close = vi.fn();
    createJavascriptTransformerCacheMock.mockReturnValueOnce({ cache, close });

    const plugin = new AngularRspackPlugin({ ...options, projectName: 'app' });
    const compiler = createFakeCompiler();
    plugin.apply(compiler as never);
    await runBuildStart(compiler);

    expect(createJavascriptTransformerCacheMock).toHaveBeenCalledWith(
      expect.stringContaining(join('app', 'angular-rspack'))
    );
    expect(transformerCtorMock).toHaveBeenCalledWith(expect.anything(), cache);

    await fireAsyncTaps(compiler.hooks.shutdown);
    expect(close).toHaveBeenCalled();
  });

  it('should not create a transformer cache when the persistent cache is disabled', async () => {
    vi.stubEnv('CI', '1');

    const compiler = applyPlugin();
    await runBuildStart(compiler);

    expect(createJavascriptTransformerCacheMock).not.toHaveBeenCalled();
    expect(transformerCtorMock).toHaveBeenCalledWith(
      expect.anything(),
      undefined
    );
  });

  it.each(['1', 'true', 'TRUE'])(
    'should not use a persistent cache path when CI is "%s"',
    (ci) => {
      vi.stubEnv('CI', ci);

      new AngularRspackPlugin({ ...options, projectName: 'app' });

      expect(sourceFileCacheCtorMock).toHaveBeenCalledWith(undefined);
    }
  );

  it.each(['0', 'false'])(
    'should keep the persistent cache path when CI is "%s"',
    (ci) => {
      vi.stubEnv('CI', ci);

      new AngularRspackPlugin({ ...options, projectName: 'app' });

      expect(sourceFileCacheCtorMock).toHaveBeenCalledWith(
        expect.stringContaining(join('.angular', 'cache'))
      );
    }
  );

  it('should not use a persistent cache path in a web container', () => {
    const versions = process.versions as { webcontainer?: string };
    versions.webcontainer = '1.0.0';
    try {
      new AngularRspackPlugin({ ...options, projectName: 'app' });

      expect(sourceFileCacheCtorMock).toHaveBeenCalledWith(undefined);
    } finally {
      delete versions.webcontainer;
    }
  });

  describe('workspace cli.cache configuration', () => {
    let tempWorkspaceRoot: string;

    beforeEach(() => {
      tempWorkspaceRoot = mkdtempSync(join(tmpdir(), 'angular-rspack-cache-'));
      workspaceRootRef.current = tempWorkspaceRoot;
    });

    afterEach(() => {
      workspaceRootRef.current = workspaceRootRef.original;
      rmSync(tempWorkspaceRoot, { recursive: true, force: true });
    });

    it('should use custom relative cli.cache.path from nx.json', () => {
      writeFileSync(
        join(tempWorkspaceRoot, 'nx.json'),
        JSON.stringify({
          cli: {
            cache: {
              path: 'tmp/.angular/cache',
            },
          },
        })
      );

      new AngularRspackPlugin({ ...options, projectName: 'app' });

      const cachePath = sourceFileCacheCtorMock.mock.calls.at(-1)?.[0];
      expect(cachePath).toMatch(
        new RegExp(
          `^${join(tempWorkspaceRoot, 'tmp', '.angular', 'cache').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\\\/][^\\\\/]+[\\\\/]app[\\\\/]angular-rspack$`
        )
      );
    });

    it('should use custom absolute cli.cache.path from nx.json', () => {
      const customAbsolutePath = join(tempWorkspaceRoot, 'custom-abs-cache');
      writeFileSync(
        join(tempWorkspaceRoot, 'nx.json'),
        JSON.stringify({
          cli: {
            cache: {
              path: customAbsolutePath,
            },
          },
        })
      );

      new AngularRspackPlugin({ ...options, projectName: 'app' });

      const cachePath = sourceFileCacheCtorMock.mock.calls.at(-1)?.[0];
      expect(cachePath).toMatch(
        new RegExp(
          `^${customAbsolutePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\\\/][^\\\\/]+[\\\\/]app[\\\\/]angular-rspack$`
        )
      );
    });

    it('should prefer cli.cache from angular.json over nx.json when both exist', () => {
      writeFileSync(
        join(tempWorkspaceRoot, 'nx.json'),
        JSON.stringify({
          cli: {
            cache: {
              path: 'from-nx-json',
            },
          },
        })
      );
      writeFileSync(
        join(tempWorkspaceRoot, 'angular.json'),
        JSON.stringify({
          cli: {
            cache: {
              path: 'from-angular-json',
            },
          },
        })
      );

      new AngularRspackPlugin({ ...options, projectName: 'app' });

      expect(sourceFileCacheCtorMock).toHaveBeenCalledWith(
        expect.stringContaining(join(tempWorkspaceRoot, 'from-angular-json'))
      );
    });

    it('should support JSONC comments and trailing commas in nx.json', () => {
      writeFileSync(
        join(tempWorkspaceRoot, 'nx.json'),
        `{
          // custom cache directory
          "cli": {
            "cache": {
              "path": "tmp/jsonc-cache",
            },
          },
        }`
      );

      new AngularRspackPlugin({ ...options, projectName: 'app' });

      expect(sourceFileCacheCtorMock).toHaveBeenCalledWith(
        expect.stringContaining(join(tempWorkspaceRoot, 'tmp', 'jsonc-cache'))
      );
    });

    it('should fall back to .angular/cache when nx.json has no cli.cache.path or is malformed', () => {
      writeFileSync(join(tempWorkspaceRoot, 'nx.json'), '{ invalid json');

      new AngularRspackPlugin({ ...options, projectName: 'app' });

      expect(sourceFileCacheCtorMock).toHaveBeenCalledWith(
        expect.stringContaining(join(tempWorkspaceRoot, '.angular', 'cache'))
      );

      writeFileSync(
        join(tempWorkspaceRoot, 'nx.json'),
        JSON.stringify({ cli: { cache: { path: '   ' } } })
      );

      new AngularRspackPlugin({ ...options, projectName: 'app' });

      expect(sourceFileCacheCtorMock).toHaveBeenLastCalledWith(
        expect.stringContaining(join(tempWorkspaceRoot, '.angular', 'cache'))
      );
    });

    it('should disable persistent cache when cli.cache.enabled is false', () => {
      writeFileSync(
        join(tempWorkspaceRoot, 'nx.json'),
        JSON.stringify({
          cli: {
            cache: {
              enabled: false,
              path: 'tmp/.angular/cache',
            },
          },
        })
      );

      new AngularRspackPlugin({ ...options, projectName: 'app' });

      expect(sourceFileCacheCtorMock).toHaveBeenCalledWith(undefined);
    });

    it('should enable persistent cache in CI when cli.cache.environment is "all"', () => {
      vi.stubEnv('CI', 'true');
      writeFileSync(
        join(tempWorkspaceRoot, 'nx.json'),
        JSON.stringify({
          cli: {
            cache: {
              environment: 'all',
              path: 'tmp/.angular/cache',
            },
          },
        })
      );

      new AngularRspackPlugin({ ...options, projectName: 'app' });

      expect(sourceFileCacheCtorMock).toHaveBeenCalledWith(
        expect.stringContaining(
          join(tempWorkspaceRoot, 'tmp', '.angular', 'cache')
        )
      );
    });

    it('should respect cli.cache.environment "ci" locally and in CI', () => {
      writeFileSync(
        join(tempWorkspaceRoot, 'nx.json'),
        JSON.stringify({
          cli: {
            cache: {
              environment: 'ci',
              path: 'tmp/.angular/cache',
            },
          },
        })
      );

      new AngularRspackPlugin({ ...options, projectName: 'app' });
      expect(sourceFileCacheCtorMock).toHaveBeenLastCalledWith(undefined);

      vi.stubEnv('CI', 'true');
      new AngularRspackPlugin({ ...options, projectName: 'app' });
      expect(sourceFileCacheCtorMock).toHaveBeenLastCalledWith(
        expect.stringContaining(
          join(tempWorkspaceRoot, 'tmp', '.angular', 'cache')
        )
      );
    });
  });

  it('should invalidate modified and removed files and prune removed files on rebuilds', async () => {
    const angularCompilation = {
      diagnoseFiles: vi.fn().mockResolvedValue({}),
      update: vi.fn(),
    };
    setupCompilationMock.mockResolvedValue({
      angularCompilation,
      collectedStylesheetAssets: [],
      collectedStylesheetMetafileInputs: [],
    });
    const compiler = createFakeCompiler();
    const plugin = new AngularRspackPlugin(options);
    plugin.apply(compiler as never);

    // first watch build initializes the compilation
    await fireAsyncTaps(compiler.hooks.watchRun, compiler);
    await fireAsyncTaps(compiler.hooks.beforeCompile, {});

    (compiler as { watching?: unknown }).watching = {
      compiler: {
        modifiedFiles: new Set(['/root/src/modified.ts']),
        removedFiles: new Set(['/root/src/removed.ts']),
      },
    };
    await fireAsyncTaps(compiler.hooks.beforeCompile, {});

    // A worker-based compilation tracks modified files itself.
    expect(angularCompilation.update).toHaveBeenCalledWith(
      new Set(['/root/src/modified.ts', '/root/src/removed.ts'])
    );
    const sourceFileCache = sourceFileCacheInstances.at(-1)!;
    expect(sourceFileCache.invalidate).toHaveBeenCalledWith(
      new Set(['/root/src/modified.ts', '/root/src/removed.ts'])
    );
    expect(sourceFileCache.prune).toHaveBeenCalledWith(
      new Set(['/root/src/removed.ts'])
    );
    expect(setupCompilationMock).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      new Set(['/root/src/modified.ts', '/root/src/removed.ts'])
    );
  });

  it('should expose the TypeScript transpilation mode and stylesheet metafile inputs to the loaders', async () => {
    const resourceDependencies = new Map([
      ['/root/src/app/app.component.ts', ['/root/src/app/app.component.html']],
    ]);
    setupCompilationMock.mockResolvedValue({
      angularCompilation: { diagnoseFiles: vi.fn().mockResolvedValue({}) },
      collectedStylesheetAssets: [],
      collectedStylesheetMetafileInputs: [
        {
          source: '/root/src/app/app.component.scss',
          inputs: { 'node_modules/css-pkg/styles.css': { bytesInOutput: 5 } },
        },
      ],
      useTypeScriptTranspilation: false,
      resourceDependencies,
    });
    const compiler = applyPlugin();

    await runBuildStart(compiler);

    const compilation = createFakeCompilation(compiler);
    fireSyncTaps(compiler.hooks.compilation, compilation);
    const state = (compilation as unknown as NgRspackCompilation)[
      NG_RSPACK_SYMBOL_NAME
    ]();
    expect(state.useTypeScriptTranspilation).toBe(false);
    expect(state.stylesheetMetafileInputs).toEqual({
      'node_modules/css-pkg/styles.css': { bytesInOutput: 5 },
    });
    expect(state.resourceDependencies).toBe(resourceDependencies);
  });

  describe('applyToDependentCompiler', () => {
    function applyToBothCompilers() {
      const ownerCompiler = createFakeCompiler();
      const dependentCompiler = createFakeCompiler();
      const plugin = new AngularRspackPlugin(options);
      plugin.apply(ownerCompiler as never);
      plugin.applyToDependentCompiler(dependentCompiler as never);
      return { ownerCompiler, dependentCompiler };
    }

    async function fireAfterSeal(
      compilation: ReturnType<typeof createFakeCompilation>
    ) {
      return await new Promise<Error | undefined>((resolve) => {
        compilation.hooks.afterSeal.taps[0].fn((error?: Error) =>
          resolve(error)
        );
      });
    }

    it('should expose the owning compilation state without compiling again', async () => {
      const { ownerCompiler, dependentCompiler } = applyToBothCompilers();

      await runBuildStart(ownerCompiler);

      // the dependent compiler registers no compilation-driving hooks
      await fireAsyncTaps(dependentCompiler.hooks.beforeRun, dependentCompiler);
      await fireAsyncTaps(dependentCompiler.hooks.beforeCompile, {});
      expect(setupCompilationMock).toHaveBeenCalledTimes(1);
      expect(buildAndAnalyzeMock).toHaveBeenCalledTimes(1);

      // its loaders read straight from the owning compiler's caches
      const ownerCompilation = createFakeCompilation(ownerCompiler);
      fireSyncTaps(ownerCompiler.hooks.compilation, ownerCompilation);
      const dependentCompilation = createFakeCompilation(dependentCompiler);
      fireSyncTaps(dependentCompiler.hooks.compilation, dependentCompilation);
      const ownerState = (ownerCompilation as unknown as NgRspackCompilation)[
        NG_RSPACK_SYMBOL_NAME
      ]();
      const dependentState = (
        dependentCompilation as unknown as NgRspackCompilation
      )[NG_RSPACK_SYMBOL_NAME]();
      expect(dependentState.typescriptFileCache).toBe(
        ownerState.typescriptFileCache
      );
      expect(dependentState.javascriptTransformer).toBe(
        ownerState.javascriptTransformer
      );
    });

    it('should surface an Angular compilation failure on the dependent compilation', async () => {
      setupCompilationMock.mockRejectedValue(new Error('NgtscProgram failed'));
      const { ownerCompiler, dependentCompiler } = applyToBothCompilers();

      await runBuildStart(ownerCompiler);

      const compilation = createFakeCompilation(dependentCompiler);
      fireSyncTaps(dependentCompiler.hooks.thisCompilation, compilation);
      expect(compilation.errors).toHaveLength(1);
      expect(compilation.errors[0].message).toContain(
        'Angular compilation initialization failed.'
      );

      fireSyncTaps(dependentCompiler.hooks.compilation, compilation);
      const state = (compilation as unknown as NgRspackCompilation)[
        NG_RSPACK_SYMBOL_NAME
      ]();
      expect(state.angularCompilationFailed).toBe(true);
    });

    it('should fail the seal of an errored one-shot dependent build', async () => {
      const { dependentCompiler } = applyToBothCompilers();

      const compilation = createFakeCompilation(dependentCompiler);
      compilation.errors.push(new Error('loader failed'));
      (compilation as unknown as { getStats: () => unknown }).getStats =
        () => ({
          toJson: () => ({ errors: [{ message: 'loader failed' }] }),
        });
      fireSyncTaps(dependentCompiler.hooks.thisCompilation, compilation);

      const sealError = await fireAfterSeal(compilation);
      expect(sealError).toBeInstanceOf(Error);
      expect(sealError?.message).toContain('loader failed');
    });

    it('should not fail the seal of an errored watch rebuild', async () => {
      const { dependentCompiler } = applyToBothCompilers();
      fireSyncTaps(dependentCompiler.hooks.watchRun, dependentCompiler);

      const compilation = createFakeCompilation(dependentCompiler);
      compilation.errors.push(new Error('loader failed'));
      fireSyncTaps(dependentCompiler.hooks.thisCompilation, compilation);

      const sealError = await fireAfterSeal(compilation);
      expect(sealError).toBeUndefined();
    });

    it('should not throw from afterDone when the run failed before producing stats', () => {
      const { dependentCompiler } = applyToBothCompilers();

      expect(() =>
        fireSyncTaps(dependentCompiler.hooks.afterDone, undefined)
      ).not.toThrow();
    });

    it('should keep watch-modified files tracked as dependencies of the dependent compiler', () => {
      const { dependentCompiler } = applyToBothCompilers();

      (dependentCompiler as { watching?: unknown }).watching = {
        compiler: { modifiedFiles: new Set(['/root/src/app/app.ts']) },
      };
      fireSyncTaps(dependentCompiler.hooks.watchRun, dependentCompiler);

      const compilation = createFakeCompilation(dependentCompiler);
      fireSyncTaps(dependentCompiler.hooks.compilation, compilation);
      expect(compilation.fileDependencies.add).toHaveBeenCalledWith(
        '/root/src/app/app.ts'
      );
    });
  });

  it('should drop stylesheet metafile inputs for modified files, including inline-style entries', async () => {
    setupCompilationMock.mockResolvedValueOnce({
      angularCompilation: { diagnoseFiles: vi.fn().mockResolvedValue({}) },
      collectedStylesheetAssets: [],
      collectedStylesheetMetafileInputs: [
        {
          source: '/root/src/app/app.component.ts?class=AppComponent&order=0',
          inputs: { 'node_modules/css-pkg/styles.css': { bytesInOutput: 5 } },
        },
        {
          source: '/root/src/app/other.component.scss',
          inputs: { 'node_modules/other-pkg/styles.css': { bytesInOutput: 5 } },
        },
      ],
      useTypeScriptTranspilation: true,
    });
    const compiler = createFakeCompiler();
    const plugin = new AngularRspackPlugin(options);
    plugin.apply(compiler as never);

    // first watch build collects the stylesheet inputs
    await fireAsyncTaps(compiler.hooks.watchRun, compiler);
    await fireAsyncTaps(compiler.hooks.beforeCompile, {});

    // rebuild with the inline-styled component modified
    (compiler as { watching?: unknown }).watching = {
      compiler: {
        modifiedFiles: new Set(['/root/src/app/app.component.ts']),
        removedFiles: new Set<string>(),
      },
    };
    await fireAsyncTaps(compiler.hooks.beforeCompile, {});

    const compilation = createFakeCompilation(compiler);
    fireSyncTaps(compiler.hooks.compilation, compilation);
    const state = (compilation as unknown as NgRspackCompilation)[
      NG_RSPACK_SYMBOL_NAME
    ]();
    expect(state.stylesheetMetafileInputs).toEqual({
      'node_modules/other-pkg/styles.css': { bytesInOutput: 5 },
    });
  });
});
