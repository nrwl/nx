export interface CorePlugin {
  name: string;
  capabilities: 'executors' | 'generators' | 'executors,generators' | 'graph';
  link?: string;
}

export const CORE_PLUGINS: CorePlugin[] = [
  {
    name: '@nx/angular',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/cypress',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/detox',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/esbuild',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/expo',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/express',
    capabilities: 'generators',
  },
  {
    name: '@nx/gradle',
    capabilities: 'graph',
  },
  {
    name: '@nx/jest',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/js',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/lit',
    capabilities: 'generators',
  },
  {
    name: '@nx/eslint',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/oxlint',
    capabilities: 'generators',
  },
  {
    name: '@nx/nest',
    capabilities: 'generators',
  },
  {
    name: '@nx/next',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/node',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/nuxt',
    capabilities: 'generators',
  },
  {
    name: 'nx',
    capabilities: 'executors',
  },
  {
    name: '@nx/plugin',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/react',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/react-native',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/remix',
    capabilities: 'generators',
  },
  {
    name: '@nx/rolldown',
    capabilities: 'generators',
  },
  {
    name: '@nx/rollup',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/rspack',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/storybook',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/vite',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/vue',
    capabilities: 'generators',
  },
  {
    name: '@nx/web',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/webpack',
    capabilities: 'executors,generators',
  },
  {
    name: '@nx/workspace',
    capabilities: 'executors,generators',
  },
];
