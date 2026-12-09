import {
  addDependenciesToPackageJson,
  ensurePackage,
  formatFiles,
  generateFiles,
  readProjectConfiguration,
  runTasksInSerial,
  type GeneratorCallback,
  type Tree,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { assertCypressComponentTestingSupport } from '../../utils/assert-cypress-component-testing-support';
import { assertSupportedAngularVersion } from '../../utils/assert-supported-angular-version';
import { nxVersion } from '../../utils/versions';
import {
  getArgsDefaultValue,
  getComponentProps,
} from '../utils/storybook-ast/storybook-inputs';
import { versions } from '../utils/version-utils';
import type { ComponentTestSchema } from './schema';

export async function componentTestGenerator(
  tree: Tree,
  options: ComponentTestSchema
) {
  assertSupportedAngularVersion(tree);
  ensurePackage('@nx/cypress', nxVersion);
  assertCypressComponentTestingSupport(tree);
  const { root } = readProjectConfiguration(tree, options.project);
  const componentDirPath = joinPathFragments(root, options.componentDir);
  const componentFilePath = joinPathFragments(
    componentDirPath,
    `${options.componentFileName}.ts`
  );
  const componentTestFilePath = joinPathFragments(
    componentDirPath,
    `${options.componentFileName}.cy.ts`
  );

  if (tree.exists(componentFilePath) && !tree.exists(componentTestFilePath)) {
    const props = getComponentProps(
      tree,
      componentFilePath,
      getArgsDefaultValue,
      false
    );
    generateFiles(
      tree,
      joinPathFragments(__dirname, 'files'),
      componentDirPath,
      {
        componentName: options.componentName,
        componentFileName: options.componentFileName.startsWith('./')
          ? options.componentFileName.slice(2)
          : options.componentFileName,
        props: props.filter((p) => typeof p.defaultValue !== 'undefined'),
        tpl: '',
      }
    );
  }

  const tasks: GeneratorCallback[] = [];
  if (!options.skipPackageJson && usesPlatformBrowserDynamic(tree)) {
    tasks.push(
      addDependenciesToPackageJson(
        tree,
        {},
        {
          '@angular/platform-browser-dynamic': versions(tree).angularVersion,
        },
        undefined,
        true
      )
    );
  }

  if (!options.skipFormat) {
    await formatFiles(tree);
  }

  return runTasksInSerial(...tasks);
}

// The Cypress 16 harness bootstraps through @angular/platform-browser/testing;
// earlier harnesses need @angular/platform-browser-dynamic/testing.
function usesPlatformBrowserDynamic(tree: Tree): boolean {
  const {
    getInstalledCypressMajorVersion,
  }: typeof import('@nx/cypress/internal') = require('@nx/cypress/internal');
  const cypressMajorVersion = getInstalledCypressMajorVersion(tree);
  return cypressMajorVersion !== null && cypressMajorVersion < 16;
}

export default componentTestGenerator;
