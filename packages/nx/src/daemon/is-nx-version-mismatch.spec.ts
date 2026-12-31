import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({ path: null as string | null }));

vi.mock('../utils/installed-nx-version', () => ({
  resolveInstalledNxPackageJson: () => state.path,
}));
vi.mock('../utils/versions', () => ({ nxVersion: '1.0.0' }));

import * as fileutils from '../utils/fileutils';
import { isNxVersionMismatch } from './is-nx-version-mismatch';

describe('isNxVersionMismatch', () => {
  let dir: string;
  let packageJson: string;
  let seconds = 1_000_000;

  function install(version: string, path = packageJson) {
    writeFileSync(path, JSON.stringify({ version }));
    // A distinct mtime per write, whatever the filesystem's clock resolution.
    seconds += 10;
    utimesSync(path, seconds, seconds);
    state.path = path;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nx-version-mismatch-'));
    packageJson = join(dir, 'package.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('compares the installed version with the running one', () => {
    install('1.0.0');
    expect(isNxVersionMismatch()).toBe(false);

    install('2.0.0');
    expect(isNxVersionMismatch()).toBe(true);
  });

  it('reads an unchanged package.json once', () => {
    install('1.0.0');
    const read = vi.spyOn(fileutils, 'readJsonFile');

    isNxVersionMismatch();
    isNxVersionMismatch();
    isNxVersionMismatch();

    expect(read).toHaveBeenCalledTimes(1);
  });

  it('notices nx resolving to another install', () => {
    install('1.0.0');
    expect(isNxVersionMismatch()).toBe(false);

    install('2.0.0', join(dir, 'other.json'));
    expect(isNxVersionMismatch()).toBe(true);
  });

  it('reports a mismatch when nx is no longer installed', () => {
    install('1.0.0');
    expect(isNxVersionMismatch()).toBe(false);

    rmSync(packageJson);
    expect(isNxVersionMismatch()).toBe(true);

    state.path = null;
    expect(isNxVersionMismatch()).toBe(true);
  });
});
