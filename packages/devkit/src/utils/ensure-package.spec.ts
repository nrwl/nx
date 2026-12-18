import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Recomputed inside the factory because `vi.mock` is hoisted above any
// module-scope const it would otherwise close over.
const fixtureRoot = join(tmpdir(), `nx-ensure-package-${process.pid}`);

vi.mock('nx/src/devkit-exports/common', async () => ({
  ...(await vi.importActual<any>('nx/src/devkit-exports/common')),
  workspaceRoot: require('path').join(
    require('os').tmpdir(),
    `nx-ensure-package-${process.pid}`
  ),
}));

vi.mock('nx/src/devkit-internals/installed-packages', async () => ({
  ...(await vi.importActual<any>('nx/src/devkit-internals/installed-packages')),
  installPackageToTmp: vi.fn(() => {
    throw new Error('installPackageToTmp should not have been reached');
  }),
}));

// The shared vitest setup stubs ensurePackage at its source path.
vi.unmock('./ensure-package');

import { ensurePackage } from './ensure-package';

describe('ensurePackage resolution', () => {
  beforeAll(() => {
    const packageDir = join(
      fixtureRoot,
      'node_modules',
      'ensure-package-fixture'
    );
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      join(packageDir, 'package.json'),
      JSON.stringify({
        name: 'ensure-package-fixture',
        version: '1.0.0',
        main: 'index.js',
      })
    );
    writeFileSync(
      join(packageDir, 'index.js'),
      `module.exports = { resolvedFrom: 'workspace' };`
    );
  });

  afterAll(() => {
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  it('should resolve a package installed in the workspace but not next to @nx/devkit', () => {
    expect(ensurePackage('ensure-package-fixture', '1.0.0')).toEqual({
      resolvedFrom: 'workspace',
    });
  });

  it('should still resolve packages that are only next to @nx/devkit', () => {
    expect(ensurePackage('@nx/devkit', '>=15.0.0')).toEqual(
      require('@nx/devkit')
    );
  });
});
