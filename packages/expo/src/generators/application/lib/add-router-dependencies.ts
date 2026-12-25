import {
  addDependenciesToPackageJson,
  type GeneratorCallback,
  type Tree,
} from '@nx/devkit';
import { getExpoDependenciesVersionsToInstall } from '../../../utils/version-utils';

/**
 * The application template uses Expo Router for its entry and routes, so the
 * router and its native peers are installed with the versions bundled by the
 * workspace's Expo SDK.
 */
export async function addRouterDependencies(
  tree: Tree
): Promise<GeneratorCallback> {
  const versions = await getExpoDependenciesVersionsToInstall(tree);
  return addDependenciesToPackageJson(
    tree,
    {
      'expo-router': versions.expoRouter,
      'expo-linking': versions.expoLinking,
      'expo-constants': versions.expoConstants,
      'react-native-screens': versions.reactNativeScreens,
      'react-native-safe-area-context': versions.reactNativeSafeAreaContext,
    },
    {},
    undefined,
    true
  );
}
