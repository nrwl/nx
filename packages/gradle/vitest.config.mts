import { defineConfig } from 'vitest/config';
import { nxSourceResolver } from '../../tools/vitest/nx-source-resolver.mts';

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/gradle/unit',
  plugins: [nxSourceResolver()],
  test: {
    watch: false,
    globals: true,
    environment: 'node',
    include: ['**/*.spec.ts'],
    exclude: [
      '**/node_modules/**',
      '**/files/**',
      // Kotlin/Gradle projects, not TS unit tests.
      'batch-runner/**',
      'project-graph/**',
    ],
    setupFiles: ['../../tools/vitest/setup.mts'],
    // Matches jest.preset.js.
    testTimeout: 35000,
    // nx's native .node bindings are not thread-safe across worker threads.
    pool: 'forks',
    // Node-side (lazy require) resolution needs the same source condition the
    // resolver plugin provides for imports.
    execArgv: ['--conditions=@nx/nx-source'],
    server: {
      deps: {
        external: [/src\/native-bindings\/native-bindings\.js/, /\.node$/],
      },
    },
  },
});
