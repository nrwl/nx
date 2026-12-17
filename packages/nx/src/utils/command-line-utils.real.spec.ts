import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// `var` so the getter below can read it during module initialization, when
// modules pulled in by the import chain resolve paths from the workspace root.
var mockWorkspaceRoot: string | undefined;
vi.mock('./workspace-root', () => ({
  get workspaceRoot() {
    return mockWorkspaceRoot ?? process.cwd();
  },
}));

import { parseFiles } from './command-line-utils';

let emptyGitConfig: string;

function runGit(args: string[], cwd: string) {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    windowsHide: true,
    // Point git at an empty config so the developer's `core.hooksPath` and
    // `commit.gpgsign` cannot break the commits below.
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: emptyGitConfig,
      GIT_CONFIG_SYSTEM: emptyGitConfig,
    },
  });
}

describe('parseFiles', () => {
  let tempDirectory: string;
  let repository: string;

  function write(relativePath: string, contents: string) {
    const absolutePath = join(repository, relativePath);
    mkdirSync(dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, contents);
  }

  function commitAll(message: string) {
    runGit(['add', '.'], repository);
    runGit(['commit', '-m', message], repository);
  }

  beforeEach(() => {
    tempDirectory = mkdtempSync(join(tmpdir(), 'nx-parse-files-'));
    emptyGitConfig = join(tempDirectory, 'gitconfig');
    writeFileSync(emptyGitConfig, '');
    repository = join(tempDirectory, 'repo');
    mkdirSync(repository);
    runGit(['init'], repository);
    runGit(['config', 'user.email', 'test@example.com'], repository);
    runGit(['config', 'user.name', 'Test User'], repository);
    // Git quotes non-ASCII paths when this is on, which is the default. Set it
    // explicitly so the condition each test runs under is stated.
    runGit(['config', 'core.quotepath', 'true'], repository);
    mockWorkspaceRoot = repository;
  });

  afterEach(() => {
    rmSync(tempDirectory, { recursive: true, force: true });
  });

  it('reports uncommitted changes under a non-ASCII directory', async () => {
    write('apps/cart/src/app/Einkäufe/test.tsx', 'initial');
    commitAll('initial commit');

    write('apps/cart/src/app/Einkäufe/test.tsx', 'changed');

    expect((await parseFiles({ uncommitted: true })).files).toEqual([
      'apps/cart/src/app/Einkäufe/test.tsx',
    ]);
  });

  it('reports untracked files under a non-ASCII directory', async () => {
    write('apps/cart/src/app/placeholder.tsx', 'initial');
    commitAll('initial commit');

    write('apps/cart/src/app/Größe/new.tsx', 'new');

    expect((await parseFiles({ untracked: true })).files).toEqual([
      'apps/cart/src/app/Größe/new.tsx',
    ]);
  });

  it('reports files changed between two revisions under a non-ASCII directory', async () => {
    write('apps/cart/src/app/Einkäufe/test.tsx', 'initial');
    commitAll('initial commit');

    write('apps/cart/src/app/Einkäufe/test.tsx', 'changed');
    commitAll('second commit');

    expect((await parseFiles({ base: 'HEAD~1', head: 'HEAD' })).files).toEqual([
      'apps/cart/src/app/Einkäufe/test.tsx',
    ]);
  });

  it('reports committed, uncommitted and untracked files for a base alone', async () => {
    write('committed.ts', 'initial');
    write('modified.ts', 'initial');
    commitAll('initial commit');
    write('committed.ts', 'changed');
    commitAll('second commit');
    write('modified.ts', 'changed');
    write('untracked.ts', 'new');

    expect((await parseFiles({ base: 'HEAD~1' })).files.sort()).toEqual([
      'committed.ts',
      'modified.ts',
      'untracked.ts',
    ]);
  });

  it('says whether each file was added, edited or deleted', async () => {
    write('edited.ts', 'initial');
    write('deleted.ts', 'initial');
    write('readded.ts', 'initial');
    commitAll('initial commit');
    write('edited.ts', 'changed');
    write('added.ts', 'new');
    write('added-then-deleted.ts', 'new');
    rmSync(join(repository, 'deleted.ts'));
    rmSync(join(repository, 'readded.ts'));
    commitAll('second commit');
    rmSync(join(repository, 'added-then-deleted.ts'));
    write('readded.ts', 'back');
    write('untracked.ts', 'new');

    expect(
      (await parseFiles({ base: 'HEAD~1', head: 'HEAD' })).statuses
    ).toEqual({
      'edited.ts': 'modified',
      'added.ts': 'added',
      'added-then-deleted.ts': 'added',
      'deleted.ts': 'deleted',
      'readded.ts': 'deleted',
    });
    // Across the commits and the working tree: in both ends counts as edited.
    expect((await parseFiles({ base: 'HEAD~1' })).statuses).toEqual({
      'edited.ts': 'modified',
      'added.ts': 'added',
      'added-then-deleted.ts': 'modified',
      'deleted.ts': 'deleted',
      'readded.ts': 'modified',
      'untracked.ts': 'added',
    });
    expect(
      (await parseFiles({ files: ['edited.ts'] })).statuses
    ).toBeUndefined();
  });

  // Windows does not allow `"` or a trailing space in a path segment.
  (process.platform === 'win32' ? it.skip : it)(
    'reports paths containing characters that git escapes even when quotepath is off',
    async () => {
      runGit(['config', 'core.quotepath', 'false'], repository);

      write('apps/cart/src/app/a"b/test.tsx', 'initial');
      write('apps/cart/src/app/trailing/endspace ', 'initial');
      commitAll('initial commit');

      write('apps/cart/src/app/a"b/test.tsx', 'changed');
      write('apps/cart/src/app/trailing/endspace ', 'changed');

      expect((await parseFiles({ uncommitted: true })).files.sort()).toEqual([
        'apps/cart/src/app/a"b/test.tsx',
        'apps/cart/src/app/trailing/endspace ',
      ]);
    }
  );
});
