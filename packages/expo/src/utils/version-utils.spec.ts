import { Tree } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import {
  getInstalledExpoVersion,
  isExpoV53,
  getExpoDependenciesVersionsToInstall,
} from './version-utils';

// Mock the project graph
vi.mock('@nx/devkit', async () => ({
  ...(await vi.importActual<any>('@nx/devkit')),
  createProjectGraphAsync: vi.fn().mockResolvedValue({
    externalNodes: {},
  }),
}));

describe('version-utils', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  describe('getInstalledExpoVersion', () => {
    it('should return null when expo is not installed', () => {
      const version = getInstalledExpoVersion(tree);
      expect(version).toBeNull();
    });

    it('should return version when expo is installed in dependencies', () => {
      tree.write(
        'package.json',
        JSON.stringify({
          dependencies: { expo: '~53.0.10' },
        })
      );
      const version = getInstalledExpoVersion(tree);
      expect(version).toBe('53.0.10');
    });

    it('should return version when expo is installed in devDependencies', () => {
      tree.write(
        'package.json',
        JSON.stringify({
          devDependencies: { expo: '~54.0.0' },
        })
      );
      const version = getInstalledExpoVersion(tree);
      expect(version).toBe('54.0.0');
    });

    it('should handle caret versions', () => {
      tree.write(
        'package.json',
        JSON.stringify({
          dependencies: { expo: '^54.0.0' },
        })
      );
      const version = getInstalledExpoVersion(tree);
      expect(version).toBe('54.0.0');
    });

    it('should return null for latest tag', () => {
      tree.write(
        'package.json',
        JSON.stringify({
          dependencies: { expo: 'latest' },
        })
      );
      const version = getInstalledExpoVersion(tree);
      expect(version).toBeNull();
    });

    it('should return null for beta tag', () => {
      tree.write(
        'package.json',
        JSON.stringify({
          dependencies: { expo: 'beta' },
        })
      );
      const version = getInstalledExpoVersion(tree);
      expect(version).toBeNull();
    });
  });

  describe('isExpoV53', () => {
    it('should return false when expo is not installed', async () => {
      const result = await isExpoV53(tree);
      expect(result).toBe(false);
    });

    it('should return true for v53', async () => {
      tree.write(
        'package.json',
        JSON.stringify({
          dependencies: { expo: '~53.0.10' },
        })
      );
      const result = await isExpoV53(tree);
      expect(result).toBe(true);
    });

    it('should return false for v54', async () => {
      tree.write(
        'package.json',
        JSON.stringify({
          dependencies: { expo: '~54.0.0' },
        })
      );
      const result = await isExpoV53(tree);
      expect(result).toBe(false);
    });
  });

  describe('getExpoDependenciesVersionsToInstall', () => {
    it('should return v58 versions for fresh workspace', async () => {
      const versions = await getExpoDependenciesVersionsToInstall(tree);
      expect(versions.expo).toContain('58');
      expect(versions.reactNative).toContain('0.88');
      expect(versions.react).toContain('19.3');
      expect(versions.expoMetro).toContain('58');
    });

    it('should return v53 versions when v53 is installed', async () => {
      tree.write(
        'package.json',
        JSON.stringify({
          dependencies: { expo: '~53.0.10' },
        })
      );
      const versions = await getExpoDependenciesVersionsToInstall(tree);
      expect(versions.expo).toContain('53');
      expect(versions.reactNative).toContain('0.79');
      expect(versions.react).toContain('19.0');
    });

    it('should return v54 versions when v54 is installed', async () => {
      tree.write(
        'package.json',
        JSON.stringify({
          dependencies: { expo: '~54.0.0' },
        })
      );
      const versions = await getExpoDependenciesVersionsToInstall(tree);
      expect(versions.expo).toContain('54');
      expect(versions.reactNative).toContain('0.81');
    });

    it('should return v55 versions when v55 is installed', async () => {
      tree.write(
        'package.json',
        JSON.stringify({
          dependencies: { expo: '~55.0.26' },
        })
      );
      const versions = await getExpoDependenciesVersionsToInstall(tree);
      expect(versions.expo).toContain('55');
      expect(versions.reactNative).toContain('0.83');
      expect(versions.react).toContain('19.2');
    });

    it('should return v56 versions when v56 is installed', async () => {
      tree.write(
        'package.json',
        JSON.stringify({
          dependencies: { expo: '~56.0.0' },
        })
      );
      const versions = await getExpoDependenciesVersionsToInstall(tree);
      expect(versions.expo).toContain('56');
      expect(versions.reactNative).toContain('0.85');
      expect(versions.react).toContain('19.2');
    });

    it('should return v57 versions when v57 is installed', async () => {
      tree.write(
        'package.json',
        JSON.stringify({
          dependencies: { expo: '~57.0.17' },
        })
      );
      const versions = await getExpoDependenciesVersionsToInstall(tree);
      expect(versions.expo).toContain('57');
      expect(versions.reactNative).toContain('0.86');
      expect(versions.react).toContain('19.2');
      // SDK 57 still ships @expo/metro 56.x
      expect(versions.expoMetro).toContain('56');
    });

    it('should return v58 versions when v58 is installed', async () => {
      tree.write(
        'package.json',
        JSON.stringify({
          dependencies: { expo: '~58.0.0' },
        })
      );
      const versions = await getExpoDependenciesVersionsToInstall(tree);
      expect(versions.expo).toContain('58');
      expect(versions.reactNative).toContain('0.88');
      expect(versions.react).toContain('19.3');
    });

    it('should route an unknown newer major to the latest (v58) lane', async () => {
      tree.write(
        'package.json',
        JSON.stringify({
          dependencies: { expo: '~59.0.0' },
        })
      );
      const versions = await getExpoDependenciesVersionsToInstall(tree);
      expect(versions.expo).toContain('58');
    });

    it('should include shared versions regardless of expo version', async () => {
      const versions = await getExpoDependenciesVersionsToInstall(tree);
      expect(versions.reactNativeSvgTransformer).toBeDefined();
      expect(versions.reactNativeSvg).toBeDefined();
      expect(versions.testingLibraryReactNative).toBeDefined();
      expect(versions.babelRuntime).toBeDefined();
    });
  });
});
