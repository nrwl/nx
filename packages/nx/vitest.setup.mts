/**
 * Vitest port of scripts/unit-test-setup.js (nx-project scope only). There is
 * deliberately no `jest` alias: a stray `jest.mock` here would not be hoisted
 * by vitest's transform and would silently fail to intercept, so it must throw
 * instead.
 */
import { vi } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import { createRequire } from 'module';

/**
 * nx source is full of lazy `require()` calls, which vitest executes with
 * real node require (they never enter vite's module graph). Install a TS
 * require hook so those calls can load .ts source, mirroring what jest's
 * CJS transform gave us for free. Caveat: modules loaded this way are
 * separate instances from vite-imported ones and do not see vi.mock.
 */
{
  // The register hook installs source-map-support, which overrides
  // Error.prepareStackTrace globally and mis-maps vite-transformed spec
  // frames (breaking vitest's error locations AND inline-snapshot updates,
  // which resolve call sites from stacks). Restore the original handler.
  const originalPrepareStackTrace = Error.prepareStackTrace;
  createRequire(import.meta.url)('@swc-node/register');
  Error.prepareStackTrace = originalPrepareStackTrace;
}

const realWorkspaceRoot = path.resolve(import.meta.dirname, '..', '..');

const nxSrcPath = (relative: string) => {
  const base = path.resolve(import.meta.dirname, 'src', relative);
  for (const candidate of [base, `${base}.ts`, path.join(base, 'index.js')]) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return base;
};

process.env.NX_DAEMON = 'false';
delete process.env.npm_config_user_agent;

// The repo's .env opts into NX_NATIVE_EXPERIMENT, and Nx passes it to this
// task. Specs exercise the default path unless they stub it themselves.
delete process.env.NX_NATIVE_EXPERIMENT;

// nx:run-commands injects FORCE_COLOR=true, which would put ANSI codes into
// snapshotted error output; snapshots are recorded colorless, so pin color
// detection off regardless of how the suite is invoked.
delete process.env.FORCE_COLOR;
process.env.NO_COLOR = '1';

const emptyProjectGraph = { nodes: {}, dependencies: {} };
const emptyProjectGraphAndMaps = {
  projectGraph: emptyProjectGraph,
  sourceMaps: {},
};

const projectGraphPath = nxSrcPath('project-graph/project-graph');
vi.doMock(projectGraphPath, async () => {
  const actual = await vi.importActual<any>(projectGraphPath);
  return {
    ...actual,
    createProjectGraphAsync: vi.fn(async () => emptyProjectGraph),
    createProjectGraphAndSourceMapsAsync: vi.fn(
      async () => emptyProjectGraphAndMaps
    ),
    buildProjectGraphAndSourceMapsWithoutDaemon: vi.fn(
      async () => emptyProjectGraphAndMaps
    ),
  };
});

const loadIsolatedPath = nxSrcPath(
  'project-graph/plugins/isolation/load-isolated-plugin'
);
vi.doMock(loadIsolatedPath, async () => {
  const actual = await vi.importActual<any>(loadIsolatedPath);
  return {
    ...actual,
    loadIsolatedNxPlugin: vi.fn((plugin, root, ...rest) => {
      if (root === realWorkspaceRoot) {
        throw new Error(
          '[vitest-setup] loadIsolatedNxPlugin called with the real workspace root'
        );
      }
      return actual.loadIsolatedNxPlugin(plugin, root, ...rest);
    }),
  };
});

const workspaceContextPath = nxSrcPath('utils/workspace-context');
vi.doMock(workspaceContextPath, async () => {
  const actual = await vi.importActual<any>(workspaceContextPath);
  const realFn =
    (name: string) =>
    (...args: any[]) =>
      actual[name](...args);
  const guarded =
    (name: string, fallback: (...rest: any[]) => any) =>
    (root: string, ...rest: any[]) => {
      if (root === realWorkspaceRoot) return fallback(...rest);
      return actual[name](root, ...rest);
    };
  return {
    setupWorkspaceContext: (root: string, ...rest: any[]) => {
      if (root === realWorkspaceRoot) return;
      return actual.setupWorkspaceContext(root, ...rest);
    },
    refreshWorkspaceContext: guarded(
      'refreshWorkspaceContext',
      () => undefined
    ),
    getNxWorkspaceFilesFromContext: guarded(
      'getNxWorkspaceFilesFromContext',
      () =>
        Promise.resolve({
          projectFileMap: {},
          globalFiles: [],
          externalReferences: {},
        })
    ),
    getNxWorkspaceFileReferencesFromContext: guarded(
      'getNxWorkspaceFileReferencesFromContext',
      () => Promise.resolve(null)
    ),
    globWithWorkspaceContext: guarded('globWithWorkspaceContext', () =>
      Promise.resolve([])
    ),
    globWithWorkspaceContextSync: guarded(
      'globWithWorkspaceContextSync',
      () => []
    ),
    multiGlobWithWorkspaceContext: guarded(
      'multiGlobWithWorkspaceContext',
      () => Promise.resolve([])
    ),
    globPluginFilesWithWorkspaceContext: guarded(
      'globPluginFilesWithWorkspaceContext',
      (plugins: unknown[]) => Promise.resolve(plugins.map(() => []))
    ),
    hashWithWorkspaceContext: guarded('hashWithWorkspaceContext', () =>
      Promise.resolve('0')
    ),
    hashMultiGlobWithWorkspaceContext: guarded(
      'hashMultiGlobWithWorkspaceContext',
      () => Promise.resolve([])
    ),
    getAllFileDataInContext: guarded('getAllFileDataInContext', () =>
      Promise.resolve([])
    ),
    // Guarded like its siblings: subscribing against the real workspace root
    // would start a watch on this repo. Specs point at a TempFs root.
    subscribeToWorkspaceChanges: guarded(
      'subscribeToWorkspaceChanges',
      () => undefined
    ),
    subscribeToWatchEvents: guarded('subscribeToWatchEvents', () => undefined),
    settleWorkspaceContext: guarded('settleWorkspaceContext', () => ({
      seq: 0,
      createdFiles: [],
      updatedFiles: [],
      deletedFiles: [],
    })),
    takeAppliedWorkspaceChanges: guarded('takeAppliedWorkspaceChanges', () => ({
      seq: 0,
      createdFiles: [],
      updatedFiles: [],
      deletedFiles: [],
    })),
    isEmptyBatch: realFn('isEmptyBatch'),
    isWatchingWorkspaceContext: realFn('isWatchingWorkspaceContext'),
    stopWatchingWorkspaceContext: realFn('stopWatchingWorkspaceContext'),
    getFilesInDirectoryUsingContext: guarded(
      'getFilesInDirectoryUsingContext',
      () => Promise.resolve([])
    ),
    expandFilesInputUsingContext: guarded('expandFilesInputUsingContext', () =>
      Promise.resolve([])
    ),
    expandFilesInputUsingContextSync: guarded(
      'expandFilesInputUsingContextSync',
      () => []
    ),
    updateContextWithChangedFiles: realFn('updateContextWithChangedFiles'),
    trackedFilesInContext: guarded('trackedFilesInContext', () => []),
    recordOutputsInContext: guarded('recordOutputsInContext', () => undefined),
    outputsUnchangedInContext: guarded(
      'outputsUnchangedInContext',
      (entries: unknown[]) => entries.map(() => false)
    ),
    updateFilesInContext: realFn('updateFilesInContext'),
    updateProjectFiles: realFn('updateProjectFiles'),
    updateProjectFileReferences: realFn('updateProjectFileReferences'),
    resetWorkspaceContext: realFn('resetWorkspaceContext'),
  };
});

const nativePath = nxSrcPath('native');
vi.doMock(nativePath, async () => {
  const actual = await vi.importActual<any>(nativePath);
  const RealWorkspaceContext = actual.WorkspaceContext;
  function GuardedWorkspaceContext(
    root: string,
    cacheDir: string,
    ...rest: any[]
  ) {
    if (root === realWorkspaceRoot) {
      throw new Error(
        '[vitest-setup] WorkspaceContext constructed with the real workspace root'
      );
    }
    return new RealWorkspaceContext(root, cacheDir, ...rest);
  }
  GuardedWorkspaceContext.prototype = RealWorkspaceContext.prototype;
  const guardDirArg = (fn: any, fallback: any) =>
    function (directory: string, ...rest: any[]) {
      if (directory === realWorkspaceRoot) return fallback;
      return fn(directory, ...rest);
    };
  return {
    ...actual,
    WorkspaceContext: GuardedWorkspaceContext,
    expandOutputs: guardDirArg(actual.expandOutputs, []),
    getFilesForOutputsBatch: guardDirArg(actual.getFilesForOutputsBatch, []),
  };
});

vi.doMock(nxSrcPath('utils/has-nx-js-plugin'), () => ({
  hasNxJsPlugin: () => true,
}));

const packageJsonPath = nxSrcPath('utils/package-json');
vi.doMock(packageJsonPath, async () => {
  const actual = await vi.importActual<any>(packageJsonPath);
  return {
    ...actual,
    readModulePackageJsonWithoutFallbacks: (
      moduleSpecifier: string,
      requirePaths: string[]
    ) => {
      if (moduleSpecifier && moduleSpecifier.startsWith('@nx/')) {
        const err: any = new Error(`Cannot find module '${moduleSpecifier}'`);
        err.code = 'MODULE_NOT_FOUND';
        throw err;
      }
      return actual.readModulePackageJsonWithoutFallbacks(
        moduleSpecifier,
        requirePaths
      );
    },
  };
});
