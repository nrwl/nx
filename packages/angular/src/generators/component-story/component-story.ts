import type { Tree } from '@nx/devkit';
import { formatFiles, generateFiles, joinPathFragments } from '@nx/devkit';
import { dirname } from 'path';
import { assertSupportedAngularVersion } from '../../utils/assert-supported-angular-version';
import { getComponentProps } from '../utils/storybook-ast/storybook-inputs';
import type { ComponentStoryGeneratorOptions } from './schema';

export async function componentStoryGenerator(
  tree: Tree,
  options: ComponentStoryGeneratorOptions
): Promise<void> {
  assertSupportedAngularVersion(tree);
  const { componentFileName, componentName, componentPath, projectPath } =
    options;

  const templatesDir = joinPathFragments(__dirname, 'files');
  const destinationDir = joinPathFragments(projectPath, componentPath);
  const storyFile = joinPathFragments(
    destinationDir,
    `${componentFileName}.stories.ts`
  );

  if (tree.exists(storyFile)) {
    return;
  }

  const props = getComponentProps(
    tree,
    joinPathFragments(destinationDir, `${componentFileName}.ts`)
  );

  generateFiles(tree, templatesDir, destinationDir, {
    componentFileName: componentFileName,
    componentName: componentName,
    componentNameSimple: componentFileName.replace('.component', ''),
    storybookFramework: usesAngularVite(tree, destinationDir)
      ? '@storybook/angular-vite'
      : '@storybook/angular',
    interactionTests: options.interactionTests,
    props: props.filter((p) => typeof p.defaultValue !== 'undefined'),
    tmpl: '',
  });

  if (!options.skipFormat) {
    await formatFiles(tree);
  }
}

function usesAngularVite(tree: Tree, dir: string): boolean {
  while (true) {
    const configDir = joinPathFragments(dir, '.storybook');
    const mainConfig = tree
      .children(configDir)
      .find((f) => /^main\.[cm]?[jt]s$/.test(f));
    if (mainConfig) {
      return (
        tree.read(joinPathFragments(configDir, mainConfig), 'utf-8') ?? ''
      ).includes('@storybook/angular-vite');
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return false;
    }
    dir = parent;
  }
}

export default componentStoryGenerator;
