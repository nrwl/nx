import { updateJson } from 'nx/src/devkit-exports';
import { createTreeWithEmptyWorkspace } from '../../testing';
import {
  getDeclaredPackageVersion,
  getInstalledPackageVersion,
  getInstalledPackageVersionFromGraph,
} from './installed-version';

describe('getDeclaredPackageVersion', () => {
  it('returns the cleaned version for a declared range', () => {
    const tree = createTreeWithEmptyWorkspace();
    updateJson(tree, 'package.json', (json) => ({
      ...json,
      dependencies: { 'some-pkg': '^1.5.2' },
    }));

    expect(getDeclaredPackageVersion(tree, 'some-pkg')).toBe('1.5.2');
  });

  it('returns null when the package is not declared and no fallback is provided', () => {
    const tree = createTreeWithEmptyWorkspace();
    expect(getDeclaredPackageVersion(tree, 'some-pkg')).toBeNull();
  });

  it('falls back to the cleaned `latestKnownVersion` when the package is not declared', () => {
    const tree = createTreeWithEmptyWorkspace();
    expect(getDeclaredPackageVersion(tree, 'some-pkg', '^2.3.4')).toBe('2.3.4');
  });

  it('resolves `latest` to the cleaned `latestKnownVersion`', () => {
    const tree = createTreeWithEmptyWorkspace();
    updateJson(tree, 'package.json', (json) => ({
      ...json,
      dependencies: { 'some-pkg': 'latest' },
    }));

    expect(getDeclaredPackageVersion(tree, 'some-pkg', '^2.3.4')).toBe('2.3.4');
  });

  it('resolves `next` to the cleaned `latestKnownVersion`', () => {
    const tree = createTreeWithEmptyWorkspace();
    updateJson(tree, 'package.json', (json) => ({
      ...json,
      dependencies: { 'some-pkg': 'next' },
    }));

    expect(getDeclaredPackageVersion(tree, 'some-pkg', '^2.3.4')).toBe('2.3.4');
  });

  it('returns null for `latest` when no `latestKnownVersion` is provided', () => {
    const tree = createTreeWithEmptyWorkspace();
    updateJson(tree, 'package.json', (json) => ({
      ...json,
      dependencies: { 'some-pkg': 'latest' },
    }));

    expect(getDeclaredPackageVersion(tree, 'some-pkg')).toBeNull();
  });

  it('returns null when the declared range cannot be normalized', () => {
    const tree = createTreeWithEmptyWorkspace();
    updateJson(tree, 'package.json', (json) => ({
      ...json,
      dependencies: { 'some-pkg': 'workspace:*' },
    }));

    expect(getDeclaredPackageVersion(tree, 'some-pkg')).toBeNull();
  });
});

describe('getInstalledPackageVersion', () => {
  it('returns null for an unresolvable package', () => {
    expect(
      getInstalledPackageVersion('some-pkg-that-cannot-possibly-exist-xyz')
    ).toBeNull();
  });

  it('returns the concrete installed version for a resolvable package', () => {
    // The default require paths start at the unit-test workspace root, a
    // scratch dir outside the repo with no node_modules.
    expect(getInstalledPackageVersion('semver', [__dirname])).toMatch(
      /^\d+\.\d+\.\d+/
    );
  });
});

describe('getInstalledPackageVersionFromGraph', () => {
  const installedSemver = getInstalledPackageVersion('semver', [__dirname]);
  const semverNode = (version: string, name = `npm:semver@${version}`) => ({
    [name]: {
      type: 'npm' as const,
      name,
      data: { version, packageName: 'semver', hash: '' },
    },
  });

  it('returns the version of the copy installed at the root when the package has only versioned nodes', () => {
    expect(
      getInstalledPackageVersionFromGraph(
        {
          nodes: {},
          dependencies: {},
          externalNodes: {
            ...semverNode('0.0.1'),
            ...semverNode(installedSemver!),
          },
        },
        'semver',
        __dirname
      )
    ).toBe(installedSemver);
  });

  it('returns null when the graph has no node for the installed copy', () => {
    expect(
      getInstalledPackageVersionFromGraph(
        { nodes: {}, dependencies: {}, externalNodes: semverNode('0.0.1') },
        'semver',
        __dirname
      )
    ).toBeNull();
  });
});
