import {
  ensurePackage,
  formatFiles,
  readProjectConfiguration,
  Tree,
} from '@nx/devkit/generators';
import { assertSupportedReactVersion } from '../../utils/assert-supported-react-version';
import type { GeneratorCallback } from '@nx/devkit/generators';
import { nxVersion } from '../../utils/versions';
import { addFiles } from './lib/add-files';
import {
  configureCypressCT,
  resolveCypressCTTarget,
} from '../../utils/ct-utils';
import { CypressComponentConfigurationSchema } from './schema.d';

export function cypressComponentConfigGenerator(
  tree: Tree,
  options: CypressComponentConfigurationSchema
) {
  return cypressComponentConfigGeneratorInternal(tree, options);
}

/**
 * This is for using cypresses own Component testing, if you want to use test
 * storybook components then use componentCypressGenerator instead.
 *
 */
export async function cypressComponentConfigGeneratorInternal(
  tree: Tree,
  options: CypressComponentConfigurationSchema
): Promise<GeneratorCallback> {
  assertSupportedReactVersion(tree);

  const { componentConfigurationGenerator: baseCyCtConfig } = ensurePackage<
    typeof import('@nx/cypress')
  >('@nx/cypress', nxVersion);

  const projectConfig = readProjectConfiguration(tree, options.project);
  const { found, bundler: buildBundler } = await resolveCypressCTTarget(tree, {
    project: options.project,
    buildTarget: options.buildTarget,
  });
  const bundler = options.bundler ?? buildBundler;

  const installTask = await baseCyCtConfig(tree, {
    project: options.project,
    skipFormat: true,
    jsx: true,
    bundler,
  });

  await configureCypressCT(tree, { project: options.project, found, bundler });

  await addFiles(tree, projectConfig, options, buildBundler);

  if (!options.skipFormat) {
    await formatFiles(tree);
  }

  return installTask;
}

export default cypressComponentConfigGenerator;
