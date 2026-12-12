import {
  createProjectGraphAsync,
  getDependencyVersionFromPackageJson,
  type Tree,
} from '@nx/devkit';
import { getInstalledPackageVersionFromGraph } from '@nx/devkit/internal';
import { clean, coerce, major } from 'semver';
import {
  // v58 versions
  expoRouterV58Version,
  expoLinkingV58Version,
  expoConstantsV58Version,
  reactNativeScreensV58Version,
  reactNativeSafeAreaContextV58Version,
  expoV58Version,
  expoV58SplashScreenVersion,
  expoV58StatusBarVersion,
  expoV58SystemUiVersion,
  expoV58CliVersion,
  babelPresetExpoV58Version,
  expoV58MetroVersion,
  expoV58MetroConfigVersion,
  expoV58MetroRuntimeVersion,
  jestExpoV58Version,
  reactV58Version,
  reactDomV58Version,
  typesReactV58Version,
  reactNativeV58Version,
  metroV58Version,
  reactNativeWebV58Version,
  reactTestRendererV58Version,
  reactNativeSvgV58Version,
  // v57 versions
  expoRouterV57Version,
  expoLinkingV57Version,
  expoConstantsV57Version,
  reactNativeScreensV57Version,
  reactNativeSafeAreaContextV57Version,
  expoV57Version,
  expoV57SplashScreenVersion,
  expoV57StatusBarVersion,
  expoV57SystemUiVersion,
  expoV57CliVersion,
  babelPresetExpoV57Version,
  expoV57MetroVersion,
  expoV57MetroConfigVersion,
  expoV57MetroRuntimeVersion,
  jestExpoV57Version,
  reactV57Version,
  reactDomV57Version,
  typesReactV57Version,
  reactNativeV57Version,
  metroV57Version,
  reactNativeWebV57Version,
  reactTestRendererV57Version,
  reactNativeSvgV57Version,
  // v56 versions
  expoRouterV56Version,
  expoLinkingV56Version,
  expoConstantsV56Version,
  reactNativeScreensV56Version,
  reactNativeSafeAreaContextV56Version,
  expoV56Version,
  expoV56SplashScreenVersion,
  expoV56StatusBarVersion,
  expoV56SystemUiVersion,
  expoV56CliVersion,
  babelPresetExpoV56Version,
  expoV56MetroVersion,
  expoV56MetroConfigVersion,
  expoV56MetroRuntimeVersion,
  jestExpoV56Version,
  reactV56Version,
  reactDomV56Version,
  typesReactV56Version,
  reactNativeV56Version,
  metroV56Version,
  reactNativeWebV56Version,
  reactTestRendererV56Version,
  // v55 versions
  expoRouterV55Version,
  expoLinkingV55Version,
  expoConstantsV55Version,
  reactNativeScreensV55Version,
  reactNativeSafeAreaContextV55Version,
  expoV55Version,
  expoV55SplashScreenVersion,
  expoV55StatusBarVersion,
  expoV55SystemUiVersion,
  expoV55CliVersion,
  babelPresetExpoV55Version,
  expoV55MetroVersion,
  expoV55MetroConfigVersion,
  expoV55MetroRuntimeVersion,
  jestExpoV55Version,
  reactV55Version,
  reactDomV55Version,
  typesReactV55Version,
  reactNativeV55Version,
  metroV55Version,
  reactNativeWebV55Version,
  reactTestRendererV55Version,
  // v54 versions
  expoRouterV54Version,
  expoLinkingV54Version,
  expoConstantsV54Version,
  reactNativeScreensV54Version,
  reactNativeSafeAreaContextV54Version,
  expoV54Version,
  expoV54SplashScreenVersion,
  expoV54StatusBarVersion,
  expoV54SystemUiVersion,
  expoV54CliVersion,
  babelPresetExpoV54Version,
  expoV54MetroConfigVersion,
  expoV54MetroRuntimeVersion,
  jestExpoV54Version,
  reactV54Version,
  reactDomV54Version,
  typesReactV54Version,
  reactNativeV54Version,
  metroV54Version,
  reactNativeWebV54Version,
  reactTestRendererV54Version,
  // v53 versions
  expoRouterV53Version,
  expoLinkingV53Version,
  expoConstantsV53Version,
  reactNativeScreensV53Version,
  reactNativeSafeAreaContextV53Version,
  expoV53Version,
  expoV53SplashScreenVersion,
  expoV53StatusBarVersion,
  expoV53SystemUiVersion,
  expoV53CliVersion,
  babelPresetExpoV53Version,
  expoV53MetroConfigVersion,
  expoV53MetroRuntimeVersion,
  jestExpoV53Version,
  reactV53Version,
  reactDomV53Version,
  typesReactV53Version,
  reactNativeV53Version,
  metroV53Version,
  reactNativeWebV53Version,
  reactTestRendererV53Version,
  // Shared versions
  reactNativeSvgTransformerVersion,
  reactNativeSvgVersion,
  testingLibraryReactNativeVersion,
  babelRuntimeVersion,
} from './versions';

export type ExpoDependenciesVersions = {
  expo: string;
  expoSplashScreen: string;
  expoStatusBar: string;
  expoSystemUi: string;
  expoCli: string;
  babelPresetExpo: string;
  expoMetro?: string;
  expoMetroConfig: string;
  expoMetroRuntime: string;
  jestExpo: string;
  react: string;
  reactDom: string;
  typesReact: string;
  reactNative: string;
  metro: string;
  reactNativeWeb: string;
  // Expo Router and its peers, used by the application template
  expoRouter: string;
  expoLinking: string;
  expoConstants: string;
  reactNativeScreens: string;
  reactNativeSafeAreaContext: string;
  // Shared (version-independent)
  reactNativeSvgTransformer: string;
  reactNativeSvg: string;
  testingLibraryReactNative: string;
  reactTestRenderer: string;
  babelRuntime: string;
};

// Version-independent deps shared by every Expo lane.
const sharedVersions = {
  reactNativeSvgTransformer: reactNativeSvgTransformerVersion,
  reactNativeSvg: reactNativeSvgVersion,
  testingLibraryReactNative: testingLibraryReactNativeVersion,
  babelRuntime: babelRuntimeVersion,
};

type SupportedExpoMajor = 53 | 54 | 55 | 56 | 57 | 58;

// Per-major Expo install lanes. 58 is the default for new projects and 53 to 57
// are kept for existing workspaces. Anything outside this window routes to 58.
// Throwing below the floor is left to assertSupportedExpoVersion.
const expoVersionsByMajor: Record<
  SupportedExpoMajor,
  ExpoDependenciesVersions
> = {
  53: {
    expo: expoV53Version,
    expoSplashScreen: expoV53SplashScreenVersion,
    expoStatusBar: expoV53StatusBarVersion,
    expoSystemUi: expoV53SystemUiVersion,
    expoCli: expoV53CliVersion,
    babelPresetExpo: babelPresetExpoV53Version,
    expoMetroConfig: expoV53MetroConfigVersion,
    expoMetroRuntime: expoV53MetroRuntimeVersion,
    jestExpo: jestExpoV53Version,
    react: reactV53Version,
    reactDom: reactDomV53Version,
    typesReact: typesReactV53Version,
    reactNative: reactNativeV53Version,
    metro: metroV53Version,
    reactNativeWeb: reactNativeWebV53Version,
    reactTestRenderer: reactTestRendererV53Version,
    expoRouter: expoRouterV53Version,
    expoLinking: expoLinkingV53Version,
    expoConstants: expoConstantsV53Version,
    reactNativeScreens: reactNativeScreensV53Version,
    reactNativeSafeAreaContext: reactNativeSafeAreaContextV53Version,
    ...sharedVersions,
  },
  54: {
    expo: expoV54Version,
    expoSplashScreen: expoV54SplashScreenVersion,
    expoStatusBar: expoV54StatusBarVersion,
    expoSystemUi: expoV54SystemUiVersion,
    expoCli: expoV54CliVersion,
    babelPresetExpo: babelPresetExpoV54Version,
    expoMetroConfig: expoV54MetroConfigVersion,
    expoMetroRuntime: expoV54MetroRuntimeVersion,
    jestExpo: jestExpoV54Version,
    react: reactV54Version,
    reactDom: reactDomV54Version,
    typesReact: typesReactV54Version,
    reactNative: reactNativeV54Version,
    metro: metroV54Version,
    reactNativeWeb: reactNativeWebV54Version,
    reactTestRenderer: reactTestRendererV54Version,
    expoRouter: expoRouterV54Version,
    expoLinking: expoLinkingV54Version,
    expoConstants: expoConstantsV54Version,
    reactNativeScreens: reactNativeScreensV54Version,
    reactNativeSafeAreaContext: reactNativeSafeAreaContextV54Version,
    ...sharedVersions,
  },
  55: {
    expo: expoV55Version,
    expoSplashScreen: expoV55SplashScreenVersion,
    expoStatusBar: expoV55StatusBarVersion,
    expoSystemUi: expoV55SystemUiVersion,
    expoCli: expoV55CliVersion,
    babelPresetExpo: babelPresetExpoV55Version,
    expoMetro: expoV55MetroVersion,
    expoMetroConfig: expoV55MetroConfigVersion,
    expoMetroRuntime: expoV55MetroRuntimeVersion,
    jestExpo: jestExpoV55Version,
    react: reactV55Version,
    reactDom: reactDomV55Version,
    typesReact: typesReactV55Version,
    reactNative: reactNativeV55Version,
    metro: metroV55Version,
    reactNativeWeb: reactNativeWebV55Version,
    reactTestRenderer: reactTestRendererV55Version,
    expoRouter: expoRouterV55Version,
    expoLinking: expoLinkingV55Version,
    expoConstants: expoConstantsV55Version,
    reactNativeScreens: reactNativeScreensV55Version,
    reactNativeSafeAreaContext: reactNativeSafeAreaContextV55Version,
    ...sharedVersions,
  },
  56: {
    expo: expoV56Version,
    expoSplashScreen: expoV56SplashScreenVersion,
    expoStatusBar: expoV56StatusBarVersion,
    expoSystemUi: expoV56SystemUiVersion,
    expoCli: expoV56CliVersion,
    babelPresetExpo: babelPresetExpoV56Version,
    expoMetro: expoV56MetroVersion,
    expoMetroConfig: expoV56MetroConfigVersion,
    expoMetroRuntime: expoV56MetroRuntimeVersion,
    jestExpo: jestExpoV56Version,
    react: reactV56Version,
    reactDom: reactDomV56Version,
    typesReact: typesReactV56Version,
    reactNative: reactNativeV56Version,
    metro: metroV56Version,
    reactNativeWeb: reactNativeWebV56Version,
    reactTestRenderer: reactTestRendererV56Version,
    expoRouter: expoRouterV56Version,
    expoLinking: expoLinkingV56Version,
    expoConstants: expoConstantsV56Version,
    reactNativeScreens: reactNativeScreensV56Version,
    reactNativeSafeAreaContext: reactNativeSafeAreaContextV56Version,
    ...sharedVersions,
  },
  57: {
    expo: expoV57Version,
    expoSplashScreen: expoV57SplashScreenVersion,
    expoStatusBar: expoV57StatusBarVersion,
    expoSystemUi: expoV57SystemUiVersion,
    expoCli: expoV57CliVersion,
    babelPresetExpo: babelPresetExpoV57Version,
    expoMetro: expoV57MetroVersion,
    expoMetroConfig: expoV57MetroConfigVersion,
    expoMetroRuntime: expoV57MetroRuntimeVersion,
    jestExpo: jestExpoV57Version,
    react: reactV57Version,
    reactDom: reactDomV57Version,
    typesReact: typesReactV57Version,
    reactNative: reactNativeV57Version,
    metro: metroV57Version,
    reactNativeWeb: reactNativeWebV57Version,
    reactTestRenderer: reactTestRendererV57Version,
    expoRouter: expoRouterV57Version,
    expoLinking: expoLinkingV57Version,
    expoConstants: expoConstantsV57Version,
    reactNativeScreens: reactNativeScreensV57Version,
    reactNativeSafeAreaContext: reactNativeSafeAreaContextV57Version,
    ...sharedVersions,
    reactNativeSvg: reactNativeSvgV57Version,
  },
  58: {
    expo: expoV58Version,
    expoSplashScreen: expoV58SplashScreenVersion,
    expoStatusBar: expoV58StatusBarVersion,
    expoSystemUi: expoV58SystemUiVersion,
    expoCli: expoV58CliVersion,
    babelPresetExpo: babelPresetExpoV58Version,
    expoMetro: expoV58MetroVersion,
    expoMetroConfig: expoV58MetroConfigVersion,
    expoMetroRuntime: expoV58MetroRuntimeVersion,
    jestExpo: jestExpoV58Version,
    react: reactV58Version,
    reactDom: reactDomV58Version,
    typesReact: typesReactV58Version,
    reactNative: reactNativeV58Version,
    metro: metroV58Version,
    reactNativeWeb: reactNativeWebV58Version,
    reactTestRenderer: reactTestRendererV58Version,
    expoRouter: expoRouterV58Version,
    expoLinking: expoLinkingV58Version,
    expoConstants: expoConstantsV58Version,
    reactNativeScreens: reactNativeScreensV58Version,
    reactNativeSafeAreaContext: reactNativeSafeAreaContextV58Version,
    ...sharedVersions,
    reactNativeSvg: reactNativeSvgV58Version,
  },
};

/**
 * Get the appropriate dependency versions based on the installed Expo version.
 * Returns the matching lane for v53 to v57 when detected, otherwise v58
 * (latest).
 */
export async function getExpoDependenciesVersionsToInstall(
  tree: Tree
): Promise<ExpoDependenciesVersions> {
  const installedMajor = await getInstalledExpoMajor(tree);
  if (installedMajor !== null && installedMajor in expoVersionsByMajor) {
    return expoVersionsByMajor[installedMajor as SupportedExpoMajor];
  }
  return expoVersionsByMajor[58];
}

/**
 * Resolve the installed Expo major version. Prefers the resolved version from
 * the project graph, falling back to the declared package.json version.
 * Returns null when Expo isn't installed.
 */
export async function getInstalledExpoMajor(
  tree: Tree
): Promise<number | null> {
  const installedExpoVersion =
    (await getInstalledExpoVersionFromGraph()) ?? getInstalledExpoVersion(tree);
  return installedExpoVersion ? major(installedExpoVersion) : null;
}

/**
 * Check if the workspace is using Expo v53 — the only SDK that still needs the
 * legacy Jest resolver. SDK 54+ use the winter-runtime mock instead.
 */
export async function isExpoV53(tree: Tree): Promise<boolean> {
  return (await getInstalledExpoMajor(tree)) === 53;
}

/**
 * Get the installed Expo version from package.json.
 */
export function getInstalledExpoVersion(tree: Tree): string | null {
  const installedExpoVersion = getDependencyVersionFromPackageJson(
    tree,
    'expo'
  );

  if (
    !installedExpoVersion ||
    installedExpoVersion === 'latest' ||
    installedExpoVersion === 'beta'
  ) {
    return null;
  }

  return (
    clean(installedExpoVersion) ?? coerce(installedExpoVersion)?.version ?? null
  );
}

/**
 * Get the installed Expo version from the project graph.
 */
export async function getInstalledExpoVersionFromGraph(): Promise<
  string | undefined
> {
  try {
    const graph = await createProjectGraphAsync();
    const expoVersion = getInstalledPackageVersionFromGraph(graph, 'expo');
    if (!expoVersion) {
      return undefined;
    }
    return clean(expoVersion) ?? coerce(expoVersion)?.version;
  } catch {
    return undefined;
  }
}
