import { addProjectConfiguration, Tree } from '@nx/devkit/generators';
import { names } from '@nx/devkit/utils';
import applicationGenerator from '../generators/application/application';

export async function createApp(tree: Tree, appName: string): Promise<void> {
  await applicationGenerator(tree, {
    linter: 'eslint',
    skipFormat: true,
    style: 'css',
    unitTestRunner: 'none',
    directory: appName,
    e2eTestRunner: 'none',
    install: false,
    bundler: 'webpack',
  });
}

export async function createLib(tree: Tree, libName: string): Promise<void> {
  const { fileName } = names(libName);

  tree.write(`${fileName}/src/index.ts`, `import React from 'react';\n`);

  addProjectConfiguration(tree, fileName, {
    tags: [],
    root: `${fileName}`,
    projectType: 'library',
    sourceRoot: `${fileName}/src`,
    targets: {},
  });
}
