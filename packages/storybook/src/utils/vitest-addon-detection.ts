import { joinPathFragments } from '@nx/devkit/common';

// The addon only runs on the Vite builder. It checks the resolved builder, so
// this list is conservative rather than exhaustive. `@storybook/sveltekit` uses
// the Vite builder despite the name.
const viteBuilderFrameworks = new Set([
  '@storybook/angular-vite',
  '@storybook/react-vite',
  '@storybook/react-native-web-vite',
  '@storybook/tanstack-react',
  '@storybook/vue-vite',
  '@storybook/vue3-vite',
  '@storybook/svelte-vite',
  '@storybook/sveltekit',
  '@storybook/web-components-vite',
  '@storybook/html-vite',
  '@storybook/preact-vite',
  '@storybook/nextjs-vite',
]);

export function isViteBuilderFramework(framework: string | undefined) {
  return framework !== undefined && viteBuilderFrameworks.has(framework);
}

// Named so that neither `@nx/vitest` nor a root `test.projects` glob over
// `vitest.config.*` picks it up as a unit-test config.
export const storybookVitestConfigBaseName = 'vitest.storybook.config';
const storybookVitestConfigExtensions = ['mts', 'mjs', 'ts', 'js'];

export function findStorybookVitestConfig(
  exists: (path: string) => boolean,
  projectRoot: string
): string | undefined {
  return storybookVitestConfigExtensions
    .map((extension) => `${storybookVitestConfigBaseName}.${extension}`)
    .find((fileName) => exists(joinPathFragments(projectRoot, fileName)));
}
