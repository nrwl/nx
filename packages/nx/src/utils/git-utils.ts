import {
  type ChildProcess,
  ExecFileOptions,
  exec,
  execFile,
  execFileSync,
  execSync,
} from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import { dirname, join, posix, relative, resolve, sep } from 'path';
import { isOwnedRealDirectory } from './owned-private-dir';
import { spawnWithoutTerminal } from './spawn-without-terminal';

function execFileAsync(
  file: string,
  args: string[],
  execOptions: ExecFileOptions
) {
  return new Promise<string>((res, rej) => {
    execFile(
      file,
      args,
      { ...execOptions, windowsHide: true },
      (err, stdout) => {
        if (err) {
          return rej(err);
        }
        res(stdout.toString());
      }
    );
  });
}

export async function cloneFromUpstream(
  url: string,
  destination: string,
  { originName, depth }: { originName: string; depth?: number } = {
    originName: 'origin',
  }
) {
  await execFileAsync(
    'git',
    [
      'clone',
      url,
      destination,
      ...(depth ? ['--depth', `${depth}`] : []),
      '--origin',
      originName,
    ],
    {
      cwd: dirname(destination),
      maxBuffer: 10 * 1024 * 1024,
    }
  );

  return new GitRepository(destination);
}

/**
 * Whether `directory` is itself a repository `git clone` accepts: a working
 * tree root or a bare repository, but not a directory nested inside one.
 */
export async function isCloneableGitRepository(
  directory: string
): Promise<boolean> {
  for (const gitDir of [join(directory, '.git'), directory]) {
    try {
      await execFileAsync('git', ['rev-parse', '--resolve-git-dir', gitDir], {
        windowsHide: true,
      });
      return true;
    } catch {}
  }
  return false;
}

export class GitRepository {
  public root = this.getGitRootPath(this.directory);
  constructor(private directory: string) {}

  getGitRootPath(cwd: string) {
    return getGitRootPath(cwd);
  }

  async hasUncommittedChanges() {
    const data = await this.execGit(['status', '--porcelain']);
    return data.trim() !== '';
  }

  async addFetchRemote(remoteName: string, branch: string) {
    return await this.execGit([
      'config',
      '--add',
      `remote.${remoteName}.fetch`,
      `+refs/heads/${branch}:refs/remotes/${remoteName}/${branch}`,
    ]);
  }

  async showStat() {
    return await this.execGit(['show', '--stat']);
  }

  async listBranches() {
    return (await this.execGit(['ls-remote', '--heads', '--quiet']))
      .trim()
      .split('\n')
      .map((s) =>
        s
          .trim()
          .substring(s.indexOf('\t') + 1)
          .replace('refs/heads/', '')
      );
  }

  async getGitFiles(path: string) {
    // Use -z to return file names exactly as they are stored in git, separated by NULL (\x00) character.
    // This avoids problems with special characters in file names.
    return (await this.execGit(['ls-files', '-z', '--', path]))
      .trim()
      .split('\x00')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  async reset(ref: string) {
    return await this.execGit(['reset', '--hard', ref]);
  }

  async mergeUnrelatedHistories(ref: string, message: string) {
    return await this.execGit([
      'merge',
      ref,
      '-X',
      'ours',
      '--allow-unrelated-histories',
      '-m',
      message,
    ]);
  }
  async fetch(remote: string, ref?: string) {
    return await this.execGit(['fetch', '--', remote, ...(ref ? [ref] : [])]);
  }

  async checkout(
    branch: string,
    opts: {
      new: boolean;
      base: string;
    }
  ) {
    return await this.execGit([
      'checkout',
      ...(opts.new ? ['-b'] : []),
      branch,
      ...(opts.base ? [opts.base] : []),
    ]);
  }

  async move(path: string, destination: string) {
    return await this.execGit(['mv', '--', path, destination]);
  }

  async push(ref: string, remoteName: string) {
    return await this.execGit(['push', '-u', '-f', '--', remoteName, ref]);
  }

  async commit(message: string) {
    return await this.execGit(['commit', '-am', message]);
  }
  async amendCommit() {
    return await this.execGit(['commit', '--amend', '-a', '--no-edit']);
  }

  async deleteGitRemote(name: string) {
    return await this.execGit(['remote', 'rm', name]);
  }

  async addGitRemote(name: string, url: string) {
    return await this.execGit(['remote', 'add', '--no-tags', name, url]);
  }

  async hasFilterRepoInstalled() {
    try {
      await this.execGit(['filter-repo', '--help']);
      return true;
    } catch {
      return false;
    }
  }

  // git-filter-repo is much faster than filter-branch, but needs to be installed by user
  // Use `hasFilterRepoInstalled` to check if it's installed
  async filterRepo(source: string, destination: string) {
    // NOTE: filter-repo requires POSIX path to work
    const sourcePosixPath = source.split(sep).join(posix.sep);
    const destinationPosixPath = destination.split(sep).join(posix.sep);
    const sourcePath = ensureTrailingSlash(sourcePosixPath);
    const destinationPath = ensureTrailingSlash(destinationPosixPath);
    await this.execGit([
      'filter-repo',
      '-f',
      ...(source !== '' ? ['--path', sourcePosixPath] : []),
      ...(source !== destination
        ? ['--path-rename', `${sourcePath}:${destinationPath}`]
        : []),
    ]);
  }

  async filterBranch(source: string, destination: string, branchName: string) {
    // We need non-ASCII file names to not be quoted, or else filter-branch will exclude them.
    await this.execGit(['config', 'core.quotepath', 'false']);
    // NOTE: filter-repo requires POSIX path to work
    const sourcePosixPath = source.split(sep).join(posix.sep);
    const destinationPosixPath = destination.split(sep).join(posix.sep);
    // First, if the source is not a root project, then only include commits relevant to the subdirectory.
    if (source !== '') {
      const indexFilterCommand = `node ${quoteForShell(
        join(__dirname, 'git-utils.index-filter.js')
      )}`;
      await this.execGit(
        [
          'filter-branch',
          '-f',
          '--index-filter',
          indexFilterCommand,
          '--prune-empty',
          '--',
          branchName,
        ],
        {
          NX_IMPORT_SOURCE: sourcePosixPath,
          NX_IMPORT_DESTINATION: destinationPosixPath,
        }
      );
    }
    // Then, move files to their new location if necessary.
    if (source === '' || source !== destination) {
      const treeFilterCommand = `node ${quoteForShell(
        join(__dirname, 'git-utils.tree-filter.js')
      )}`;
      await this.execGit(
        [
          'filter-branch',
          '-f',
          '--tree-filter',
          treeFilterCommand,
          '--',
          branchName,
        ],
        {
          NX_IMPORT_SOURCE: sourcePosixPath,
          NX_IMPORT_DESTINATION: destinationPosixPath,
        }
      );
    }
  }

  private execGit(args: string[], env?: Record<string, string>) {
    return execFileAsync('git', args, {
      cwd: this.root,
      maxBuffer: 10 * 1024 * 1024,
      env: {
        ...process.env,
        ...env,
      },
    });
  }
}

function ensureTrailingSlash(path: string) {
  return path !== '' && !path.endsWith('/') ? `${path}/` : path;
}

function quoteForShell(arg: string) {
  return `'${arg.replaceAll("'", "'\"'\"'")}'`;
}

export interface VcsRemoteInfo {
  domain: string;
  slug: string;
}

export function parseVcsRemoteUrl(url: string): VcsRemoteInfo | null {
  // Remove whitespace and handle common URL formats
  const cleanUrl = url.trim();

  // SSH format: git@domain:owner/repo.git
  const sshMatch = cleanUrl.match(/^git@([^:]+):([^\/]+)\/(.+?)(\.git)?$/);
  if (sshMatch) {
    const [, domain, owner, repo] = sshMatch;
    return {
      domain,
      slug: `${owner}/${repo}`,
    };
  }

  // HTTPS with authentication: https://user@domain/owner/repo.git
  const httpsAuthMatch = cleanUrl.match(
    /^https?:\/\/[^@]+@([^\/]+)\/([^\/]+)\/(.+?)(\.git)?$/
  );
  if (httpsAuthMatch) {
    const [, domain, owner, repo] = httpsAuthMatch;
    return {
      domain,
      slug: `${owner}/${repo}`,
    };
  }

  // HTTPS format: https://domain/owner/repo.git (without authentication)
  const httpsMatch = cleanUrl.match(
    /^https?:\/\/([^@\/]+)\/([^\/]+)\/(.+?)(\.git)?$/
  );
  if (httpsMatch) {
    const [, domain, owner, repo] = httpsMatch;
    return {
      domain,
      slug: `${owner}/${repo}`,
    };
  }

  // SSH alternative format: ssh://git@domain/owner/repo.git or ssh://git@domain:port/owner/repo.git
  const sshAltMatch = cleanUrl.match(
    /^ssh:\/\/[^@]+@([^:\/]+)(:[0-9]+)?\/([^\/]+)\/(.+?)(\.git)?$/
  );
  if (sshAltMatch) {
    const [, domain, , owner, repo] = sshAltMatch;
    return {
      domain,
      slug: `${owner}/${repo}`,
    };
  }

  return null;
}

/**
 * Where `directory`'s repository keeps its working root and its shared config.
 *
 * Walking up for `.git` is what lets the caller answer "which repo, and where
 * am I inside it" without spawning git. It also reports the root as the caller
 * referred to it, where `git rev-parse --show-toplevel` reports the realpath —
 * relevant wherever a path crosses a symlink, macOS's /tmp being the common
 * case.
 *
 * A linked worktree and a submodule both have `.git` as a FILE holding
 * `gitdir: <path>`, and their remotes live in the shared common dir rather than
 * in that per-worktree gitdir, which `commondir` names when it is not the
 * gitdir itself.
 */
/**
 * Contents of `path`, or null unless it is a regular file belonging to us.
 *
 * Three flags carry three separate guarantees, and the read needs all of them:
 * `O_NOFOLLOW` refuses a symlink, keeping the read inside the repository;
 * `O_NONBLOCK` stops a FIFO blocking the open forever, which at module scope of
 * `cache-directory.ts` would hang every command in the workspace before it
 * printed anything; and taking the type and owner from `fstat` on the
 * descriptor that is then read leaves no window for the path to be swapped
 * between the check and the read.
 */
function readOwnedFileSync(path: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(
      path,
      fs.constants.O_RDONLY |
        (fs.constants.O_NOFOLLOW ?? 0) |
        (fs.constants.O_NONBLOCK ?? 0)
    );
    const stats = fs.fstatSync(fd);
    if (
      !stats.isFile() ||
      (typeof process.getuid === 'function' && stats.uid !== process.getuid())
    ) {
      return null;
    }
    return fs.readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export interface LocatedGitDir {
  gitRoot: string;
  /** This checkout's own git dir, which holds its `HEAD`. */
  gitDir: string;
  commonDir: string;
}

export function locateGitDir(directory: string): LocatedGitDir | null {
  let current = resolve(directory);

  // Terminates at the filesystem root, where `dirname` is a fixed point.
  while (dirname(current) !== current) {
    const located = gitDirAt(current);
    if (located !== undefined) {
      return located;
    }
    current = dirname(current);
  }

  // The root itself: check it directly rather than walking past it.
  return gitDirAt(current) ?? null;
}

/**
 * The repository whose working root is `directory`, or:
 *
 * - `null` when a `.git` is there but is not one we will read, which ends the
 *   walk rather than continuing past it -- git would not look further either.
 * - `undefined` when there is no `.git` there at all, so the caller keeps
 *   walking up.
 */
function gitDirAt(directory: string): LocatedGitDir | null | undefined {
  const dotGit = join(directory, '.git');
  let entry: fs.Stats | undefined;
  try {
    entry = fs.statSync(dotGit);
  } catch {
    return undefined;
  }

  if (entry.isDirectory()) {
    // A directory named `.git` is not a repository. Git checks this before
    // reading config, and asking git is what this function replaced -- so
    // without it a `.git` planted in any writable ancestor (`/tmp` is 1777)
    // decides the workspace identity for everything beneath it.
    if (
      !fs.existsSync(join(dotGit, 'HEAD')) ||
      !fs.existsSync(join(dotGit, 'objects'))
    ) {
      return null;
    }
    // Shape says it is a repository; ownership says it is ours. A real
    // repository belonging to another user passes the check above, and git
    // refuses exactly that (`safe.directory`, CVE-2022-24765). `lstat`
    // inside also refuses a symlink standing in for `.git`.
    return isOwnedRealDirectory(dotGit)
      ? { gitRoot: directory, gitDir: dotGit, commonDir: dotGit }
      : null;
  }

  if (entry.isFile()) {
    const pointer = readOwnedFileSync(dotGit)?.match(/^gitdir:\s*(.+)$/m);
    if (!pointer) {
      return null;
    }
    const gitDir = resolve(directory, pointer[1].trim());
    // No commondir file: the gitdir is its own common dir.
    const shared = readOwnedFileSync(join(gitDir, 'commondir'))?.trim();
    const commonDir = shared ? resolve(gitDir, shared) : gitDir;
    // `gitdir:` and `commondir` are paths taken from file contents, so this
    // branch can be pointed anywhere; the directory checks above apply to it
    // just as much.
    return isOwnedRealDirectory(commonDir)
      ? { gitRoot: directory, gitDir, commonDir }
      : null;
  }

  return undefined;
}

/**
 * The files that record which commit `HEAD` is on, read without running git.
 * The result changes whenever `HEAD` moves: a commit, an amend, a rebase or a
 * checkout. A branch lives in its loose ref, in `packed-refs` or in a reftable
 * stack, so all three are read.
 */
export function headCommitState(located: LocatedGitDir): unknown[] {
  const head = readOwnedFileSync(join(located.gitDir, 'HEAD'));
  const ref = head?.match(/^ref:\s*(refs\/\S+)/)?.[1];
  return [
    head,
    ref && !ref.split('/').includes('..')
      ? readOwnedFileSync(join(located.commonDir, ref))
      : null,
    statIdentity(join(located.commonDir, 'packed-refs')),
    statIdentity(join(located.commonDir, 'reftable', 'tables.list')),
    // A linked worktree keeps its own HEAD in its own reftable stack.
    located.gitDir === located.commonDir
      ? null
      : statIdentity(join(located.gitDir, 'reftable', 'tables.list')),
  ];
}

export function statIdentity(path: string): number[] | null {
  const stats = fs.statSync(path, { throwIfNoEntry: false });
  return stats ? [stats.mtimeMs, stats.size, stats.ino] : null;
}

/**
 * Remote name -> url from a git config file, or null when this parser cannot
 * answer for the whole file.
 *
 * Null on `include`/`includeIf` specifically: git resolves those by reading
 * other files, so a remote could live somewhere this does not look, and
 * answering from a partial view would be worse than paying for git.
 */
function parseGitConfigRemotes(
  contents: string
): Record<string, string> | null {
  const remotes: Record<string, string> = {};
  let remoteName: string | null = null;

  for (const rawLine of contents.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) {
      continue;
    }

    if (line.startsWith('[')) {
      const close = line.indexOf(']');
      const section = (
        close === -1 ? line.slice(1) : line.slice(1, close)
      ).trim();
      if (/^include(If)?\b/i.test(section)) {
        return null;
      }
      // `git remote -v` prints the rewritten url; resolving `insteadOf` here
      // would mean reimplementing the longest-prefix match, so defer instead.
      // A rewrite in the *global* config stays an accepted divergence: this
      // parser deliberately never opens `~/.gitconfig`.
      if (/^url\s+"/i.test(section)) {
        return null;
      }
      const named = section.match(/^remote\s+"(.*)"$/i);
      remoteName = named ? named[1] : null;
      continue;
    }

    if (!remoteName) {
      continue;
    }
    const equals = line.indexOf('=');
    if (equals === -1) {
      continue;
    }
    if (line.slice(0, equals).trim().toLowerCase() !== 'url') {
      continue;
    }
    const raw = line.slice(equals + 1).trim();
    // Git ends a value at an unquoted `#`/`;` and honours `\` escapes. Both are
    // enough to change the url, and reimplementing them is how a parser starts
    // answering confidently wrong, so hand the file to git when either appears.
    if (/[#;\\]/.test(raw)) {
      return null;
    }
    const value = raw.replace(/^"(.*)"$/, '$1');
    if (value.includes('"')) {
      return null;
    }
    // `remote.<name>.url` is multi-valued and git fetches from the first, so
    // taking the first here matches it.
    if (remotes[remoteName] === undefined) {
      remotes[remoteName] = value;
    }
  }

  return remotes;
}

/** `origin`, then `upstream`, then `base`, then whichever came first. */
function selectRemote(
  found: Record<string, VcsRemoteInfo>,
  first: VcsRemoteInfo | null
): VcsRemoteInfo | null {
  for (const remote of ['origin', 'upstream', 'base']) {
    if (found[remote]) {
      return found[remote];
    }
  }
  return first;
}

/**
 * The remote read straight from `.git/config`, or null when that cannot settle
 * it and git itself has to be asked.
 *
 * Worth having because this runs on the import path of every Nx process:
 * `cacheDir` is resolved at module scope, which reaches the repo identity, and
 * `git remote -v` spawns a shell and git to answer a question a file read
 * answers in microseconds.
 */
export function remoteInfoFromGitConfig(
  directory: string
): VcsRemoteInfo | null {
  try {
    const located = locateGitDir(directory);
    if (!located) {
      return null;
    }

    const contents = readOwnedFileSync(join(located.commonDir, 'config'));
    if (contents === null) {
      return null;
    }
    const remotes = parseGitConfigRemotes(contents);
    if (!remotes) {
      return null;
    }

    const found: Record<string, VcsRemoteInfo> = {};
    let first: VcsRemoteInfo | null = null;
    for (const [name, url] of Object.entries(remotes)) {
      const info = parseVcsRemoteUrl(url);
      if (info && !found[name]) {
        found[name] = info;
        first ??= info;
      }
    }

    return selectRemote(found, first);
  } catch {
    return null;
  }
}

export function getVcsRemoteInfo(directory?: string): VcsRemoteInfo | null {
  const fromConfig = remoteInfoFromGitConfig(directory ?? process.cwd());
  if (fromConfig) {
    return fromConfig;
  }

  // Reached when there is no readable config, no remote in it, or an `include`
  // this parser will not follow. Note for anyone running a spec that asserts no
  // subprocess: a repository with no remote at all lands here every time, so
  // the shell-out is on the failure path rather than gone.
  try {
    const gitRemote = execSync('git remote -v', {
      stdio: 'pipe',
      windowsHide: true,
      cwd: directory,
    })
      .toString()
      .trim();

    if (!gitRemote || gitRemote.length === 0) {
      return null;
    }

    const lines = gitRemote.split('\n').filter((line) => line.trim());
    const foundRemotes: { [key: string]: VcsRemoteInfo } = {};
    let firstRemote: VcsRemoteInfo | null = null;

    for (const line of lines) {
      const match = line.trim().match(/^(\w+)\s+(\S+)\s+\((fetch|push)\)$/);
      if (match) {
        const [, remoteName, url] = match;
        const remoteInfo = parseVcsRemoteUrl(url);

        if (remoteInfo && !foundRemotes[remoteName]) {
          foundRemotes[remoteName] = remoteInfo;

          if (!firstRemote) {
            firstRemote = remoteInfo;
          }
        }
      }
    }

    return selectRemote(foundRemotes, firstRemote);
  } catch (e) {
    return null;
  }
}

export function getGitRootPath(cwd?: string): string {
  const located = locateGitDir(cwd ?? process.cwd());
  if (located) {
    return located.gitRoot;
  }

  // Outside a repository this throws, which is what `getGitRootRelativePath`
  // turns into null. Kept as the fallback rather than the primary so the common
  // case pays no subprocess.
  return execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .toString()
    .trim();
}

/**
 * Path of `directory` relative to its git root, posix-separated so it is
 * identical on every OS, and '' when the directory is the git root itself.
 * Null outside a git repository.
 */
export function getGitRootRelativePath(directory: string): string | null {
  try {
    return relative(getGitRootPath(directory), directory)
      .split(sep)
      .join(posix.sep);
  } catch {
    return null;
  }
}

/** A shallow clone's truncated history has no stable root commit. */
export function isShallowRepository(directory?: string): boolean {
  // Git answers this from the `shallow` file, so there is no need to ask it.
  const located = locateGitDir(directory ?? process.cwd());
  if (located) {
    return fs.existsSync(join(located.commonDir, 'shallow'));
  }
  try {
    return (
      execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
        encoding: 'utf8',
        stdio: 'pipe',
        cwd: directory,
        windowsHide: true,
      }).trim() === 'true'
    );
  } catch {
    return false;
  }
}

/**
 * SHA of the repository's first commit. Merged unrelated histories leave
 * several root commits — the sorted-first one is picked so every clone
 * agrees. Null when there are no commits, or outside a git repository.
 */
export function getFirstCommitSha(directory?: string): string | null {
  try {
    const roots = execFileSync('git', ['rev-list', '--max-parents=0', 'HEAD'], {
      encoding: 'utf8',
      stdio: 'pipe',
      cwd: directory,
      windowsHide: true,
    })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    return roots.sort()[0] ?? null;
  } catch {
    return null;
  }
}

export function isGitRepository(directory?: string): boolean {
  try {
    execSync('git rev-parse --is-inside-work-tree', {
      stdio: 'ignore',
      cwd: directory,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

export type GitRepositoryStatus = 'git' | 'not-git' | 'unknown';

/**
 * Like `isGitRepository`, but separates "this is not a git repository" from
 * "the probe itself failed" (git not installed, permissions). Callers gating
 * destructive or unverifiable behavior on the answer must fail closed on
 * 'unknown' instead of reading a broken probe as a missing repository.
 */
export function getGitRepositoryStatus(
  directory?: string
): GitRepositoryStatus {
  try {
    execSync('git rev-parse --is-inside-work-tree', {
      stdio: 'pipe',
      cwd: directory,
      windowsHide: true,
      // Force untranslated messages; the classification matches on the
      // English "not a git repository".
      env: { ...process.env, LC_ALL: 'C' },
    });
    return 'git';
  } catch (err) {
    const stderr =
      (err as { stderr?: Buffer | string })?.stderr?.toString() ?? '';
    // Anchored to git's own message so a path quoted in another error, such
    // as a broken included config file, cannot match.
    return /^fatal: not a git repository/im.test(stderr)
      ? 'not-git'
      : 'unknown';
  }
}

// Checked-out branch name, or null when there isn't one to act on: a detached
// HEAD reports the literal "HEAD" (treated as no branch), and any git error
// (not a repo, no commits yet) also yields null.
export function getGitCurrentBranch(directory?: string): string | null {
  try {
    const branch = execSync('git rev-parse --abbrev-ref HEAD', {
      encoding: 'utf8',
      cwd: directory,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    return branch && branch !== 'HEAD' ? branch : null;
  } catch {
    return null;
  }
}

// Names of the remotes configured in the repository, empty when there are
// none or the probe itself failed.
export function getGitRemoteNames(directory?: string): string[] {
  try {
    return execSync('git remote', {
      encoding: 'utf8',
      cwd: directory,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
      .split('\n')
      .map((name) => name.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export type WorkingTreeStatus = 'dirty' | 'clean' | 'unknown';

// Tri-state working-tree probe: 'unknown' means the probe itself failed (git
// missing, spawn failure, permissions), not that the tree is clean. Callers
// that gate destructive actions on tree cleanliness must treat 'unknown' as
// unsafe rather than clean.
// `excludePaths` are left out of the probe the way `tryCommitChanges` leaves
// them out of the commit, so a tree dirty only under them reads as clean. An
// exclude-only pathspec still covers the whole tree, matching `git add -A`.
// The untracked mode is explicit because `status.showUntrackedFiles=no` would
// hide new files that `git add -A` still stages.
export function getWorkingTreeStatus(
  directory?: string,
  excludePaths: string[] = []
): WorkingTreeStatus {
  const pathspecs = excludePaths
    .map((excludePath) => ` ":(exclude)${excludePath}"`)
    .join('');
  try {
    const out = execSync(
      `git status --porcelain --untracked-files=normal${pathspecs ? ` --${pathspecs}` : ''}`,
      {
        encoding: 'utf8',
        cwd: directory,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );
    return out.trim() === '' ? 'clean' : 'dirty';
  } catch {
    return 'unknown';
  }
}

// Sync companion to `GitRepository.hasUncommittedChanges` for callers that
// can't drop into the async class. A failed probe reads as false; callers for
// whom that tolerance is unsafe use `getWorkingTreeStatus` instead.
export function hasUncommittedChanges(
  directory?: string,
  excludePaths: string[] = []
): boolean {
  return getWorkingTreeStatus(directory, excludePaths) === 'dirty';
}

export type PathCommitExposure =
  | 'ignored'
  | 'tracked'
  | 'unignored'
  | 'unknown';

// Classifies whether `git add -A` commits made in `directory` can sweep in
// the directory at `dirPath`. Tracked files stay committable no matter what
// the ignore rules say (ignore rules never apply to tracked files), so
// `git ls-files` decides 'tracked' first; `git check-ignore` then splits the
// untracked remainder into 'ignored' (covered) vs 'unignored' (no
// coverage). 'unknown' means the probe itself failed (not a git repository,
// git missing); callers gating destructive behavior on the result must
// treat it as unsafe.
export function getPathCommitExposure(
  dirPath: string,
  directory?: string
): PathCommitExposure {
  try {
    const tracked = execSync(`git ls-files -- ${dirPath}`, {
      encoding: 'utf8',
      cwd: directory,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    if (tracked.trim() !== '') {
      return 'tracked';
    }
  } catch {
    return 'unknown';
  }
  // Query with a trailing slash so git treats the path as a directory even
  // when it does not exist on disk yet: a directory-only ignore rule (a
  // trailing-slash .gitignore entry) does not match a bare query for an
  // absent path, which would misreport covered workspaces as unignored.
  const asDir = dirPath.endsWith('/') ? dirPath : `${dirPath}/`;
  try {
    execSync(`git check-ignore -q -- ${asDir}`, {
      cwd: directory,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return 'ignored';
  } catch (e) {
    // check-ignore exits 1 for "not ignored"; anything else is a probe
    // failure.
    return (e as { status?: number })?.status === 1 ? 'unignored' : 'unknown';
  }
}

export type PathHeadStatus = 'committed' | 'absent' | 'unknown';

// Whether HEAD's tree, not the index, has an entry at the `directory`-relative
// `path`. An unborn HEAD has none; 'unknown' means git failed.
export function getPathHeadStatus(
  path: string,
  directory: string
): PathHeadStatus {
  const options = {
    encoding: 'utf8' as const,
    cwd: directory,
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  };
  try {
    execFileSync('git', ['rev-parse', '--verify', '-q', 'HEAD'], options);
  } catch (e) {
    // --verify -q exits 1 for a ref that does not resolve: an unborn HEAD.
    return (e as { status?: number })?.status === 1 ? 'absent' : 'unknown';
  }
  try {
    const entries = execFileSync(
      'git',
      ['ls-tree', '--name-only', 'HEAD', '--', path],
      options
    );
    return entries.trim() === '' ? 'absent' : 'committed';
  } catch {
    return 'unknown';
  }
}

// Returns a content-sensitive sha1 snapshot of the working tree state for
// before/after comparison. Hashes three probes:
//   1. `git diff HEAD` with defensive flags — every byte of tracked-file
//      changes. `--no-ext-diff` / `--no-textconv` neuter user/repo driver
//      overrides so output is deterministic; `--binary` keeps binary
//      edits from collapsing to "Binary files differ".
//   2. `git status --porcelain=v1 -uall` — untracked paths the diff
//      omits. `-uall` expands untracked directories per-file.
//   3. Untracked file content bytes — so a same-path content edit on an
//      already-untracked file does not collapse against the baseline.
//
// Each probe is wrapped independently with a failure sentinel so a
// single-sided git error (e.g. `git diff HEAD` on an initial-commit-less
// repo) cannot mask surviving signal from the others.
export function getUncommittedChangesSnapshot(directory?: string): string {
  const hasher = crypto.createHash('sha1');
  const cwd = directory ?? process.cwd();
  const execOpts = {
    encoding: 'utf8' as const,
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  };

  let diffOutput: string;
  try {
    diffOutput = execSync(
      'git diff HEAD --no-color --no-ext-diff --no-textconv --binary',
      execOpts
    );
  } catch {
    diffOutput = '<diff-unavailable>';
  }
  hasher.update('diff:').update(diffOutput).update('\0');

  let statusOutput: string;
  try {
    statusOutput = execSync('git status --porcelain=v1 -uall', execOpts);
  } catch {
    statusOutput = '<status-unavailable>';
  }
  hasher.update('status:').update(statusOutput).update('\0');

  let untrackedRaw: string;
  try {
    untrackedRaw = execSync(
      'git ls-files --others --exclude-standard -z',
      execOpts
    );
  } catch {
    untrackedRaw = '';
  }
  const untrackedPaths = untrackedRaw.split('\0').filter(Boolean).sort();
  hasher.update('untracked:');
  for (const p of untrackedPaths) {
    hasher.update(p).update('\0');
    try {
      hasher.update(fs.readFileSync(join(cwd, p)));
    } catch {
      hasher.update('<file-unreadable>');
    }
    hasher.update('\0');
  }

  return hasher.digest('hex');
}

export function commitChanges(
  commitMessage: string,
  directory?: string
): string | null {
  try {
    execSync('git add -A', {
      encoding: 'utf8',
      stdio: 'pipe',
      cwd: directory,
      windowsHide: true,
    });
    execSync('git commit --no-verify -F -', {
      encoding: 'utf8',
      stdio: 'pipe',
      input: commitMessage,
      cwd: directory,
      windowsHide: true,
    });
  } catch (err) {
    if (directory) {
      // We don't want to throw during create-nx-workspace
      // because maybe there was an error when setting up git
      // initially.
      // Required here, not imported: `logger` reaches `daemon/*`, and this
      // module is on the import path of `cache-directory`, whose bindings
      // `daemon/tmp-dir.ts` reads at module scope. A static import would make
      // that a cycle. This is the only logger use in the file.
      const { logger }: typeof import('./logger') = require('./logger');
      logger.verbose(`Git may not be set up correctly for this new workspace.
        ${err}`);
    } else {
      const stderr =
        typeof err === 'object' && err !== null && 'stderr' in err
          ? err.stderr
          : undefined;
      throw new Error(`Error committing changes:\n${stderr}`);
    }
  }

  return getLatestCommitSha(directory);
}

/**
 * Throws on git failure with the real stderr attached. Use this when the
 * caller needs to distinguish hook rejection / GPG signing failures / LFS
 * lock errors from a successful no-op. Callers should pre-check
 * `hasUncommittedChanges` to avoid the "nothing to commit" rejection
 * (which `git commit` exits non-zero for).
 *
 * Returns `null` (rather than throwing) when the commit itself succeeded
 * but `git rev-parse HEAD` failed transiently — by contract the diff is
 * no longer in the working tree, so callers must NOT report it as such.
 *
 * `excludePaths` are `directory`-relative paths the commit must not capture,
 * whatever the ignore rules say. Their working-tree files are left intact;
 * only their index entries are put back to HEAD's state. Paths come from
 * callers' own constants, never from user input.
 */
export function tryCommitChanges(
  commitMessage: string,
  directory: string,
  excludePaths: string[] = []
): string | null {
  try {
    for (const { command, input } of commitCommands(
      commitMessage,
      excludePaths
    )) {
      execSync(command, {
        encoding: 'utf8',
        stdio: 'pipe',
        input,
        cwd: directory,
        windowsHide: true,
      });
    }
  } catch (err) {
    throw commitFailure(err);
  }
  return getLatestCommitSha(directory);
}

/**
 * `tryCommitChanges` for a process that has to stay responsive while git
 * runs: a signing prompt or a hook can hold the commit for minutes.
 * `withoutTerminal` is for a caller sharing the terminal with another program:
 * git runs without it (see `spawnWithoutTerminal`), so such a prompt fails the
 * commit instead.
 */
export async function tryCommitChangesAsync(
  commitMessage: string,
  directory: string,
  excludePaths: string[] = [],
  { withoutTerminal = false }: { withoutTerminal?: boolean } = {}
): Promise<string | null> {
  try {
    for (const { command, input } of commitCommands(
      commitMessage,
      excludePaths
    )) {
      await execAsync(command, directory, input, withoutTerminal);
    }
  } catch (err) {
    throw commitFailure(err);
  }
  return getLatestCommitSha(directory);
}

function commitCommands(
  commitMessage: string,
  excludePaths: string[]
): { command: string; input?: string }[] {
  return [
    { command: 'git add -A' },
    // Exclusion happens as an unstage rather than an add-time pathspec:
    // `git add` refuses a pathspec naming an ignored directory (exit 1) even
    // as an exclusion, and an add-time pathspec cannot cover entries that
    // were already staged before this call. The reset is relative to cwd, so
    // a workspace nested inside a larger repo excludes its own path; a path
    // with no index entry is a quiet no-op, unborn HEAD included.
    ...excludePaths.map((excludePath) => ({
      command: `git reset -q -- "${excludePath}"`,
    })),
    { command: 'git commit --no-verify -F -', input: commitMessage },
  ];
}

function commitFailure(err: unknown): Error {
  const stderr = (err as { stderr?: Buffer | string })?.stderr?.toString();
  const stdout = (err as { stdout?: Buffer | string })?.stdout?.toString();
  const detail = [stderr, stdout]
    .map((s) => s?.trim())
    .filter(Boolean)
    .join('\n');
  // `{ cause }` preserves structured fields (.signal, .status, .code)
  // for callers to inspect; otherwise only stderr/stdout text survives.
  return new Error(
    detail || (err instanceof Error ? err.message : String(err)),
    { cause: err }
  );
}

function execAsync(
  command: string,
  cwd: string,
  input: string | undefined,
  withoutTerminal: boolean
) {
  return new Promise<void>((res, rej) => {
    // The streams ride on the error as `execSync` reports them, so
    // `commitFailure` shapes both the same way.
    const settle = (err: Error | null, stdout: string, stderr: string) =>
      err ? rej(Object.assign(err, { stdout, stderr })) : res();
    const child = withoutTerminal
      ? collectOutput(spawnWithoutTerminal(command, { cwd }), command, settle)
      : exec(command, { encoding: 'utf8', cwd, windowsHide: true }, settle);
    // Closed for every command, since `git commit -F -` reads to end of
    // input. A child that exits before reading raises EPIPE here, which the
    // exit callback already reports.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });
}

// What `exec` reports through its callback; `exec` itself ignores `detached`.
function collectOutput(
  child: ChildProcess,
  command: string,
  done: (err: Error | null, stdout: string, stderr: string) => void
): ChildProcess {
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
  child.stderr?.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  child.once('error', (err) => done(err, stdout, stderr));
  child.once('close', (code, signal) =>
    done(
      code === 0
        ? null
        : Object.assign(new Error(`Command failed: ${command}`), {
            code,
            signal,
          }),
      stdout,
      stderr
    )
  );
  return child;
}

/**
 * `git reset --hard <ref>` then `git clean -fd`, sparing the
 * `directory`-relative `keepPaths`, staged or not. A kept path `ref` tracks
 * comes back at `ref`'s version. Throws with git's stderr when git fails.
 * `ref` is a sha a caller validated with `GIT_SHA`, never user input.
 */
export function resetWorkingTree(
  ref: string,
  keepPaths: string[],
  directory: string
): void {
  // `git clean -e` takes ignore patterns, which resolve from the repository
  // root whatever the cwd, and match at any depth when they hold no slash.
  const prefix = getGitRootRelativePath(directory);
  if (prefix === null) {
    throw new Error(`${directory} is not inside a git repository.`);
  }
  const keepPatterns = keepPaths.map(
    (keepPath) => `/${posix.join(prefix, keepPath).replace(/[\\*?[]/g, '\\$&')}`
  );
  const options = {
    encoding: 'utf8' as const,
    stdio: 'pipe' as const,
    cwd: directory,
    windowsHide: true,
  };
  // `reset --hard` deletes a kept path staged since `ref`, so its index entry
  // goes back to `ref` first, leaving it untracked for the clean to skip.
  execFileSync('git', ['reset', '-q', ref, '--', ...keepPaths], options);
  execFileSync('git', ['reset', '--hard', ref], options);
  execFileSync(
    'git',
    ['clean', '-fd', ...keepPatterns.flatMap((pattern) => ['-e', pattern])],
    options
  );
}

export function getLatestCommitSha(directory?: string): string | null {
  try {
    return execSync('git rev-parse HEAD', {
      encoding: 'utf8',
      stdio: 'pipe',
      windowsHide: true,
      cwd: directory,
    }).trim();
  } catch {
    return null;
  }
}

/**
 * The shape of a recorded `git rev-parse` output: 40 hex chars, or 64 in a
 * sha256 repository. Anything a caller persists and later interpolates into a
 * command line has to be checked against this first.
 */
export const GIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export type AncestorStatus = 'ancestor' | 'not-ancestor' | 'unknown';

/**
 * Whether `ancestor` is reachable from `descendant`. 'unknown' means the
 * answer could not be established (invalid input, not a repository, a commit
 * git does not know), which is distinct from a verified 'not-ancestor'.
 */
export function getAncestorStatus(
  ancestor: string,
  descendant: string,
  directory?: string
): AncestorStatus {
  if (!GIT_SHA.test(ancestor) || !GIT_SHA.test(descendant)) {
    return 'unknown';
  }
  try {
    execSync(`git merge-base --is-ancestor ${ancestor} ${descendant}`, {
      stdio: 'pipe',
      windowsHide: true,
      cwd: directory,
    });
    return 'ancestor';
  } catch (e) {
    // Exit 1 is git's verified "no"; anything else is a failed probe.
    return (e as { status?: number })?.status === 1
      ? 'not-ancestor'
      : 'unknown';
  }
}

/**
 * Whether `ancestor` is reachable from `descendant`, i.e. resetting to
 * `descendant` keeps `ancestor` in history. Returns false when the answer
 * cannot be established (invalid input, not a repository, unknown commits),
 * so callers treat an unverifiable commit as not preserved.
 */
export function isAncestorCommit(
  ancestor: string,
  descendant: string,
  directory?: string
): boolean {
  return getAncestorStatus(ancestor, descendant, directory) === 'ancestor';
}
