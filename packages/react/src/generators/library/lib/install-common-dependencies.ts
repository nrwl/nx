import {
  addDependenciesToPackageJson,
  GeneratorCallback,
  runTasksInSerial,
  Tree,
} from '@nx/devkit/generators';
import { detectPackageManager } from '@nx/devkit/workspace';
import { acknowledgeBuildScripts } from '@nx/devkit/internals/workspace';
import { addSwcDependencies } from '@nx/js/internal';
import { getReactDependenciesVersionsToInstall } from '../../../utils/version-utils';
import {
  babelCoreVersion,
  babelPresetReactVersion,
  sassVersion,
  testingLibraryDomVersion,
  testingLibraryReactVersion,
  tsLibVersion,
  typesNodeVersion,
} from '../../../utils/versions';
import { NormalizedSchema } from '../schema';

export async function installCommonDependencies(
  host: Tree,
  options: NormalizedSchema
) {
  const tasks: GeneratorCallback[] = [];

  const reactVersions = await getReactDependenciesVersionsToInstall(host);

  const dependencies: Record<string, string> = {};
  const devDependencies: Record<string, string> = {
    '@types/node': typesNodeVersion,
    '@types/react': reactVersions['@types/react'],
    '@types/react-dom': reactVersions['@types/react-dom'],
  };

  if (options.bundler !== 'vite') {
    dependencies['tslib'] = tsLibVersion;
  }

  // Vite requires style preprocessors to be installed manually.
  // `@nx/webpack` installs them automatically for now.
  // TODO(jack): Once we clean up webpack we can remove this check
  if (options.bundler === 'vite' || options.unitTestRunner === 'vitest') {
    if (options.style === 'scss') {
      // sass pulls in @parcel/watcher, whose install script only builds from
      // source when npm_config_build_from_source is set.
      acknowledgeBuildScripts(host, detectPackageManager(host.root), {
        '@parcel/watcher': false,
      });
      devDependencies['sass'] = sassVersion;
    }
  }

  if (options.unitTestRunner && options.unitTestRunner !== 'none') {
    devDependencies['@testing-library/react'] = testingLibraryReactVersion;
    devDependencies['@testing-library/dom'] = testingLibraryDomVersion;
  }

  const baseInstallTask = addDependenciesToPackageJson(
    host,
    dependencies,
    devDependencies,
    undefined,
    true
  );
  tasks.push(baseInstallTask);

  if (options.compiler === 'swc') {
    tasks.push(addSwcDependencies(host));
  } else if (options.compiler === 'babel') {
    tasks.push(
      addDependenciesToPackageJson(
        host,
        {},
        {
          '@babel/preset-react': babelPresetReactVersion,
          '@babel/core': babelCoreVersion,
        },
        undefined,
        true
      )
    );
  }

  return runTasksInSerial(...tasks);
}
