import { nxBaseCypressPreset } from '@nx/cypress/plugins/cypress-preset';
import { joinPathFragments } from '@nx/devkit/utils';
import { workspaceRoot } from '@nx/devkit/workspace';

import { existsSync } from 'fs';
import { dirname, join } from 'path';

type ViteDevServer = {
  framework: 'react';
  bundler: 'vite';
  viteConfig?: any;
};

/**
 * Remix nx preset for Cypress Component Testing
 *
 * This preset contains the base configuration
 * for your component tests that nx recommends.
 * including a devServer that supports nx workspaces.
 * you can easily extend this within your cypress config via spreading the preset
 * @example
 * export default defineConfig({
 *   component: {
 *     ...nxComponentTestingPreset(__dirname)
 *     // add your own config here
 *   }
 * })
 *
 * @param pathToConfig will be used for loading project options and to construct the output paths for videos and screenshots
 * @deprecated Migrate to React Router with `@nx/react`. This will be removed in Nx 25.
 */
export function nxComponentTestingPreset(pathToConfig: string): {
  specPattern: string;
  devServer: ViteDevServer;
  videosFolder: string;
  screenshotsFolder: string;
  chromeWebSecurity: boolean;
} {
  const normalizedProjectRootPath = ['.ts', '.js'].some((ext) =>
    pathToConfig.endsWith(ext)
  )
    ? pathToConfig
    : dirname(pathToConfig);

  return {
    ...nxBaseCypressPreset(pathToConfig),
    specPattern: 'src/**/*.cy.{js,jsx,ts,tsx}',
    devServer: {
      ...({ framework: 'react', bundler: 'vite' } as const),
      viteConfig: async () => {
        const viteConfigPath = findViteConfig(normalizedProjectRootPath);

        // TODO(jack): Remove this when @nx/remix switches to
        // moduleResolution: "nodenext". Vite 8 ships ESM-only type
        // declarations (.d.mts) not resolvable under moduleResolution: "node".
        const { mergeConfig, loadConfigFromFile, searchForWorkspaceRoot } =
          await (Function('return import("vite")')() as Promise<any>);

        const resolved = await loadConfigFromFile(
          {
            mode: 'watch',
            command: 'serve',
          },
          viteConfigPath
        );
        return mergeConfig(resolved.config, {
          server: {
            fs: {
              allow: [
                searchForWorkspaceRoot(normalizedProjectRootPath),
                workspaceRoot,
                joinPathFragments(workspaceRoot, 'node_modules/vite'),
              ],
            },
          },
        });
      },
    },
  };
}

function findViteConfig(projectRootFullPath: string): string | undefined {
  const allowsExt = ['js', 'mjs', 'ts', 'cjs', 'mts', 'cts'];

  for (const ext of allowsExt) {
    if (existsSync(join(projectRootFullPath, `vite.config.${ext}`))) {
      return join(projectRootFullPath, `vite.config.${ext}`);
    }
  }
}
