import { join } from 'path';
import { type Tree } from '@nx/devkit';
import { assertSupportedPackageVersion } from '@nx/devkit/internal';

export const nxVersion = require(join('@nx/expo', 'package.json')).version;

// Lowest supported Expo SDK. Below this, generators throw via
// assertSupportedExpoVersion. Expo Go only supports the latest SDK, but the
// plugin keeps install lanes for the recent SDKs it has constants for (53 to 58).
export const minSupportedExpoVersion = '53.0.0';

export function assertSupportedExpoVersion(tree: Tree): void {
  assertSupportedPackageVersion(tree, 'expo', minSupportedExpoVersion);
}

// Expo v58 versions, default for new projects (RN 0.88, React 19.3)
export const expoV58Version = '~58.1.1';
export const expoV58SplashScreenVersion = '~58.0.15';
export const expoV58StatusBarVersion = '~58.0.5';
export const expoV58SystemUiVersion = '~58.0.7';
export const expoV58CliVersion = '~58.1.23'; // @expo/cli
export const babelPresetExpoV58Version = '~58.0.28';
export const expoV58MetroVersion = '~58.1.0'; // @expo/metro (SDK 55+ Metro)
export const expoV58MetroConfigVersion = '~58.0.25'; // @expo/metro-config
export const expoV58MetroRuntimeVersion = '~58.0.18';
export const jestExpoV58Version = '~58.0.16';
export const reactV58Version = '19.3.0';
export const reactDomV58Version = '19.3.0';
export const typesReactV58Version = '~19.3.0';
export const reactNativeV58Version = '0.88.1';
export const metroV58Version = '~0.88.1';
export const reactNativeWebV58Version = '~0.21.4';
export const reactTestRendererV58Version = '19.3.0';
export const reactNativeSvgV58Version = '15.16.0';
export const expoRouterV58Version = '~58.0.34';
export const expoLinkingV58Version = '~58.0.17';
export const expoConstantsV58Version = '~58.0.16';
export const reactNativeScreensV58Version = '~4.30.1';
export const reactNativeSafeAreaContextV58Version = '~5.11.1';

// Expo v57 versions for existing workspaces (RN 0.86, React 19.2)
export const expoV57Version = '~57.0.34';
export const expoV57SplashScreenVersion = '~57.0.12';
export const expoV57StatusBarVersion = '~57.0.1';
export const expoV57SystemUiVersion = '~57.0.4';
export const expoV57CliVersion = '~57.0.35'; // @expo/cli
export const babelPresetExpoV57Version = '~57.0.17';
export const expoV57MetroVersion = '~56.0.2'; // SDK 57 still ships @expo/metro 56.x
export const expoV57MetroConfigVersion = '~57.0.14'; // @expo/metro-config
export const expoV57MetroRuntimeVersion = '~57.0.19';
export const jestExpoV57Version = '~57.0.6';
export const reactV57Version = '19.2.3';
export const reactDomV57Version = '19.2.3';
export const typesReactV57Version = '~19.2.0';
export const reactNativeV57Version = '0.86.3';
export const metroV57Version = '~0.84.5';
export const reactNativeWebV57Version = '~0.21.0';
export const reactTestRendererV57Version = '19.2.3';
export const reactNativeSvgV57Version = '15.15.4';
export const expoRouterV57Version = '~57.0.32';
export const expoLinkingV57Version = '~57.0.14';
export const expoConstantsV57Version = '~57.0.25';
export const reactNativeScreensV57Version = '~4.26.0';
export const reactNativeSafeAreaContextV57Version = '~5.7.0';

// Expo v56 versions for existing workspaces (RN 0.85, React 19.2)
export const expoV56Version = '~56.0.0';
export const expoV56SplashScreenVersion = '~56.0.10';
export const expoV56StatusBarVersion = '~56.0.4';
export const expoV56SystemUiVersion = '~56.0.5';
export const expoV56CliVersion = '~56.1.14'; // @expo/cli
export const babelPresetExpoV56Version = '~56.0.14';
export const expoV56MetroVersion = '~56.0.0'; // @expo/metro (SDK 55+ Metro)
export const expoV56MetroConfigVersion = '~56.0.13'; // @expo/metro-config
export const expoV56MetroRuntimeVersion = '~56.0.14';
export const jestExpoV56Version = '~56.0.4';
export const reactV56Version = '^19.2.0';
export const reactDomV56Version = '^19.2.0';
export const typesReactV56Version = '^19.2.0';
export const reactNativeV56Version = '0.85.3';
export const metroV56Version = '~0.84.3';
export const reactNativeWebV56Version = '~0.21.0';
export const reactTestRendererV56Version = '^19.2.0';
export const expoRouterV56Version = '~56.2.22';
export const expoLinkingV56Version = '~56.0.19';
export const expoConstantsV56Version = '~56.0.27';
export const reactNativeScreensV56Version = '~4.26.0';
export const reactNativeSafeAreaContextV56Version = '~5.7.0';

// Expo v55 versions (for existing workspaces) — RN 0.83, React 19.2
export const expoV55Version = '~55.0.26';
export const expoV55SplashScreenVersion = '~55.0.21';
export const expoV55StatusBarVersion = '~55.0.6';
export const expoV55SystemUiVersion = '~55.0.18';
export const expoV55CliVersion = '~55.0.11';
export const babelPresetExpoV55Version = '~55.0.7';
export const expoV55MetroVersion = '~55.0.0'; // @expo/metro (SDK 55+ Metro)
export const expoV55MetroConfigVersion = '~55.0.8';
export const expoV55MetroRuntimeVersion = '~55.0.11';
export const jestExpoV55Version = '~55.0.18';
export const reactV55Version = '^19.2.0';
export const reactDomV55Version = '^19.2.0';
export const typesReactV55Version = '^19.2.0';
export const reactNativeV55Version = '0.83.6';
export const metroV55Version = '~0.83.0';
export const reactNativeWebV55Version = '~0.21.0';
export const reactTestRendererV55Version = '^19.2.0';
export const expoRouterV55Version = '~55.0.18';
export const expoLinkingV55Version = '~55.0.17';
export const expoConstantsV55Version = '~55.0.17';
export const reactNativeScreensV55Version = '~4.23.0';
export const reactNativeSafeAreaContextV55Version = '~5.6.2';

// Expo v54 versions (for existing workspaces)
export const expoV54Version = '~54.0.0';
export const expoV54SplashScreenVersion = '~31.0.11';
export const expoV54StatusBarVersion = '~3.0.8';
export const expoV54SystemUiVersion = '~6.0.8';
export const expoV54CliVersion = '~54.0.16';
export const babelPresetExpoV54Version = '~54.0.7';
export const expoV54MetroConfigVersion = '~54.0.9';
export const expoV54MetroRuntimeVersion = '~6.1.2';
export const jestExpoV54Version = '~54.0.13';
export const reactV54Version = '^19.1.0';
export const reactDomV54Version = '^19.1.0';
export const typesReactV54Version = '^19.1.0';
export const reactNativeV54Version = '0.81.5';
export const metroV54Version = '~0.83.0';
export const reactNativeWebV54Version = '~0.21.0';
export const reactTestRendererV54Version = '^19.1.0';
export const expoRouterV54Version = '~6.0.24';
export const expoLinkingV54Version = '~8.0.12';
export const expoConstantsV54Version = '~18.0.14';
export const reactNativeScreensV54Version = '~4.16.0';
export const reactNativeSafeAreaContextV54Version = '~5.6.0';

// Expo v53 versions (for existing workspaces)
export const expoV53Version = '~53.0.10';
export const expoV53SplashScreenVersion = '~0.30.9';
export const expoV53StatusBarVersion = '~2.2.3';
export const expoV53SystemUiVersion = '~5.0.8';
export const expoV53CliVersion = '~0.24.14'; // @expo/cli
export const babelPresetExpoV53Version = '~13.2.0';
export const expoV53MetroConfigVersion = '~0.20.14';
export const expoV53MetroRuntimeVersion = '~5.0.4';
export const jestExpoV53Version = '~53.0.7';
export const reactV53Version = '^19.0.0';
export const reactDomV53Version = '^19.0.0';
export const typesReactV53Version = '~19.0.10';
export const reactNativeV53Version = '0.79.3';
export const metroV53Version = '~0.82.4';
export const reactNativeWebV53Version = '~0.20.0';
export const reactTestRendererV53Version = '^19.0.0';
export const expoRouterV53Version = '~5.1.11';
export const expoLinkingV53Version = '~7.1.7';
export const expoConstantsV53Version = '~17.1.8';
export const reactNativeScreensV53Version = '~4.11.1';
export const reactNativeSafeAreaContextV53Version = '5.4.0';

// Default exports point to v58 (latest)
export const expoVersion = expoV58Version;
export const expoSplashScreenVersion = expoV58SplashScreenVersion;
export const expoStatusBarVersion = expoV58StatusBarVersion;
export const expoSystemUiVersion = expoV58SystemUiVersion;
export const expoCliVersion = expoV58CliVersion;
export const babelPresetExpoVersion = babelPresetExpoV58Version;
export const expoMetroConfigVersion = expoV58MetroConfigVersion;
export const expoMetroRuntimeVersion = expoV58MetroRuntimeVersion;
export const jestExpoVersion = jestExpoV58Version;
export const reactVersion = reactV58Version;
export const reactDomVersion = reactDomV58Version;
export const typesReactVersion = typesReactV58Version;
export const reactNativeVersion = reactNativeV58Version;
export const metroVersion = metroV58Version;
export const reactNativeWebVersion = reactNativeWebV58Version;
export const expoRouterVersion = expoRouterV58Version;
export const expoLinkingVersion = expoLinkingV58Version;
export const expoConstantsVersion = expoConstantsV58Version;
export const reactNativeScreensVersion = reactNativeScreensV58Version;
export const reactNativeSafeAreaContextVersion =
  reactNativeSafeAreaContextV58Version;

// Shared versions (version-independent)
export const reactNativeSvgTransformerVersion = '~1.5.1';
export const reactNativeSvgVersion = '15.12.1';
export const testingLibraryReactNativeVersion = '~13.2.0';
export const babelRuntimeVersion = '~7.27.6';
// jest-expo's preset maps `react-native-vector-icons` to `@expo/vector-icons`,
// so it must be installed for the Jest preset to resolve.
export const expoVectorIconsVersion = '~15.1.0';
