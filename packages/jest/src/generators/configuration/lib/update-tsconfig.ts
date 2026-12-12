import { joinPathFragments, logger } from '@nx/devkit/utils';
import {
  readProjectConfiguration,
  updateJson,
  type Tree,
} from '@nx/devkit/generators';
import { readTsConfig } from '@nx/js';
import { posix } from 'path';
import type { NormalizedJestProjectSchema } from '../schema';
import { createTreeParseConfigHost, getProjectType } from '@nx/js/internal';

export function updateTsConfig(
  host: Tree,
  options: NormalizedJestProjectSchema
) {
  const { root, projectType: _projectType } = readProjectConfiguration(
    host,
    options.project
  );
  if (!host.exists(joinPathFragments(root, 'tsconfig.json'))) {
    throw new Error(
      `Expected ${joinPathFragments(
        root,
        'tsconfig.json'
      )} to exist. Please create one.`
    );
  }

  updateJson(host, joinPathFragments(root, 'tsconfig.json'), (json) => {
    if (
      json.references &&
      !json.references.some(
        (r: { path: string }) => r.path === './tsconfig.spec.json'
      )
    ) {
      json.references.push({
        path: './tsconfig.spec.json',
      });
    }

    // If compilerOptions.types is defined, ensure "node" is included to support
    // module.exports syntax in jest.config.cts. If types is not defined,
    // TypeScript automatically loads @types/node.
    if (json.compilerOptions?.types) {
      if (!json.compilerOptions.types.includes('node')) {
        json.compilerOptions.types.push('node');
      }
    }

    return json;
  });
  const projectType = getProjectType(host, root, _projectType);

  // fall-back runtime tsconfig file path in case the user didn't provide one
  let runtimeTsconfigPath = joinPathFragments(
    root,
    projectType === 'application' ? 'tsconfig.app.json' : 'tsconfig.lib.json'
  );
  if (options.runtimeTsconfigFileName) {
    runtimeTsconfigPath = joinPathFragments(
      root,
      options.runtimeTsconfigFileName
    );
    // If the app is Next.js it will not have a tsconfig.app.json
    const extensions = ['js', 'ts', 'mjs', 'cjs'];
    const hasNextConfig = extensions.some((ext) =>
      host.exists(joinPathFragments(root, `next.config.${ext}`))
    );

    if (hasNextConfig && projectType === 'application') {
      runtimeTsconfigPath = joinPathFragments(root, 'tsconfig.json');
    }

    if (!host.exists(runtimeTsconfigPath)) {
      // the user provided a runtimeTsconfigFileName that doesn't exist, so we throw an error
      throw new Error(
        `Cannot find the provided runtimeTsConfigFileName ("${options.runtimeTsconfigFileName}") at the project root "${root}".`
      );
    }
  }

  if (host.exists(runtimeTsconfigPath)) {
    updateJson(host, runtimeTsconfigPath, (json) => {
      const uniqueExclude = new Set([
        ...(json.exclude || []),
        ...(options.js
          ? ['jest.config.js']
          : ['jest.config.ts', 'jest.config.cts']),
        'src/**/*.spec.ts',
        'src/**/*.test.ts',
        ...(options.js ? ['src/**/*.spec.js', 'src/**/*.test.js'] : []),
      ]);
      json.exclude = [...uniqueExclude];
      return json;
    });

    // A composite spec config reaches runtime sources only through a project
    // reference. Skip it when the runtime config references the spec config.
    const specTsconfigPath = joinPathFragments(root, 'tsconfig.spec.json');
    const runtimeReference = `./${posix.relative(root, runtimeTsconfigPath)}`;
    if (
      options.isTsSolutionSetup &&
      canBeReferencedBy(host, runtimeTsconfigPath, specTsconfigPath)
    ) {
      updateJson(host, specTsconfigPath, (json) => {
        json.references ??= [];
        if (
          !json.references.some(
            (r: { path: string }) => r.path === runtimeReference
          )
        ) {
          json.references.push({ path: runtimeReference });
        }
        return json;
      });
    }
  } else {
    logger.warn(
      `Couldn't find a runtime tsconfig file at ${runtimeTsconfigPath} to exclude the test files from. ` +
        `If you're using a different filename for your runtime tsconfig, please provide it with the '--runtimeTsconfigFileName' flag.`
    );
  }
}

function canBeReferencedBy(
  tree: Tree,
  tsconfigPath: string,
  referrerPath: string
): boolean {
  const { options, projectReferences } = readTsConfig(
    tsconfigPath,
    createTreeParseConfigHost(tree)
  );
  return (
    options.composite === true &&
    !options.noEmit &&
    !projectReferences?.some(
      // TypeScript's `resolveProjectReferencePath` for the normalized path a
      // parse returns.
      (r) =>
        (r.path.endsWith('.json') ? r.path : `${r.path}/tsconfig.json`) ===
        referrerPath
    )
  );
}
