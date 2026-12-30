import { isAbsolute } from 'node:path';

/**
 * `NX_HOME_TMP_DIR` is resolved once at module scope, so each case re-imports
 * the module with `node:os` staged rather than mutating anything afterwards.
 */
async function loadHomeTmpDir(
  homedir: () => string
): Promise<string | undefined> {
  vi.resetModules();
  vi.doMock('node:os', async () => ({
    ...require('node:os'),
    homedir,
  }));
  return (await import('./nx-tmp-dir')).NX_HOME_TMP_DIR;
}

describe('NX_HOME_TMP_DIR', () => {
  afterEach(() => {
    vi.doUnmock('node:os');
  });

  it('sits beneath the home directory when there is one', async () => {
    const dir = await loadHomeTmpDir(() => '/home/ada');

    expect(dir).toEqual('/home/ada/.nx');
    expect(isAbsolute(dir!)).toBe(true);
  });

  // A rootless container running as an arbitrary uid has neither $HOME nor a
  // passwd entry. `join('', '.nx')` is the *relative* path `.nx`, which would
  // put sockets in the working directory and point removeSocketDir's recursive
  // delete at it.
  it.each([
    ['an empty string', () => ''],
    ['a relative path', () => 'not/absolute'],
  ])(
    'is undefined when the home directory resolves to %s',
    async (_label: string, homedir: () => string) => {
      expect(await loadHomeTmpDir(homedir)).toBeUndefined();
    }
  );

  it('is undefined rather than throwing when there is no home directory', async () => {
    // The native binding loader imports this module, so a throw at module scope
    // would take out startup rather than one location.
    expect(
      await loadHomeTmpDir(() => {
        throw Object.assign(new Error('uv_os_homedir'), { code: 'ENOENT' });
      })
    ).toBeUndefined();
  });
});

describe.skipIf(process.platform === 'win32')(
  'homeDirIsDistinctFromSharedTmp',
  () => {
    async function load(home: string) {
      await loadHomeTmpDir(() => home);
      return (await import('./nx-tmp-dir')).homeDirIsDistinctFromSharedTmp();
    }

    afterEach(() => {
      vi.doUnmock('node:os');
    });

    it.each([
      ['the shared temp dir', '/tmp'],
      ['a directory under it', '/tmp/nx-home-spec-absent/user'],
      ['the shared .nx container', '/tmp/.nx/1000'],
    ])('refuses a home at %s', async (_label, home) => {
      expect(await load(home)).toBe(false);
    });

    it('accepts a home outside the shared temp dir', async () => {
      expect(await load(process.cwd())).toBe(true);
    });
  }
);

describe.skipIf(process.platform === 'win32')('isOutsideSharedTmp', () => {
  it.each([
    ['/tmp', false],
    ['/tmp/nx-home-spec-absent/nx', false],
    [process.cwd(), true],
  ])('reports %s as outside: %s', async (dir, outside) => {
    vi.resetModules();
    const { isOutsideSharedTmp } = await import('./nx-tmp-dir');

    expect(isOutsideSharedTmp(dir)).toBe(outside);
  });
});
