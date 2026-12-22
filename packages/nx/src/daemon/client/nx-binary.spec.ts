import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { findNxBinary } from './nx-binary';

describe('findNxBinary', () => {
  const { platform, arch } = process;
  let temp: string;
  let root: string;
  let nativeDirectory: string;
  let cacheDirectory: string;

  beforeEach(() => {
    temp = realpathSync(mkdtempSync(join(tmpdir(), 'nx-binary-')));
    root = join(temp, 'workspace');
    nativeDirectory = join(root, 'node_modules/nx/dist/src/native');
    mkdirSync(nativeDirectory, { recursive: true });
    cacheDirectory = join(temp, 'cache');
    vi.stubEnv('NX_NATIVE_FILE_CACHE_DIRECTORY', cacheDirectory);
  });

  afterEach(() => {
    setPlatform(platform, arch);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(temp, { recursive: true, force: true });
  });

  function setPlatform(platform: string, arch: string) {
    Object.defineProperty(process, 'platform', { value: platform });
    Object.defineProperty(process, 'arch', { value: arch });
  }

  function addFile(path: string, dir = root): string {
    const file = join(dir, 'node_modules', path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, path);
    return file;
  }

  it.each([
    ['darwin', 'arm64', '@nx/nx-darwin-arm64/nx'],
    ['darwin', 'x64', '@nx/nx-darwin-x64/nx'],
    ['freebsd', 'x64', '@nx/nx-freebsd-x64/nx'],
    ['linux', 'arm', '@nx/nx-linux-arm-gnueabihf/nx'],
    ['linux', 'arm64', '@nx/nx-linux-arm64-gnu/nx'],
    ['linux', 'arm64', '@nx/nx-linux-arm64-musl/nx'],
    ['linux', 'x64', '@nx/nx-linux-x64-gnu/nx'],
    ['linux', 'x64', '@nx/nx-linux-x64-musl/nx'],
  ])('finds the %s %s binary in %s', (platform, arch, path) => {
    const binary = addFile(path);
    setPlatform(platform, arch);
    expect(findNxBinary(nativeDirectory, root)).toBe(binary);
  });

  it('prefers the binary beside the binding', () => {
    setPlatform('darwin', 'arm64');
    addFile('@nx/nx-darwin-arm64/nx');
    const local = addFile('nx/dist/src/native/nx');
    expect(findNxBinary(nativeDirectory, root)).toBe(local);
  });

  it('prefers the static musl binary when both Linux packages are installed', () => {
    setPlatform('linux', 'x64');
    addFile('@nx/nx-linux-x64-gnu/nx');
    const musl = addFile('@nx/nx-linux-x64-musl/nx');
    expect(findNxBinary(nativeDirectory, root)).toBe(musl);
  });

  it('finds nothing when the platform package has no binary', () => {
    setPlatform('darwin', 'arm64');
    addFile('@nx/nx-darwin-arm64/package.json');
    expect(findNxBinary(nativeDirectory, root)).toBeUndefined();
  });

  it('ignores a binary planted above the workspace', () => {
    setPlatform('linux', 'x64');
    addFile('@nx/nx-linux-x64-musl/nx', temp);
    expect(findNxBinary(nativeDirectory, root)).toBeUndefined();

    const gnu = addFile('@nx/nx-linux-x64-gnu/nx');
    expect(findNxBinary(nativeDirectory, root)).toBe(gnu);
  });

  describe('on Windows', () => {
    it.each([
      ['arm64', '@nx/nx-win32-arm64-msvc/nx.exe'],
      ['x64', '@nx/nx-win32-x64-msvc/nx.exe'],
      ['x64', 'nx/dist/src/native/nx.exe'],
    ])('runs a copy of the %s binary in %s', (arch, path) => {
      addFile(path);
      setPlatform('win32', arch);

      const copy = findNxBinary(nativeDirectory, root);

      expect(dirname(copy)).toBe(cacheDirectory);
      expect(copy).toMatch(/nx\.exe$/);
      expect(readFileSync(copy, 'utf8')).toBe(path);
      expect(findNxBinary(nativeDirectory, root)).toBe(copy);
      expect(readdirSync(cacheDirectory)).toHaveLength(1);
    });

    it('replaces the copy when the binary changes', () => {
      const binary = addFile('@nx/nx-win32-x64-msvc/nx.exe');
      setPlatform('win32', 'x64');
      const before = findNxBinary(nativeDirectory, root);
      writeFileSync(binary, 'a newer binary');

      const after = findNxBinary(nativeDirectory, root);

      expect(after).not.toBe(before);
      expect(readFileSync(after, 'utf8')).toBe('a newer binary');
      expect(readdirSync(cacheDirectory)).toHaveLength(1);
    });

    it('runs the binary in place without a usable cache directory', () => {
      const binary = addFile('@nx/nx-win32-x64-msvc/nx.exe');
      setPlatform('win32', 'x64');
      writeFileSync(cacheDirectory, 'not a directory');
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      expect(findNxBinary(nativeDirectory, root)).toBe(binary);
    });
  });
});
