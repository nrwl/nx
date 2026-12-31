import { execFileSync, execSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { detectPackageManager, isWorkspacesEnabled } from '@nx/devkit';
import { updateLockFile } from './update-lock-file';

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execSync: vi.fn(),
}));

vi.mock('@nx/devkit', async () => ({
  ...(await vi.importActual<any>('@nx/devkit')),
  detectPackageManager: vi.fn(),
  isWorkspacesEnabled: vi.fn(),
  getPackageManagerVersion: vi.fn(() => '10.0.0'),
  output: { logSingleLine: vi.fn(), error: vi.fn() },
}));

vi.mock('@nx/devkit/internal', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/internal')),
  daemonClient: { enabled: vi.fn(() => false) },
}));

describe('updateLockFile in a git repository', () => {
  let gitRoot: string;

  function git(...args: string[]) {
    execFileSync('git', args, { cwd: gitRoot, stdio: 'pipe' });
  }

  function writeFiles(cwd: string, files: string[], content: string) {
    for (const file of files) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      writeFileSync(join(cwd, file), content);
    }
  }

  async function updateLockFileChanging(cwd: string, files: string[]) {
    writeFiles(cwd, files, 'before');
    git('add', '.');
    git('commit', '-m', 'init');

    const { execSync: actualExecSync } =
      await vi.importActual<typeof import('child_process')>('child_process');
    vi.mocked(execSync).mockImplementation(((command, options) => {
      if (command.startsWith('npm install')) {
        writeFiles(cwd, files, 'after update');
        return '';
      }
      return actualExecSync(command, options);
    }) as typeof execSync);

    return updateLockFile(cwd, {});
  }

  beforeEach(() => {
    gitRoot = mkdtempSync(join(tmpdir(), 'update-lock-file-git-'));
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.mocked(detectPackageManager).mockReturnValue('npm');
    vi.mocked(isWorkspacesEnabled).mockReturnValue(true);
    git('init');
    git('config', 'user.name', 'test');
    git('config', 'user.email', 'test@example.com');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(gitRoot, { recursive: true, force: true });
  });

  it('returns the changed files when the workspace is the git root', async () => {
    const files = ['package-lock.json', 'packages/a/package.json'];

    const changedFiles = await updateLockFileChanging(gitRoot, files);

    expect(changedFiles.sort()).toEqual(files);
  });

  it('returns paths relative to the workspace when it is nested in the git root', async () => {
    const files = ['package-lock.json', 'packages/a/package.json'];

    const changedFiles = await updateLockFileChanging(
      join(gitRoot, 'workspace'),
      files
    );

    expect(changedFiles.sort()).toEqual(files);
  });

  it.each(['packages/with space.json', 'packages/данные.json'])(
    'returns the unescaped path of %s',
    async (file) => {
      const files = ['package-lock.json', file];

      const changedFiles = await updateLockFileChanging(gitRoot, files);

      expect(changedFiles.sort()).toEqual(files);
    }
  );
});
