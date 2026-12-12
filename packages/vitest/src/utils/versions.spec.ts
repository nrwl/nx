import { updateJson, type Tree } from '@nx/devkit/generators';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { vitestCoverageV8Version, versions, vitestVersion } from './versions';

describe('versions', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  function setDevDependency(name: string, version: string): void {
    updateJson(tree, 'package.json', (json) => {
      json.devDependencies ??= {};
      json.devDependencies[name] = version;
      return json;
    });
  }

  it('should default to the latest versions when nothing is installed', () => {
    expect(versions(tree)).toEqual({
      vitestVersion,
      vitestCoverageV8Version,
      vitestCoverageIstanbulVersion: expect.any(String),
    });
  });

  it('should keep an installed vitest 3 workspace on vitest 3', () => {
    setDevDependency('vitest', '^3.2.0');

    expect(versions(tree).vitestVersion).toBe('^3.0.0');
    expect(versions(tree).vitestCoverageV8Version).toBe('^3.0.5');
  });

  it('should keep an installed vitest 4 workspace on vitest 4', () => {
    setDevDependency('vitest', '~4.1.0');

    expect(versions(tree).vitestVersion).toBe('^4.0.0');
    expect(versions(tree).vitestCoverageV8Version).toBe('^4.0.0');
  });

  it('should use the latest versions when the installed vitest is already 5', () => {
    setDevDependency('vitest', '~5.0.1');

    expect(versions(tree).vitestVersion).toBe(vitestVersion);
  });

  // Vitest 5 declares `vite: ^6.4.0 || ^7.0.0 || ^8.0.0`, vitest 4 declares
  // `^6.0.0 || ^7.0.0 || ^8.0.0`, and vitest 3 declares no vite peer at all.
  it.each(['^6.0.0', '~6.3.1'])(
    'should fall back to vitest 4 when vite %s is too old for vitest 5',
    (viteRange) => {
      setDevDependency('vite', viteRange);

      expect(versions(tree).vitestVersion).toBe('^4.0.0');
      expect(versions(tree).vitestCoverageV8Version).toBe('^4.0.0');
    }
  );

  it('should fall back to vitest 3 when vite 5 is too old for vitest 4', () => {
    setDevDependency('vite', '^5.0.0');

    expect(versions(tree).vitestVersion).toBe('^3.0.0');
    expect(versions(tree).vitestCoverageV8Version).toBe('^3.0.5');
  });

  it('should cap at vitest 4 when analog is installed, which has no v5 peer', () => {
    setDevDependency('vite', '^8.0.0');
    setDevDependency('@analogjs/vitest-angular', '~2.7.2');

    expect(versions(tree).vitestVersion).toBe('^4.0.0');
  });

  it('should cap the coverage provider alongside vitest', () => {
    setDevDependency('vite', '^8.0.0');
    setDevDependency('@analogjs/vitest-angular', '~2.6.4');

    expect(versions(tree).vitestCoverageV8Version).toBe('^4.0.0');
  });

  it('should honor a vite range that is not in package.json yet', () => {
    expect(versions(tree, { viteRange: '^5.0.0' }).vitestVersion).toBe(
      '^3.0.0'
    );
    expect(versions(tree, { viteRange: '^8.0.0' }).vitestVersion).toBe(
      vitestVersion
    );
  });

  // The caller's range is derived from a major, so it drops the minor that
  // decides vitest 4 vs 5. package.json has the real answer.
  it('should prefer the declared vite range over the caller hint', () => {
    setDevDependency('vite', '^6.9.0');

    expect(versions(tree, { viteRange: '^6.0.0' }).vitestVersion).toBe(
      vitestVersion
    );
  });

  it('should cap at vitest 4 when @angular/build is installed', () => {
    setDevDependency('vite', '^8.0.0');
    setDevDependency('@angular/build', '^22.1.2');

    expect(versions(tree).vitestVersion).toBe('^4.0.0');
  });

  // Vitest 4 needs vite >= 6, so the peer cap has to intersect the floor rather
  // than short-circuit to 4.
  it('should intersect the peer cap with the vite floor', () => {
    setDevDependency('vite', '^5.0.0');
    setDevDependency('@angular/build', '^22.1.2');

    expect(versions(tree).vitestVersion).toBe('^3.0.0');
  });

  it('should refuse an installed vitest the workspace peers cannot take', () => {
    setDevDependency('vite', '^8.0.0');
    setDevDependency('vitest', '~5.0.1');
    setDevDependency('@angular/build', '^22.1.2');

    expect(() => versions(tree)).toThrow(/not compatible with this workspace/);
  });

  // @angular/build 22.2.0 and analog 2.8.0 widened their vitest peer to
  // `^4.0.0 || ^5.0.0`.
  it('should allow vitest 5 when @angular/build and analog peer it', () => {
    setDevDependency('vite', '^8.0.0');
    setDevDependency('@angular/build', '~22.2.2');
    setDevDependency('@analogjs/vitest-angular', '~2.8.0');

    expect(versions(tree).vitestVersion).toBe(vitestVersion);
  });

  it('should accept an installed vitest 5 when @angular/build and analog peer it', () => {
    setDevDependency('vite', '^8.0.0');
    setDevDependency('vitest', '5.0.3');
    setDevDependency('@angular/build', '22.2.2');
    setDevDependency('@analogjs/vitest-angular', '2.8.0');

    expect(versions(tree).vitestVersion).toBe(vitestVersion);
  });

  it('should cap at vitest 4 when any vitest peer does not take vitest 5', () => {
    setDevDependency('vite', '^8.0.0');
    setDevDependency('vitest', '~5.0.1');
    setDevDependency('@angular/build', '~22.2.2');
    setDevDependency('@analogjs/vitest-angular', '~2.7.2');

    expect(() => versions(tree)).toThrow(/Pin vitest to \^4\.0\.0 first/);
  });

  it('should prefer the vitest peer range of the installed package', () => {
    setDevDependency('vite', '^8.0.0');
    setDevDependency('@angular/build', '^22.1.0');
    tree.write(
      'node_modules/@angular/build/package.json',
      JSON.stringify({
        name: '@angular/build',
        version: '22.2.2',
        peerDependencies: { vitest: '^4.0.8 || ^5.0.0' },
      })
    );

    expect(versions(tree).vitestVersion).toBe(vitestVersion);
  });

  it('should cap at the installed package peer range over the declared version', () => {
    setDevDependency('vite', '^8.0.0');
    setDevDependency('@analogjs/vitest-angular', 'latest');
    tree.write(
      'node_modules/@analogjs/vitest-angular/package.json',
      JSON.stringify({
        name: '@analogjs/vitest-angular',
        version: '2.7.2',
        peerDependencies: { vitest: '^1.3.1 || ^2.0.0 || ^3.0.0 || ^4.0.0' },
      })
    );

    expect(versions(tree).vitestVersion).toBe('^4.0.0');
  });

  it('should cap at vitest 4 when the vitest peer version cannot be resolved', () => {
    setDevDependency('vite', '^8.0.0');
    setDevDependency('@angular/build', 'latest');

    expect(versions(tree).vitestVersion).toBe('^4.0.0');
  });

  it.each(['^6.4.0', '^7.0.0', '^8.0.0'])(
    'should use the latest versions when vite %s supports vitest 5',
    (viteRange) => {
      setDevDependency('vite', viteRange);

      expect(versions(tree).vitestVersion).toBe(vitestVersion);
    }
  );

  it('should let an installed vitest version win over the vite fallback', () => {
    setDevDependency('vite', '^6.0.0');
    setDevDependency('vitest', '^3.2.0');

    expect(versions(tree).vitestVersion).toBe('^3.0.0');
  });
});
