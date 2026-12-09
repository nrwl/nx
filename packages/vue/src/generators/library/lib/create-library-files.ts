import type { Tree } from '@nx/devkit/generators';
import { generateFiles, toJS, writeJson } from '@nx/devkit/generators';
import { joinPathFragments, names, offsetFromRoot } from '@nx/devkit/utils';
import { getRelativePathToRootTsConfig } from '@nx/js';
import { NormalizedSchema } from '../schema';
import { createTsConfig } from '../../../utils/create-ts-config';
import { join } from 'path';

export function createLibraryFiles(host: Tree, options: NormalizedSchema) {
  const relativePathToRootTsConfig = getRelativePathToRootTsConfig(
    host,
    options.projectRoot
  );
  const substitutions = {
    ...options,
    ...names(options.name),
    tmpl: '',
    offsetFromRoot: offsetFromRoot(options.projectRoot),
    fileName: options.fileName,
  };

  generateFiles(
    host,
    join(__dirname, '../files'),
    options.projectRoot,
    substitutions
  );

  if (
    !options.isUsingTsSolutionConfig &&
    options.useProjectJson &&
    (options.publishable || options.bundler !== 'none')
  ) {
    writeJson(host, joinPathFragments(options.projectRoot, 'package.json'), {
      name: options.importPath ?? options.projectName,
      version: '0.0.1',
      main: './index.js',
      types: './index.d.ts',
      exports: {
        '.': {
          types: './index.d.ts',
          import: './index.mjs',
          require: './index.js',
        },
      },
    });
  }

  if (options.unitTestRunner !== 'vitest') {
    host.delete(`${options.projectRoot}/tsconfig.spec.json`);
  }

  if (options.js) {
    toJS(host);
  }

  createTsConfig(
    host,
    options.projectRoot,
    'lib',
    options,
    relativePathToRootTsConfig
  );
}
