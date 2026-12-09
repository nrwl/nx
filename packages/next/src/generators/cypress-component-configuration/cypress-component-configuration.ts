import {
  ensurePackage,
  formatFiles,
  GeneratorCallback,
  readProjectConfiguration,
  runTasksInSerial,
  Tree,
  visitNotIgnoredFiles,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { ProjectConfiguration } from '@nx/devkit/workspace';
import { getProjectSourceRoot } from '@nx/js/internal';
import { componentTestGenerator } from '@nx/react';
import { isComponent } from '@nx/react/internal';
import { relative } from 'path';
import { nxVersion } from '../../utils/versions';
import { assertSupportedNextVersion } from '../../utils/assert-supported-next-version';
import { CypressComponentConfigurationGeneratorSchema } from './schema';

export function cypressComponentConfiguration(
  tree: Tree,
  options: CypressComponentConfigurationGeneratorSchema
) {
  return cypressComponentConfigurationInternal(tree, options);
}

export async function cypressComponentConfigurationInternal(
  tree: Tree,
  options: CypressComponentConfigurationGeneratorSchema
) {
  assertSupportedNextVersion(tree);

  const tasks: GeneratorCallback[] = [];

  const { componentConfigurationGenerator: baseCyCtConfig } = ensurePackage<
    typeof import('@nx/cypress')
  >('@nx/cypress', nxVersion);
  tasks.push(
    await baseCyCtConfig(tree, {
      project: options.project,
      skipFormat: true,
      framework: 'next',
      jsx: true,
    })
  );

  const { webpackInitGenerator } = ensurePackage<typeof import('@nx/webpack')>(
    '@nx/webpack',
    nxVersion
  );
  tasks.push(
    await webpackInitGenerator(tree, {
      skipFormat: true,
    })
  );
  const {
    ensureDependencies,
  }: typeof import('@nx/webpack/internal') = require('@nx/webpack/internal');
  tasks.push(
    ensureDependencies(tree, { compiler: 'swc', uiFramework: 'react' })
  );

  const projectConfig = readProjectConfiguration(tree, options.project);
  await addFiles(tree, projectConfig, options);

  if (!options.skipFormat) {
    await formatFiles(tree);
  }

  return runTasksInSerial(...tasks);
}

async function addFiles(
  tree: Tree,
  projectConfig: ProjectConfiguration,
  opts: CypressComponentConfigurationGeneratorSchema
) {
  const { addMountDefinition, addDefaultCTConfig } =
    await import('@nx/cypress/internal');
  const { getInstalledCypressMajorVersion } =
    await import('@nx/cypress/internal');
  const installedCypressMajorVersion = getInstalledCypressMajorVersion(tree);

  const ctFile = joinPathFragments(
    projectConfig.root,
    'cypress',
    'support',
    'component.ts'
  );

  const ctFileContent = tree.read(ctFile, 'utf-8');
  if (ctFileContent === null) {
    throw new Error(`Could not find ${ctFile}.`);
  }
  const updatedCommandFile = await addMountDefinition(ctFileContent);
  const moduleSpecifier =
    installedCypressMajorVersion !== null && installedCypressMajorVersion >= 14
      ? 'cypress/react'
      : 'cypress/react18';
  tree.write(
    ctFile,
    `import { mount } from '${moduleSpecifier}';\nimport './styles.ct.css';\n${updatedCommandFile}`
  );

  const cyFile = joinPathFragments(projectConfig.root, 'cypress.config.ts');
  const cyFileContent = tree.read(cyFile, 'utf-8');
  if (cyFileContent === null) {
    throw new Error(`Could not find ${cyFile}.`);
  }
  const updatedCyConfig = await addDefaultCTConfig(
    cyFileContent,
    undefined,
    '@nx/next/plugins/component-testing',
    installedCypressMajorVersion
  );
  tree.write(cyFile, updatedCyConfig);

  const isUsingTailwind = ['js', 'cjs'].some((ext) =>
    tree.exists(joinPathFragments(projectConfig.root, `tailwind.config.${ext}`))
  );

  tree.write(
    joinPathFragments(
      projectConfig.root,
      'cypress',
      'support',
      'styles.ct.css'
    ),
    `/* This is where you can load global styles to apply to all components. */
${
  isUsingTailwind
    ? `@tailwind base;
@tailwind components;
@tailwind utilities;`
    : ''
}
`
  );

  if (opts.generateTests) {
    const filePaths: string[] = [];
    const sourceRoot = getProjectSourceRoot(projectConfig, tree);
    visitNotIgnoredFiles(tree, sourceRoot, (filePath) => {
      const fromProjectRootPath = relative(projectConfig.root, filePath);
      // we don't generate tests for pages/server-side/appDir components
      if (
        fromProjectRootPath.includes('pages') ||
        fromProjectRootPath.includes('server') ||
        fromProjectRootPath.includes('app')
      ) {
        return;
      }

      if (isComponent(tree, filePath)) {
        filePaths.push(filePath);
      }
    });

    for (const filePath of filePaths) {
      await componentTestGenerator(tree, {
        project: opts.project,
        componentPath: filePath,
      });
    }
  }
}

export default cypressComponentConfiguration;
