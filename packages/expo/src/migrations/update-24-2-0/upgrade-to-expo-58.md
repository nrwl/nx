#### Upgrade Expo SDK 56 or 57 to 58

Bumps Expo to SDK 58, which moves React Native to 0.88 and React to 19.3. Workspaces on SDK 56 or SDK 57 move straight to SDK 58. Read more in the [Expo SDK 57 changelog](https://expo.dev/changelog/sdk-57) and the [Expo SDK 58 changelog](https://expo.dev/changelog/sdk-58).

The paired AI instructions migration walks an agent through the source changes. The most common ones are:

- Node.js must be `^22.13.0`, `^24.3.0`, or `>=26.0.0`.
- Type imports from `react-native/Libraries/*` no longer resolve. Import from `react-native` instead, or opt out temporarily with the `react-native-legacy-deep-imports` custom condition.
- `InteractionManager`, the `Modal` `animated` prop, and the `StatusBar` `backgroundColor`, `translucent`, and `networkActivityIndicatorVisible` props were removed.
- Since SDK 57, `expo prebuild` (and the inferred `prebuild` target) deletes and recreates `android/` and `ios/`. Pass `--no-clean` to keep hand-edited native folders.

#### Examples

##### Before

```tsx title="apps/mobile/src/app/App.tsx"
import type { ViewStyle } from 'react-native/Libraries/StyleSheet/StyleSheetTypes';

<StatusBar backgroundColor="#000" translucent barStyle="light-content" />;
<Modal animated visible={open} />;
```

##### After

```tsx title="apps/mobile/src/app/App.tsx"
import type { ViewStyle } from 'react-native';

<StatusBar barStyle="light-content" />;
<Modal animationType="slide" visible={open} />;
```

Run `npx expo install --fix` and `npx expo-doctor@latest` in each app afterward to align Expo modules that Nx does not manage, such as `expo-router` and `react-native-reanimated`.
