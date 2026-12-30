# Expo SDK 58 Migration Instructions for LLM

## Overview

These instructions guide you through migrating an Nx workspace containing Expo projects to Expo SDK 58 (React Native 0.88, React 19.3). The usual starting points are Expo SDK 56 and SDK 57, and SDK 57 changes also apply when starting from 56. The package versions were already bumped by `nx migrate`. Your job is to fix the source and configuration that the upgrade breaks, then validate.

Out of scope: do not convert apps to Expo Router, do not restructure the generated app template, and do not change Nx project configuration beyond what a step below asks for.

## Pre-Migration Checklist

Confirm both conditions before changing anything. If either fails, make no changes and stop.

1. The workspace root `package.json` declares `expo` at `58.x` (for example `~58.1.1`).
2. At least one project uses Expo: an `app.json` or `app.config.{js,ts}` that configures `expo`, next to a `package.json` or `project.json`. Find them with:

   ```bash
   nx show projects --with-target start
   ```

Then record, for each Expo project:

- the app root, and whether it has committed `android/` or `ios/` folders
- `metro.config.{js,ts}`, `babel.config.{js,ts}` or `.babelrc.js`, `jest.config.{ts,js}`, and `tsconfig*.json` files
- whether it uses `expo-router`

## Target Versions (Expo SDK 58)

`nx migrate` aligns these in the root `package.json`. Reconcile any app-level `package.json` that pins its own versions:

- `expo`: `~58.1.1`
- `@expo/cli`: `~58.1.23`
- `react`, `react-dom`, `react-test-renderer`: `19.3.0`
- `@types/react`: `~19.3.0`
- `react-native`: `0.88.1`
- `react-native-web`: `~0.21.4`
- `@expo/metro`: `~58.1.0`
- `@expo/metro-runtime`: `~58.0.18`
- `babel-preset-expo`: `~58.0.28`
- `jest-expo`: `~58.0.16`
- `expo-splash-screen`: `~58.0.15`
- `expo-status-bar`: `~58.0.5`
- `expo-system-ui`: `~58.0.7`
- `react-native-svg`: `15.16.0`

Other Expo modules the apps use (`expo-router`, `react-native-reanimated`, `react-native-worklets`, `expo-image`, and so on) are not bumped by Nx. Run this in each Expo app directory to align them with SDK 58:

```bash
npx expo install --fix
```

Then move any version it changed in the app `package.json` back to the workspace root `package.json` if the workspace keeps dependencies at the root.

## Step 1: Node.js version

React Native 0.88 and Expo SDK 58 declare `node: ^22.13.0 || ^24.3.0 || >=26.0.0`. Odd-numbered releases (23, 25) are not supported.

- [ ] Check `.nvmrc`, `.node-version`, `engines.node` in `package.json`, `volta`, and CI configuration (`.github/workflows/*`, `.circleci/config.yml`, `eas.json` `node` fields)
- [ ] Raise any value below `22.13.0` or on an odd major to a supported line

## Step 2: React Native 0.88 TypeScript deep imports

React Native 0.88 types resolve through its `exports` map. Imports from `react-native/Libraries/*` no longer type-check unless the `react-native-legacy-deep-imports` condition is enabled.

- [ ] Search for deep imports: `react-native/Libraries/`
- [ ] Replace each with the public root export when one exists

**Before:**

```ts
import type { ViewStyle } from 'react-native/Libraries/StyleSheet/StyleSheetTypes';
```

**After:**

```ts
import type { ViewStyle } from 'react-native';
```

- [ ] If a deep import has no public replacement (often inside a dependency you do not control), add the opt-out condition to that project's tsconfig instead and note it for the user. This condition is temporary upstream.

```json
{
  "compilerOptions": {
    "customConditions": ["react-native-legacy-deep-imports"]
  }
}
```

If the tsconfig already has `customConditions` (Nx TS solution setups often add a workspace condition), append to the existing array rather than replacing it.

## Step 3: APIs removed in React Native 0.88

Search the Expo projects and the libraries they import for each item and fix every usage:

- [ ] `InteractionManager`: now throws on access. Replace `InteractionManager.runAfterInteractions(cb)` with `requestIdleCallback(cb)` or `setTimeout(cb, 0)`, matching the original intent.
- [ ] `StatusBar` `backgroundColor`, `translucent`, and `networkActivityIndicatorVisible` props: removed. Edge-to-edge is the Android default, so delete these props. Use `expo-status-bar` `style` for light or dark content.
- [ ] `Modal` `animated` prop: removed. Use `animationType` (`'none' | 'slide' | 'fade'`).
- [ ] `ImageBackground`: deprecated, not removed. Leave it unless the user asks you to replace it.

**Before:**

```tsx
<StatusBar backgroundColor="#000" translucent barStyle="light-content" />
<Modal animated visible={open}>...</Modal>
```

**After:**

```tsx
<StatusBar barStyle="light-content" />
<Modal animationType="slide" visible={open}>...</Modal>
```

## Step 4: `expo prebuild` recreates native folders (SDK 57+)

Since SDK 57, `expo prebuild` deletes and regenerates `android/` and `ios/` by default. The inferred Nx `prebuild` target runs `expo prebuild`, so `nx prebuild <app>` now does the same.

- [ ] For each app with committed `android/` or `ios/` folders that contain hand edits (custom native code, edited `AndroidManifest.xml`, `Podfile`, or `Info.plist` not produced by a config plugin), tell the user. Recommend moving those edits into config plugins, or running prebuild with `--no-clean`:

  ```bash
  nx prebuild <app> -- --no-clean
  ```

- [ ] Do not run `nx prebuild` yourself on such an app during this migration.

## Step 5: Expo Router projects only

Skip this step for apps that do not depend on `expo-router`.

- [ ] Follow the upstream guide for API moves and removals under `expo-router/react-navigation`: https://docs.expo.dev/router/migrate/sdk-57-to-58/
- [ ] Replace `withLayoutContext` with `integrateWithRouter`
- [ ] SDK 58 defaults `web.output` to `"server"` when it is not set. If the app is deployed as static files, set `"web": { "output": "static" }` in `app.json` explicitly

## Step 6: Other behavior changes to report, not fix

Mention these to the user if they apply. Change nothing for them:

- Android release builds now enable R8 minification by default (`android.enableMinifyInReleaseBuilds`). Apps using reflection-heavy libraries may need ProGuard keep rules.
- iOS prebuild now generates the scene-based lifecycle (`SceneDelegate`). Custom `AppDelegate` window code may need to move. See https://expo.fyi/ios-scene-lifecycle
- `expo start --tunnel` now requires `expo login`. `--tunnel ngrok` keeps the old tunnel.
- The Expo CLI now sets `NODE_ENV` per command and overrides values set elsewhere.

## Post-Migration Validation

1. Run `npx expo-doctor@latest` in each Expo app directory and fix the dependency mismatches it reports.
2. Run `npx nx run-many -t typecheck,lint,test -p <expo projects and libraries they use>`.
3. Fix failures caused by this migration and re-run until green.
4. Bundle each app to confirm Metro resolves: `npx nx export <app>`.
5. Ask the user to run the app on a device or simulator. Native builds cannot be validated from the workspace alone.

## Nx-Specific Notes

- `@nx/expo` resolves Metro through `@expo/metro`, which must stay a direct dependency so pnpm can resolve it. Do not add the standalone `metro`, `metro-config`, or `metro-resolver` packages back, and do not install `@expo/metro-config` directly (`expo-doctor` flags it).
- `withNxMetro` in `metro.config.js` needs no change for SDK 58.
- Libraries generated with `@nx/expo:library` declare `react` and `react-native` peer dependencies. Update those ranges in publishable libraries to `19.3.0` and `0.88.1`, or to wider ranges the library supports.
