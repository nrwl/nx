import {
  addDependenciesToPackageJson,
  GeneratorCallback,
  Tree,
} from '@nx/devkit/generators';
import { detectPackageManager } from '@nx/devkit/workspace';
import { acknowledgeBuildScripts } from '@nx/devkit/internals/workspace';

import { sassVersion } from './versions';

const nextSpecificStyleDependencies: Record<
  string,
  {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  }
> = {
  css: {
    dependencies: {},
    devDependencies: {},
  },
  scss: {
    dependencies: {},
    devDependencies: { sass: sassVersion },
  },
};

export function addStyleDependencies(
  host: Tree,
  options: { style?: string; swc?: boolean }
): GeneratorCallback {
  const extraDependencies = options.style
    ? nextSpecificStyleDependencies[options.style]
    : undefined;

  if (options.style === 'scss') {
    // sass pulls in @parcel/watcher, whose install script only builds from
    // source when npm_config_build_from_source is set.
    acknowledgeBuildScripts(host, detectPackageManager(host.root), {
      '@parcel/watcher': false,
    });
  }

  return extraDependencies
    ? addDependenciesToPackageJson(
        host,
        extraDependencies.dependencies,
        extraDependencies.devDependencies,
        undefined,
        true
      )
    : () => {};
}
