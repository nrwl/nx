import { execSync } from 'child_process';
import {
  mkdtempSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  computeRepoKey,
  deriveRepoKey,
  REPO_KEY_ENV,
  type RepoKeyStore,
} from './workspace-id';

describe('computeRepoKey', () => {
  it('should hash identity and relative path together', () => {
    expect(computeRepoKey('github.com/nrwl/nx', '')).toEqual(
      computeRepoKey('github.com/nrwl/nx', '')
    );
    expect(computeRepoKey('github.com/nrwl/nx', '')).not.toEqual(
      computeRepoKey('github.com/nrwl/nx', 'packages/app')
    );
    expect(computeRepoKey('github.com/nrwl/nx', 'a')).not.toEqual(
      computeRepoKey('github.com/other/repo', 'a')
    );
  });

  it('should produce a 64-char hex sha256', () => {
    expect(computeRepoKey('github.com/nrwl/nx', '')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('deriveRepoKey', () => {
  let repo: string;

  const git = (cmd: string, cwd: string = repo) =>
    execSync(`git ${cmd}`, { cwd, stdio: 'pipe' }).toString().trim();

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'nx-repo-key-'));
    // deriveRepoKey spawns git with process.env, so the developer's git
    // config and inherited GIT_* variables would reach it too.
    for (const key of Object.keys(process.env)) {
      if (/^GIT_/i.test(key)) vi.stubEnv(key, undefined);
    }
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(repo, 'no-such-gitconfig'));
    vi.stubEnv('GIT_CONFIG_SYSTEM', join(repo, 'no-such-gitconfig'));
    git('init');
    git('config user.email test@test.com');
    git('config user.name Test');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(repo, { recursive: true, force: true });
    delete process.env.NX_WORKSPACE_REPO_KEY;
  });

  it('should key on the normalized remote regardless of protocol', () => {
    git('remote add origin git@github.com:nrwl/nx.git');
    const sshKey = deriveRepoKey(repo);

    git('remote set-url origin https://github.com/nrwl/nx.git');
    const httpsKey = deriveRepoKey(repo);

    git('remote set-url origin https://token@github.com/nrwl/nx.git');
    const tokenKey = deriveRepoKey(repo);

    expect(sshKey).toEqual(computeRepoKey('github.com/nrwl/nx', ''));
    expect(httpsKey).toEqual(sshKey);
    expect(tokenKey).toEqual(sshKey);
  });

  it('should normalize remote casing and trailing slashes', () => {
    git('remote add origin git@GitHub.com:NRWL/Nx.git');
    expect(deriveRepoKey(repo)).toEqual(
      computeRepoKey('github.com/nrwl/nx', '')
    );

    git('remote set-url origin https://github.com/nrwl/nx/');
    expect(deriveRepoKey(repo)).toEqual(
      computeRepoKey('github.com/nrwl/nx', '')
    );
  });

  it('should include the workspace path relative to the git root', () => {
    git('remote add origin git@github.com:nrwl/nx.git');
    const nested = join(repo, 'apps', 'inner');
    mkdirSync(nested, { recursive: true });

    expect(deriveRepoKey(nested)).toEqual(
      computeRepoKey('github.com/nrwl/nx', 'apps/inner')
    );
    expect(deriveRepoKey(nested)).not.toEqual(deriveRepoKey(repo));
  });

  it('should fall back to the first-commit SHA when there is no remote', () => {
    writeFileSync(join(repo, 'f'), '');
    git('add .');
    git('commit -m first');
    git('commit --allow-empty -m second');
    const firstSha = git('rev-list --max-parents=0 HEAD');

    expect(deriveRepoKey(repo)).toEqual(computeRepoKey(firstSha, ''));
  });

  it('should return null for a shallow clone with no remote', () => {
    writeFileSync(join(repo, 'f'), '');
    git('add .');
    git('commit -m first');
    git('commit --allow-empty -m second');
    const clone = mkdtempSync(join(tmpdir(), 'nx-repo-key-shallow-'));
    try {
      git(`clone --depth 1 file://${repo} .`, clone);
      git('remote remove origin', clone);

      expect(deriveRepoKey(clone)).toBeNull();
    } finally {
      rmSync(clone, { recursive: true, force: true });
    }
  });

  it('should publish the key for child processes', () => {
    git('remote add origin git@github.com:nrwl/nx.git');

    const key = deriveRepoKey(repo);

    expect(process.env.NX_WORKSPACE_REPO_KEY).toEqual(`${key}|${repo}`);
  });

  describe('with a key inherited from a parent process', () => {
    async function deriveWithInherited(inherited: string, directory: string) {
      process.env.NX_WORKSPACE_REPO_KEY = inherited;
      vi.resetModules();
      return (await import('./workspace-id')).deriveRepoKey(directory);
    }

    it('should use it for the directory it was derived for', async () => {
      git('remote add origin git@github.com:nrwl/nx.git');

      expect(await deriveWithInherited(`inherited|${repo}`, repo)).toEqual(
        'inherited'
      );
      expect(await deriveWithInherited(`|${repo}`, repo)).toBeNull();
    });

    it('should derive its own for any other directory', async () => {
      git('remote add origin git@github.com:nrwl/nx.git');

      expect(
        await deriveWithInherited(`inherited|${join(repo, 'other')}`, repo)
      ).toEqual(computeRepoKey('github.com/nrwl/nx', ''));
    });
  });

  it('should return null when there is no remote and no commits', () => {
    expect(deriveRepoKey(repo)).toBeNull();
  });

  describe('with a key store', () => {
    let stored: Map<string, { fingerprint: string; repoKey: string | null }>;
    let closed: number;
    const openStore = vi.fn((): RepoKeyStore => ({
      get: (root, fingerprint) => {
        const entry = stored.get(root);
        return entry?.fingerprint === fingerprint
          ? { repoKey: entry.repoKey }
          : null;
      },
      record: (root, fingerprint, repoKey) =>
        stored.set(root, { fingerprint, repoKey }),
      close: () => closed++,
    }));

    beforeEach(() => {
      stored = new Map();
      closed = 0;
      openStore.mockClear();
    });

    function commit() {
      writeFileSync(join(repo, 'a.txt'), 'a');
      git('add .');
      git('commit -m first');
      return git('rev-list --max-parents=0 HEAD');
    }

    it('should not open it when the git config names a remote', () => {
      git('remote add origin git@github.com:nrwl/nx.git');

      expect(deriveRepoKey(repo, openStore)).toEqual(
        computeRepoKey('github.com/nrwl/nx', '')
      );
      expect(openStore).not.toHaveBeenCalled();
    });

    it('should reuse the stored key while the git state is unchanged', () => {
      const firstSha = commit();

      expect(deriveRepoKey(repo, openStore)).toEqual(
        computeRepoKey(firstSha, '')
      );
      stored.get(repo)!.repoKey = 'stored';
      expect(deriveRepoKey(repo, openStore)).toEqual('stored');
      expect(closed).toEqual(2);
    });

    it('should derive the key again once the git config changes', () => {
      const firstSha = commit();
      deriveRepoKey(repo, openStore);
      stored.get(repo)!.repoKey = 'stored';

      git('config nx.test changed');

      expect(deriveRepoKey(repo, openStore)).toEqual(
        computeRepoKey(firstSha, '')
      );
    });

    it('should derive the key again once the root commit is rewritten', () => {
      commit();
      deriveRepoKey(repo, openStore);

      git('commit --amend --allow-empty -m amended');

      expect(deriveRepoKey(repo, openStore)).toEqual(
        computeRepoKey(git('rev-list --max-parents=0 HEAD'), '')
      );
    });

    // Windows needs elevation to create symlinks.
    describe.skipIf(process.platform === 'win32')(
      'when git finds a repository the walk refuses',
      () => {
        let outside: string;

        beforeEach(() => {
          outside = mkdtempSync(join(tmpdir(), 'nx-repo-key-gitdir-'));
          renameSync(join(repo, '.git'), join(outside, '.git'));
          symlinkSync(join(outside, '.git'), join(repo, '.git'));
        });

        afterEach(() => {
          rmSync(outside, { recursive: true, force: true });
        });

        it('should not store the key git derived', () => {
          commit();
          const firstKey = deriveRepoKey(repo, openStore);

          expect(firstKey).not.toBeNull();
          expect(stored.has(repo)).toBe(false);

          git('remote add origin git@github.com:nrwl/nx.git');
          const remoteKey = deriveRepoKey(repo, openStore);

          expect(remoteKey).not.toEqual(firstKey);
          expect(remoteKey).toEqual(deriveRepoKey(repo));
        });

        it('should not store a missing key before its first commit', () => {
          expect(deriveRepoKey(repo, openStore)).toBeNull();
          expect(stored.has(repo)).toBe(false);
        });

        it('should not store a missing key when git cannot run', () => {
          commit();
          const path = process.env.PATH;
          vi.stubEnv('PATH', join(outside, 'no-git-here'));

          expect(deriveRepoKey(repo, openStore)).toBeNull();
          expect(stored.has(repo)).toBe(false);

          vi.stubEnv('PATH', path);

          expect(deriveRepoKey(repo, openStore)).not.toBeNull();
        });
      }
    );

    it('should store no key outside a git repository until one is made', () => {
      const notARepo = mkdtempSync(join(tmpdir(), 'nx-not-a-repo-'));
      try {
        expect(deriveRepoKey(notARepo, openStore)).toBeNull();
        expect(stored.get(notARepo)?.repoKey).toBeNull();

        git('init', notARepo);
        git('config user.email test@test.com', notARepo);
        git('config user.name Test', notARepo);
        git('commit --allow-empty -m first', notARepo);

        expect(deriveRepoKey(notARepo, openStore)).toEqual(
          computeRepoKey(git('rev-list --max-parents=0 HEAD', notARepo), '')
        );
      } finally {
        rmSync(notARepo, { recursive: true, force: true });
      }
    });

    it('should find what it stored in the native store', async () => {
      const { connectToNxDb, closeDbConnection, RepoKeys } =
        await import('../native-bindings');
      const dbDir = mkdtempSync(join(tmpdir(), 'nx-repo-key-db-'));
      let recorded = 0;
      const openNative = (): RepoKeyStore => {
        const db = connectToNxDb(dbDir, 'repo-keys');
        const keys = new RepoKeys(db);
        return {
          get: (root, fingerprint) => keys.get(root, fingerprint),
          record: (root, fingerprint, key) => {
            recorded++;
            keys.record(root, fingerprint, key);
          },
          close: () => closeDbConnection(db),
        };
      };
      const notARepo = mkdtempSync(join(tmpdir(), 'nx-not-a-repo-'));
      try {
        const key = computeRepoKey(commit(), '');
        for (const _ of [1, 2]) {
          expect(deriveRepoKey(repo, openNative)).toEqual(key);
          expect(deriveRepoKey(notARepo, openNative)).toBeNull();
        }
        expect(recorded).toEqual(2);
      } finally {
        rmSync(notARepo, { recursive: true, force: true });
        rmSync(dbDir, { recursive: true, force: true });
      }
    });

    it('should not store a missing key for a repository with no commits', () => {
      expect(deriveRepoKey(repo, openStore)).toBeNull();
      expect(stored.has(repo)).toBe(false);
    });
  });

  it('should return null outside a git repository', () => {
    const notARepo = mkdtempSync(join(tmpdir(), 'nx-not-a-repo-'));
    try {
      expect(deriveRepoKey(notARepo)).toBeNull();
    } finally {
      rmSync(notARepo, { recursive: true, force: true });
    }
  });
});

describe('deriveRepoKey in a traced plugin worker', () => {
  let dir: string;

  const hostKey = (repoKey: string | null) =>
    JSON.stringify({ directory: dir, value: repoKey });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nx-traced-repo-'));
    execSync('git init', { cwd: dir, stdio: 'pipe' });
    execSync('git remote add origin https://github.com/acme/widgets.git', {
      cwd: dir,
      stdio: 'pipe',
    });
    process.env[REPO_KEY_ENV] = hostKey('repo-key-from-host');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.FSTRACE_OUT;
    delete process.env[REPO_KEY_ENV];
  });

  it("should use the host's key for the directory it was derived for", () => {
    process.env.FSTRACE_OUT = '/tmp/worker.log';
    expect(deriveRepoKey(dir)).toEqual('repo-key-from-host');
  });

  // The repo has a remote, so a worker that ignored the host would find a key.
  it("should keep the host's answer that there is no key", () => {
    process.env.FSTRACE_OUT = '/tmp/worker.log';
    process.env[REPO_KEY_ENV] = hostKey(null);
    expect(deriveRepoKey(dir)).toBeNull();
  });

  it("should ignore the host's key for another directory", () => {
    process.env.FSTRACE_OUT = '/tmp/worker.log';
    const other = join(dir, 'other');
    mkdirSync(other);
    expect(deriveRepoKey(other)).not.toEqual('repo-key-from-host');
  });

  it("should ignore the host's key in a process that is not traced", () => {
    expect(deriveRepoKey(dir)).not.toEqual('repo-key-from-host');
    expect(deriveRepoKey(dir)).not.toBeNull();
  });
});
