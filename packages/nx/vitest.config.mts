import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/nx/unit',
  resolve: {
    // Prefer local TS source for nx's
    // own exports map.
    conditions: ['@nx/nx-source'],
    // `nx` resolves to the published package, which ships dist and no src, so
    // its `@nx/nx-source` exports point at files that aren't there.
    alias: [
      {
        find: /^nx\/src\/native(\/.*)?$/,
        replacement: `${import.meta.dirname}/src/native-bindings$1`,
      },
      { find: /^nx\/src\/(.*)$/, replacement: `${import.meta.dirname}/src/$1` },
      { find: /^nx\/bin\/(.*)$/, replacement: `${import.meta.dirname}/bin/$1` },
      // Source uses CJS-style namespace access (yargs.terminalWidth()); the
      // ESM entry only exposes `default`, so pin to the CJS entry, which
      // vitest interops as jest did.
      {
        find: /^yargs$/,
        replacement: `${import.meta.dirname}/node_modules/yargs/index.cjs`,
      },
    ],
  },
  test: {
    watch: false,
    globals: true,
    environment: 'node',
    include: ['**/*.spec.ts'],
    exclude: ['**/node_modules/**'],
    setupFiles: ['./vitest.setup.mts'],
    // Isolated plugin workers boot via swc (see isolated-plugin.ts). Under the
    // previous ts-node boot they cost ~2.8s each, which pushed the graph
    // recompute spec past this limit on CI - keep the two changes together.
    testTimeout: 35000,
    // Native .node bindings are not thread-safe across vitest worker threads.
    pool: 'forks',
    // Node-side (lazy require) resolution needs the same source
    // condition vite's resolve.conditions provides for imports.
    execArgv: [
      '--conditions=@nx/nx-source',
      '--require',
      `${import.meta.dirname}/vitest-write-guard.cjs`,
    ],
    server: {
      deps: {
        // The napi loader runs under node, not vite, for every import and
        // every lazy `require('../native-bindings')` alike, so a worker holds a single
        // copy of the binding. Two copies are two jemalloc heaps, and a value
        // freed by the heap that did not allocate it kills the worker.
        external: [
          /src\/native-bindings\/index\.js/,
          /src\/native-bindings\/native-bindings\.js/,
          /\.node$/,
        ],
      },
    },
  },
});
