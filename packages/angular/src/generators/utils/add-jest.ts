import {
  addDependenciesToPackageJson,
  ensurePackage,
  updateJson,
  type Tree,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { nxVersion } from '../../utils/versions';
import { versions } from './version-utils';

export type AddJestOptions = {
  name: string;
  projectRoot: string;
  skipPackageJson?: boolean;
  strict?: boolean;
  runtimeTsconfigFileName: 'tsconfig.app.json' | 'tsconfig.lib.json';
  zoneless?: boolean;
};

export async function addJest(
  tree: Tree,
  options: AddJestOptions
): Promise<void> {
  if (!options.skipPackageJson) {
    const pkgVersions = versions(tree);
    const devDependencies: Record<string, string> = {
      'jest-preset-angular': pkgVersions.jestPresetAngularVersion,
    };

    addDependenciesToPackageJson(
      tree,
      {
        // TODO(leo): jest-preset-angular still needs this, it has it as a peer dependency
        '@angular/platform-browser-dynamic': pkgVersions.angularVersion,
      },
      devDependencies,
      undefined,
      true
    );
  }

  const { configurationGenerator } = ensurePackage<typeof import('@nx/jest')>(
    '@nx/jest',
    nxVersion
  );
  await configurationGenerator(tree, {
    project: options.name,
    setupFile: 'angular',
    supportTsx: false,
    skipSerializers: false,
    skipPackageJson: options.skipPackageJson,
    skipFormat: true,
  });

  const setupFile = joinPathFragments(
    options.projectRoot,
    'src',
    'test-setup.ts'
  );

  if (options.zoneless) {
    tree.write(setupFile, getZonelessSetupFile(options.strict));
  } else {
    tree.write(setupFile, getZoneSetupFile(options.strict));
  }

  const runtimeTsconfigPath = joinPathFragments(
    options.projectRoot,
    options.runtimeTsconfigFileName
  );
  if (tree.exists(runtimeTsconfigPath)) {
    updateJson(tree, runtimeTsconfigPath, (json) => {
      const excludeSet = new Set([
        ...(json.exclude ?? []),
        'src/test-setup.ts',
      ]);
      json.exclude = Array.from(excludeSet);
      return json;
    });
  }
}

const strictTestEnvOptions = `{
  errorOnUnknownElements: true,
  errorOnUnknownProperties: true
}`;

function getZonelessSetupFile(strict: boolean | undefined): string {
  return `import { setupZonelessTestEnv } from 'jest-preset-angular/setup-env/zoneless';

setupZonelessTestEnv(${strict ? strictTestEnvOptions : ''});
`;
}

function getZoneSetupFile(strict: boolean | undefined): string {
  return `import { setupZoneTestEnv } from 'jest-preset-angular/setup-env/zone';

setupZoneTestEnv(${strict ? strictTestEnvOptions : ''});
`;
}
