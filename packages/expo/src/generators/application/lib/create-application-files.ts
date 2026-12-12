import { detectPackageManager } from '@nx/devkit/workspace';
import { generateFiles, toJS, Tree } from '@nx/devkit/generators';
import { offsetFromRoot } from '@nx/devkit/utils';
import { join } from 'path';
import { NormalizedSchema } from './normalize-options';
import { getInstalledExpoMajor } from '../../../utils/version-utils';
import { getExtraEslintDependencies } from '@nx/react/internal';
import {
  createNxCloudOnboardingURLForWelcomeApp,
  getNxCloudAppOnBoardingUrl,
} from '@nx/devkit/internals/workspace';

export async function createApplicationFiles(
  host: Tree,
  options: NormalizedSchema
) {
  const packageManager = detectPackageManager(host.root);

  // Expo SDK 55+ ships Metro via `@expo/metro` instead of the standalone
  // `metro`/`metro-config`/`metro-resolver` packages. When null (no Expo
  // installed yet), default to the latest behavior (v56).
  const installedExpoMajor = await getInstalledExpoMajor(host);
  const usesExpoMetro = installedExpoMajor === null || installedExpoMajor >= 55;

  const onBoardingStatus = await createNxCloudOnboardingURLForWelcomeApp(
    host,
    options.nxCloudToken
  );

  const connectCloudUrl =
    onBoardingStatus === 'unclaimed' &&
    (await getNxCloudAppOnBoardingUrl(options.nxCloudToken));
  const usesJsxA11y =
    options.linter === 'eslint' &&
    'eslint-plugin-jsx-a11y' in
      getExtraEslintDependencies(host).devDependencies;

  generateFiles(
    host,
    join(__dirname, '../files/base'),
    options.appProjectRoot,
    {
      ...options,
      offsetFromRoot: offsetFromRoot(options.appProjectRoot),
      packageManager,
      usesExpoMetro,
    }
  );

  generateFiles(
    host,
    join(__dirname, `../files/nx-welcome/${onBoardingStatus}`),
    options.appProjectRoot,
    {
      ...options,
      connectCloudUrl,
      offsetFromRoot: offsetFromRoot(options.appProjectRoot),
      packageManager,
      usesJsxA11y,
    }
  );

  if (options.unitTestRunner === 'none') {
    host.delete(join(options.appProjectRoot, 'src/app/App.spec.tsx'));
  }
  if (options.js) {
    toJS(host);
  }
}
