import {
  ensurePackage,
  formatFiles,
  GeneratorCallback,
  Tree,
} from '@nx/devkit';
import { nxVersion } from '../../utils/versions';
import { StorybookConfigureSchema } from './schema';

export function storybookConfigurationGenerator(
  host: Tree,
  schema: StorybookConfigureSchema
) {
  return storybookConfigurationGeneratorInternal(host, schema);
}

/**
 * Lit stories run through `@storybook/web-components-vite`. Delegating to
 * `@nx/storybook:configuration` with that framework also installs `lit`
 * (and, on pnpm workspaces, `@storybook/web-components`) automatically.
 */
export async function storybookConfigurationGeneratorInternal(
  host: Tree,
  schema: StorybookConfigureSchema
): Promise<GeneratorCallback> {
  const { configurationGenerator } = ensurePackage<
    typeof import('@nx/storybook')
  >('@nx/storybook', nxVersion);

  const installTask = await configurationGenerator(host, {
    project: schema.project,
    js: schema.js,
    linter: schema.linter,
    tsConfiguration: schema.tsConfiguration ?? true, // default is true
    interactionTests: schema.interactionTests ?? true, // default is true
    configureStaticServe: schema.configureStaticServe,
    uiFramework: '@storybook/web-components-vite',
    skipFormat: true,
  });

  if (!schema.skipFormat) {
    await formatFiles(host);
  }

  return installTask;
}

export default storybookConfigurationGenerator;
