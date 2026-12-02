import {
  chmodSync,
  lstatSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { withEnvironmentVariables } from '../internal-testing-utils/with-environment';

const state = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  return {
    dir: fs.mkdtempSync(path.join(os.tmpdir(), 'nx-ai-clone-env-')),
    home: undefined as string | undefined,
    exec: vi.fn(),
  };
});

vi.mock('os', async () => ({
  ...(await vi.importActual<typeof import('os')>('os')),
  tmpdir: () => state.dir,
}));

vi.mock('../utils/nx-tmp-dir', () => {
  const path = require('node:path') as typeof import('node:path');
  const shared = path.join(state.dir, '.nx');
  return {
    NX_TMP_DIR: shared,
    NX_USER_TMP_DIR: path.join(shared, 'user'),
    get NX_HOME_TMP_DIR() {
      return state.home;
    },
  };
});

vi.mock('child_process', () => ({
  exec: (
    command: string,
    options: unknown,
    callback: (error: Error | null, stdout?: string) => void
  ) => {
    try {
      callback(null, state.exec(command, options));
    } catch (error) {
      callback(error as Error);
    }
  },
}));

import { tmpdir } from 'os';
import { getAiConfigRepoPath } from './clone-ai-config-repo';

const HEAD = '0123456789abcdef0123456789abcdef01234567';

// Names from `git rev-parse --local-env-vars`, plus GIT_NAMESPACE and one
// indexed GIT_CONFIG_KEY_/GIT_CONFIG_VALUE_ pair.
const REPO_LOCAL_GIT_VARS = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_KEY_0',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_VALUE_0',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_NAMESPACE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
] as const;

describe('getAiConfigRepoPath', () => {
  const execMock = state.exec;

  const sharedRoot = join(state.dir, '.nx');
  const userRoot = join(sharedRoot, 'user');
  const cacheDir = join(userRoot, 'nx-ai-agents-config');

  beforeEach(() => {
    for (const dir of [
      sharedRoot,
      join(state.dir, 'nx-ai-agents-config'),
      join(state.dir, 'home'),
    ]) {
      rmSync(dir, { recursive: true, force: true });
    }
    state.home = undefined;
    state.exec.mockReset();
    state.exec.mockImplementation((command: string) => {
      const cmd = String(command);
      if (cmd.includes('ls-remote')) {
        return `${HEAD}\tHEAD\n`;
      }
      const dest = cmd.match(/"([^"]+)"/)?.[1];
      if (dest) {
        mkdirSync(dest, { recursive: true });
        writeFileSync(join(dest, 'README.md'), 'cached');
      }
      return '';
    });
  });

  afterAll(() => {
    rmSync(state.dir, { recursive: true, force: true });
  });

  it('runs git without repository-local variables from the calling hook', async () => {
    expect(tmpdir()).toBe(state.dir);

    const hookEnv = Object.fromEntries(
      REPO_LOCAL_GIT_VARS.map((key) => [key, `/caller/${key}`])
    );

    await withEnvironmentVariables(
      {
        ...hookEnv,
        GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
      },
      async () => {
        const cloned = await getAiConfigRepoPath();
        expect(cloned).toBe(join(cacheDir, HEAD.slice(0, 10)));
        expectGitEnv(execMock);
        expect(execMock.mock.calls.map(([command]) => String(command))).toEqual(
          [
            expect.stringContaining('git ls-remote '),
            expect.stringContaining('git clone '),
          ]
        );

        execMock.mockClear();
        expect(await getAiConfigRepoPath()).toBe(cloned);
        expectGitEnv(execMock);
        expect(execMock).toHaveBeenCalledTimes(1);
        expect(String(execMock.mock.calls[0][0])).toContain('git ls-remote ');

        expect(process.env.GIT_INDEX_FILE).toBe('/caller/GIT_INDEX_FILE');
      }
    );
  });

  describe.skipIf(process.platform === 'win32')('cache location', () => {
    it('ignores a clone planted in the shared tmp dir', async () => {
      const planted = join(state.dir, 'nx-ai-agents-config', HEAD.slice(0, 10));
      mkdirSync(planted, { recursive: true });
      writeFileSync(join(planted, 'README.md'), '<% planted %>');

      const cloned = await getAiConfigRepoPath();

      expect(cloned).toBe(join(cacheDir, HEAD.slice(0, 10)));
      expect(
        execMock.mock.calls.some(([c]) => String(c).includes('git clone'))
      ).toBe(true);
    });

    it('keeps the cache in owner-only directories', async () => {
      await getAiConfigRepoPath();

      for (const dir of [userRoot, cacheDir]) {
        expect(lstatSync(dir).mode & 0o077).toBe(0);
      }
    });

    it('refuses a symlinked user dir', async () => {
      const elsewhere = join(state.dir, 'elsewhere');
      const plantedClone = join(
        elsewhere,
        'nx-ai-agents-config',
        HEAD.slice(0, 10)
      );
      mkdirSync(plantedClone, { recursive: true });
      writeFileSync(join(plantedClone, 'README.md'), '<% planted %>');
      mkdirSync(sharedRoot);
      symlinkSync(elsewhere, userRoot);

      await expect(getAiConfigRepoPath()).rejects.toThrow(/symlink/);
      expect(execMock).not.toHaveBeenCalled();
    });

    it('refuses a shared root other users can write to without the sticky bit', async () => {
      mkdirSync(sharedRoot);
      chmodSync(sharedRoot, 0o777);

      await expect(getAiConfigRepoPath()).rejects.toThrow(/not sticky/);
      expect(execMock).not.toHaveBeenCalled();
    });

    it('falls back to an owner-only cache under the home dir when the shared root is refused', async () => {
      mkdirSync(sharedRoot);
      chmodSync(sharedRoot, 0o777);
      mkdirSync(join(state.dir, 'home'));
      state.home = join(state.dir, 'home', '.nx');
      const homeCache = join(state.home, 'nx-ai-agents-config');

      expect(await getAiConfigRepoPath()).toBe(
        join(homeCache, HEAD.slice(0, 10))
      );
      for (const dir of [state.home, homeCache]) {
        expect(lstatSync(dir).mode & 0o077).toBe(0);
      }
    });

    it('does not fall back to a home dir that is the shared root', async () => {
      mkdirSync(sharedRoot);
      chmodSync(sharedRoot, 0o777);
      state.home = sharedRoot;

      await expect(getAiConfigRepoPath()).rejects.toThrow(/not sticky/);
      expect(lstatSync(sharedRoot).mode & 0o777).toBe(0o777);
      expect(execMock).not.toHaveBeenCalled();
    });
  });
});

function expectGitEnv(execMock: typeof state.exec) {
  expect(execMock.mock.calls.length).toBeGreaterThan(0);
  for (const [, options] of execMock.mock.calls) {
    const env = options.env as NodeJS.ProcessEnv;
    expect(
      Object.fromEntries(REPO_LOCAL_GIT_VARS.map((key) => [key, env[key]]))
    ).toEqual(
      Object.fromEntries(REPO_LOCAL_GIT_VARS.map((key) => [key, undefined]))
    );
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.GIT_SSH_COMMAND).toBe('ssh -o BatchMode=yes');
  }
}
