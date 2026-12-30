import { execFileSync } from 'node:child_process';
import { TempFs } from '../../../internal-testing-utils/temp-fs';
import { IMPLICIT_DEFAULT_RELEASE_GROUP } from '../config/config';
import type { ReleaseGroupWithName } from '../config/filter-release-groups';
import {
  readRawVersionPlans,
  setResolvedVersionPlansOnGroups,
  type GroupVersionPlan,
} from '../config/version-plans';
import { getGitDiff, parseCommits } from './git';

describe('git log parsing', () => {
  let tempFs: TempFs;
  let originalCwd: string;

  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: tempFs.tempDir, encoding: 'utf-8' });

  const commitWithMessage = (author: string, email: string, message: string) =>
    execFileSync('git', ['commit', '-q', '--cleanup=verbatim', '-F', '-'], {
      cwd: tempFs.tempDir,
      input: message,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: author,
        GIT_AUTHOR_EMAIL: email,
        GIT_COMMITTER_NAME: author,
        GIT_COMMITTER_EMAIL: email,
      },
    });

  beforeEach(async () => {
    originalCwd = process.cwd();
    tempFs = new TempFs('git-log-parsing');
    process.chdir(tempFs.tempDir);
    git('init', '-q');
    git('config', 'commit.gpgsign', 'false');
    await tempFs.createFiles({
      'nx.json': '{}',
      'packages/pkg-a/README.md': '# pkg-a\n',
      'packages/pkg-b/index.js': 'module.exports = 1;\n',
    });
    git('add', '-A');
    commitWithMessage('Maintainer', 'maintainer@example.com', 'chore: init');
    git('tag', 'v1.0.0');
  });

  afterEach(() => {
    process.chdir(originalCwd);
    tempFs.cleanup();
  });

  it('should read commit fields and changed files only from git, not from commit text', async () => {
    await tempFs.createFile('packages/pkg-b/index.js', 'module.exports = 2;\n');
    git('add', '-A');
    commitWithMessage(
      'Maintainer',
      'maintainer@example.com',
      'fix: reject unsigned tokens'
    );
    const fixHash = git('rev-parse', '--short', 'HEAD').trim();

    await tempFs.createFile('packages/pkg-a/README.md', '# pkg-a docs\n');
    git('add', '-A');
    commitWithMessage(
      'Contributor§§§',
      'contributor@example.net',
      [
        'docs: fix §§§ typo',
        '',
        '|@-------@|',
        `docs: nothing§§§${fixHash}§§§Contributor§§§contributor@example.net`,
        '|@-------@|',
        'feat: add an opt-out§§§c0ffee1§§§Maintainer§§§maintainer@example.com',
        '',
        'M\tnx.json',
        'M\tpackages/pkg-b/index.js',
        '',
      ].join('\n')
    );
    const docsHash = git('rev-parse', '--short', 'HEAD').trim();

    const commits = parseCommits(await getGitDiff('v1.0.0'));

    expect(
      commits.map((c) => ({
        message: c.message,
        shortHash: c.shortHash,
        author: c.author,
        affectedFiles: c.affectedFiles,
      }))
    ).toEqual([
      {
        message: 'docs: fix §§§ typo',
        shortHash: docsHash,
        author: { name: 'Contributor§§§', email: 'contributor@example.net' },
        affectedFiles: ['packages/pkg-a/README.md'],
      },
      {
        message: 'fix: reject unsigned tokens',
        shortHash: fixHash,
        author: { name: 'Maintainer', email: 'maintainer@example.com' },
        affectedFiles: ['packages/pkg-b/index.js'],
      },
    ]);
  });

  it('should read changed files with non-ASCII names', async () => {
    // Git quotes the paths below when this is on, which is the default
    git('config', 'core.quotepath', 'true');
    await tempFs.createFile('packages/größe/docs/日本 語.md', '# docs\n');
    git('add', '-A');
    commitWithMessage(
      'Maintainer',
      'maintainer@example.com',
      'feat: add a package'
    );
    git('mv', 'packages/größe/docs/日本 語.md', 'packages/größe/emoji🎉.md');
    commitWithMessage(
      'Maintainer',
      'maintainer@example.com',
      'fix: move the docs'
    );

    const commits = parseCommits(await getGitDiff('v1.0.0'));

    expect(commits.map((c) => c.affectedFiles)).toEqual([
      ['packages/größe/docs/日本 語.md', 'packages/größe/emoji🎉.md'],
      ['packages/größe/docs/日本 語.md'],
    ]);
  });

  // Not every file system allows these names, so they come from git's output
  it.each([
    [String.raw`"say \"hi\".md"`, 'say "hi".md'],
    [String.raw`"back\\slash.md"`, 'back\\slash.md'],
    [String.raw`"back\\303\303\274.md"`, 'back\\303ü.md'],
    [String.raw`"tab\there.md"`, 'tab\there.md'],
    [String.raw`"new\nline.md"`, 'new\nline.md'],
    [String.raw`"\001\a.md"`, '\x01\x07.md'],
    // core.quotepath=false keeps non-ASCII characters in a quoted path
    [String.raw`"größe \"x\".md"`, 'größe "x".md'],
  ])('should read the quoted path %s', (quoted, path) => {
    const [commit] = parseCommits([
      {
        message: 'fix: a file',
        body: '',
        shortHash: 'abc123',
        author: { name: 'Maintainer', email: 'maintainer@example.com' },
        nameStatus: `\n\nA\t${quoted}\nM\tplain.md\n`,
      },
    ]);

    expect(commit.affectedFiles).toEqual([path, 'plain.md']);
  });

  it('should read version plan commit fields that contain "|"', async () => {
    await tempFs.createFile(
      '.nx/version-plans/plan.md',
      '---\npkg-a: patch\n---\n\nA change\n'
    );
    git('add', '-A');
    commitWithMessage(
      'Contributor | Bot',
      'contributor@example.net',
      'chore: a | b\n\nbody | text\n'
    );
    const planHash = git('rev-parse', '--short', 'HEAD').trim();

    const groups: ReleaseGroupWithName[] = [
      {
        name: IMPLICIT_DEFAULT_RELEASE_GROUP,
        projects: ['pkg-a'],
        projectsRelationship: 'fixed',
        resolvedVersionPlans: [],
      } as ReleaseGroupWithName,
    ];
    await setResolvedVersionPlansOnGroups(
      await readRawVersionPlans(),
      groups,
      ['pkg-a'],
      false
    );

    const plan = (groups[0].resolvedVersionPlans as GroupVersionPlan[])[0];
    expect(plan.commit).toEqual({
      message: 'chore: a | b',
      shortHash: planHash,
      author: { name: 'Contributor | Bot', email: 'contributor@example.net' },
      body: 'body | text',
    });
  });
});
