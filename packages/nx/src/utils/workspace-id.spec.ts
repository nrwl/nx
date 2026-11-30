import { execSync } from 'child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { computeRepoKey, deriveRepoKey, REPO_KEY_ENV } from './workspace-id';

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
