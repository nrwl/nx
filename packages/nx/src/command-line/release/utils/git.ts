/**
 * Special thanks to changelogen for the original inspiration for many of these utilities:
 * https://github.com/unjs/changelogen
 */
import { relative } from 'node:path';
import {
  coerce as semverCoerce,
  gte as semverGte,
  prerelease as semverPrerelease,
} from 'semver';
import { interpolateReleaseConfig } from './interpolate-release-config';
import { assertValidGitRevision } from '../../../utils/git-revision';
import { redactUrlCredentials } from '../../../utils/redact-url-credentials';
import { workspaceRoot } from '../../../utils/workspace-root';
import { execCommand } from './exec-command';
import type { CheckAllBranchesWhen, RepoGitTags } from './repository-git-tags';
import { isPrerelease } from './shared';

export interface GitCommitAuthor {
  name: string;
  email: string;
}

export interface RawGitCommit {
  message: string;
  body: string;
  shortHash: string;
  author: GitCommitAuthor;
  /** Git's --name-status output, free of commit-author text. */
  nameStatus?: string;
}

export interface Reference {
  type: 'hash' | 'issue' | 'pull-request';
  value: string;
}

export interface GitTagAndVersion {
  tag: string;
  extractedVersion: string;
}

export interface GitCommit extends RawGitCommit {
  description: string;
  type: string;
  scope: string;
  references: Reference[];
  authors: GitCommitAuthor[];
  isBreaking: boolean;
  affectedFiles: string[];
  revertedHashes: string[];
}

export interface GetLatestGitTagForPatternOptions {
  checkAllBranchesWhen?: CheckAllBranchesWhen;
  preid?: string;
  requireSemver: boolean;
  strictPreid: boolean;
}

function escapeRegExp(string: string) {
  return string.replace(/[/\-\\^$*+?.()|[\]{}]/g, '\\$&');
}

// https://semver.org/#is-there-a-suggested-regular-expression-regex-to-check-a-semver-string
const SEMVER_REGEX =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/g;

/**
 * Characters that are invalid in git ref names according to git-check-ref-format.
 * Note: We don't include ':' here as we handle it specially (replace with '/').
 */
const GIT_INVALID_REF_CHARS_REGEX = /[\x00-\x1f\x7f ~^?*\[\\]/g;

/**
 * Sanitizes a project name to be valid for use in git tag names.
 *
 * Git tag names have specific restrictions per git-check-ref-format.
 * This function handles:
 * - Colons (:) - replaced with slashes (/) for Gradle-style module paths
 * - Other invalid characters - replaced with hyphens (-)
 * - Consecutive slashes - collapsed to single slash
 * - Leading/trailing slashes - removed
 * - Consecutive dots - replaced with single dot
 *
 * @param name - The project name to sanitize
 * @returns The sanitized name suitable for git tags
 */
export function sanitizeProjectNameForGitTag(name: string): string {
  return (
    name
      // Replace colons with slashes (for Gradle module paths like :common:lib)
      .replace(/:/g, '/')
      // Replace other git-invalid characters with hyphens
      .replace(GIT_INVALID_REF_CHARS_REGEX, '-')
      // Collapse consecutive slashes to single slash
      .replace(/\/+/g, '/')
      // Collapse consecutive dots (invalid in git refs)
      .replace(/\.{2,}/g, '.')
      // Remove leading slashes
      .replace(/^\/+/, '')
      // Remove trailing slashes
      .replace(/\/+$/, '')
  );
}

/**
 * Extract the tag and version from a tag string
 *
 * @param tag - The tag string to extract the tag and version from
 * @param tagRegexp - The regex to use to extract the tag and version from the tag string
 *
 * @returns The tag and version
 */
export function extractTagAndVersion(
  tag: string,
  tagRegexp: string,
  options: GetLatestGitTagForPatternOptions
): GitTagAndVersion {
  const { requireSemver } = options;

  const match = tag.match(tagRegexp);
  if (!match) {
    throw new Error(`Tag "${tag}" does not match pattern "${tagRegexp}"`);
  }
  const [latestMatchingTag, ...rest] = match;
  let version = requireSemver
    ? rest.filter((r) => {
        return r.match(SEMVER_REGEX);
      })[0]
    : rest[0];

  return {
    tag: latestMatchingTag,
    extractedVersion: version ?? null,
  };
}

/**
 * Get the latest git tag for the configured release tag pattern.
 *
 * This function will:
 * - Get all tags from the git repo, sorted by version
 * - Filter the tags into a list with SEMVER-compliant tags, matching the release tag pattern
 * - If a preid is provided, prioritise tags for that preid, then semver tags without a preid
 * - If no preid is provided, search only for stable semver tags (i.e. no pre-release or build metadata)
 *
 * @param releaseTagPattern - The pattern to filter the tags list by
 * @param additionalInterpolationData - Additional data used when interpolating the release tag pattern
 * @param options - The options to use when getting the latest git tag for the pattern
 *
 * @returns The tag and version
 */
export async function getLatestGitTagForPattern(
  releaseTagPattern: string,
  additionalInterpolationData = {},
  resolveTags: RepoGitTags['resolveTags'],
  options: GetLatestGitTagForPatternOptions
): Promise<GitTagAndVersion | null> {
  const { requireSemver, strictPreid, preid, checkAllBranchesWhen } = options;

  // Outside the try: an invalid pattern must fail, not read as "no tags"
  const interpolatedTagPattern = interpolateReleaseConfig(releaseTagPattern, {
    version: '%v%',
    projectName: '%p%',
    releaseGroupName: '%rg%',
    ...additionalInterpolationData,
  });

  try {
    let tags: string[] = await resolveTags(checkAllBranchesWhen);

    if (!tags.length) {
      return null;
    }

    const tagRegexp = `^${escapeRegExp(interpolatedTagPattern)
      .replace('%v%', '(.+)')
      .replace('%p%', '(.+)')
      .replace('%rg%', '(.+)')}`;

    const matchingTags = tags.filter((tag) => {
      if (requireSemver) {
        // Match against Semver Regex when using semverVersioning to ensure only valid semver tags are matched
        const match = tag.match(tagRegexp);
        return !!match && match.some((r) => r.match(SEMVER_REGEX));
      } else {
        return !!tag.match(tagRegexp);
      }
    });

    if (!matchingTags.length) {
      return null;
    }

    if (!strictPreid) {
      // If not using strict preid, we can just return the first matching tag
      return extractTagAndVersion(matchingTags[0], tagRegexp, options);
    }

    // Find stable release tags
    const stableReleaseTags = matchingTags.filter((tag) => {
      const matches = tag.match(tagRegexp);
      if (!matches) return false;
      const [, version] = matches;
      return version && !isPrerelease(version);
    });

    if (preid && preid.length > 0) {
      // When a preid is provided, find tags matching that preid
      const preidReleaseTags = matchingTags.filter((tag) => {
        const match = tag.match(tagRegexp);
        if (!match) return false;

        const version = match.find((part) => part.match(SEMVER_REGEX));
        return (
          version &&
          semverPrerelease(version)?.join('.').startsWith(`${preid}.`)
        );
      });

      // If both preid and stable tags exist, compare them to determine which is truly "latest"
      if (preidReleaseTags.length > 0 && stableReleaseTags.length > 0) {
        const preidResult = extractTagAndVersion(
          preidReleaseTags[0],
          tagRegexp,
          options
        );
        const stableResult = extractTagAndVersion(
          stableReleaseTags[0],
          tagRegexp,
          options
        );

        // Get the base version of the preid release (e.g., "1.2.4" from "1.2.4-alpha.1")
        const preidBaseVersion = semverCoerce(
          preidResult.extractedVersion
        )?.version;
        const stableVersion = stableResult.extractedVersion;

        // If the stable version is >= the preid's base version, use the stable tag
        // This handles the case where a stable release was made after the prerelease
        // (e.g., 1.1.1 stable was released after 1.1.0-alpha.3)
        if (
          preidBaseVersion &&
          stableVersion &&
          semverGte(stableVersion, preidBaseVersion)
        ) {
          return stableResult;
        }

        // Otherwise, use the preid tag (prerelease's base is ahead of stable)
        return preidResult;
      }

      // If only preid tags exist (no stable), use the latest preid tag
      if (preidReleaseTags.length > 0) {
        return extractTagAndVersion(preidReleaseTags[0], tagRegexp, options);
      }

      // If no matching preid tags, fall through to find stable tags below
    }

    // If there are stable release tags, use the latest one
    if (stableReleaseTags.length > 0) {
      return extractTagAndVersion(stableReleaseTags[0], tagRegexp, options);
    }

    // Otherwise return null
    return null;
  } catch {
    return null;
  }
}

export async function getGitDiff(
  from: string | undefined,
  to = 'HEAD'
): Promise<RawGitCommit[]> {
  if (from) {
    assertValidGitRevision(from);
  }
  assertValidGitRevision(to);

  let range = '';
  if (!from || from === to) {
    range = to;
  } else {
    range = `${from}..${to}`;
  }

  // Git rejects NUL in commit messages, so commit text cannot forge a field boundary.
  // Each commit prints a fixed number of fields; --name-status lands in the last one.
  const fieldsPerCommit = 6;
  // https://git-scm.com/docs/pretty-formats
  const args = [
    '--no-pager',
    'log',
    range,
    `--pretty="%x00%s%x00%h%x00%an%x00%ae%x00%b"%x00`,
    '--name-status',
  ];
  // Support cases where the nx workspace root is located at a nested path within the git repo
  const relativePath = await getGitRootRelativePath();
  if (relativePath) {
    args.push(`--relative=${relativePath}`);
  }

  const r = await execCommand('git', args);

  const fields = r.split('\0').slice(1);
  const commits: RawGitCommit[] = [];
  for (let i = 0; i + fieldsPerCommit <= fields.length; i += fieldsPerCommit) {
    const [message, shortHash, authorName, authorEmail, body, nameStatus] =
      fields.slice(i, i + fieldsPerCommit);
    commits.push({
      message,
      shortHash,
      author: { name: authorName, email: authorEmail },
      body: body + nameStatus,
      nameStatus,
    });
  }
  return commits;
}

async function getUnstagedDeletions(
  files: string[],
  cwd: string
): Promise<string[]> {
  const result = await execCommand(
    'git',
    ['ls-files', '--deleted', '-z', '--', ...files],
    { cwd }
  );
  return result.split('\0').filter(Boolean);
}

export async function gitAdd({
  changedFiles,
  deletedFiles,
  dryRun,
  verbose,
  logFn,
  cwd,
}: {
  changedFiles?: string[];
  deletedFiles?: string[];
  dryRun?: boolean;
  verbose?: boolean;
  cwd?: string;
  logFn?: (...messages: string[]) => void;
}): Promise<string | undefined> {
  logFn = logFn || console.log;
  // Default to running git add related commands from the workspace root
  cwd = cwd || workspaceRoot;

  let ignoredFiles: string[] = [];
  let filesToAdd: string[] = [];
  for (const f of changedFiles ?? []) {
    const isFileIgnored = await isIgnored(f, cwd);
    if (isFileIgnored) {
      ignoredFiles.push(f);
    } else {
      filesToAdd.push(f);
    }
  }

  const deletedFilesToCheck: string[] = [];
  for (const f of deletedFiles ?? []) {
    const isFileIgnored = await isIgnored(f, cwd);
    if (isFileIgnored) {
      ignoredFiles.push(f);
    } else {
      deletedFilesToCheck.push(f);
    }
  }
  if (dryRun) {
    filesToAdd.push(...deletedFilesToCheck);
  } else if (deletedFilesToCheck.length > 0) {
    // git add fails on a missing path the index no longer tracks
    filesToAdd.push(...(await getUnstagedDeletions(deletedFilesToCheck, cwd)));
  }

  if (verbose && ignoredFiles.length) {
    logFn(`Will not add the following files because they are ignored by git:`);
    ignoredFiles.forEach((f) => logFn(f));
  }

  if (!filesToAdd.length) {
    if (!dryRun) {
      logFn('\nNo files to stage. Skipping git add.');
    }
    // if this is a dry run, it's possible that there would have been actual files to add, so it's deceptive to say "No files to stage".
    return;
  }

  const commandArgs = ['add', ...filesToAdd];
  const message = dryRun
    ? `Would stage files in git with the following command, but --dry-run was set:`
    : `Staging files in git with the following command:`;
  if (verbose) {
    logFn(message);
    logFn(`git ${commandArgs.join(' ')}`);
  }
  if (dryRun) {
    return;
  }
  return execCommand('git', commandArgs, {
    cwd,
  });
}

async function isIgnored(filePath: string, cwd: string): Promise<boolean> {
  try {
    // This command will error if the file is not ignored
    await execCommand('git', ['check-ignore', filePath], {
      cwd,
    });
    return true;
  } catch {
    return false;
  }
}

export async function gitCommit({
  messages,
  additionalArgs,
  dryRun,
  verbose,
  logFn,
}: {
  messages: string[];
  additionalArgs?: string | string[];
  dryRun?: boolean;
  verbose?: boolean;
  logFn?: (message: string) => void;
}): Promise<string | undefined> {
  logFn = logFn || console.log;

  const commandArgs = ['commit'];
  for (const message of messages) {
    commandArgs.push('--message', message);
  }
  if (additionalArgs) {
    if (Array.isArray(additionalArgs)) {
      commandArgs.push(...additionalArgs);
    } else {
      commandArgs.push(...additionalArgs.split(' '));
    }
  }

  if (verbose) {
    logFn(
      dryRun
        ? `Would commit all previously staged files in git with the following command, but --dry-run was set:`
        : `Committing files in git with the following command:`
    );
    logFn(`git ${commandArgs.join(' ')}`);
  }

  if (dryRun) {
    return;
  }

  let hasStagedFiles = false;
  try {
    // This command will error if there are staged changes
    await execCommand('git', ['diff-index', '--quiet', 'HEAD', '--cached']);
  } catch {
    hasStagedFiles = true;
  }

  if (!hasStagedFiles) {
    logFn('\nNo staged files found. Skipping commit.');
    return;
  }

  return execCommand('git', commandArgs);
}

export async function gitTag({
  tag,
  message,
  additionalArgs,
  dryRun,
  verbose,
  logFn,
}: {
  tag: string;
  message?: string;
  additionalArgs?: string | string[];
  dryRun?: boolean;
  verbose?: boolean;
  logFn?: (message: string) => void;
}): Promise<string | undefined> {
  logFn = logFn || console.log;

  const commandArgs = [
    'tag',
    // Create an annotated tag (recommended for releases here: https://git-scm.com/docs/git-tag)
    '--annotate',
    tag,
    '--message',
    message || tag,
  ];
  if (additionalArgs) {
    if (Array.isArray(additionalArgs)) {
      commandArgs.push(...additionalArgs);
    } else {
      commandArgs.push(...additionalArgs.split(' '));
    }
  }

  if (verbose) {
    logFn(
      dryRun
        ? `Would tag the current commit in git with the following command, but --dry-run was set:`
        : `Tagging the current commit in git with the following command:`
    );
    logFn(`git ${commandArgs.join(' ')}`);
  }

  if (dryRun) {
    return;
  }

  try {
    return await execCommand('git', commandArgs);
  } catch (err) {
    throw new Error(`Unexpected error when creating tag ${tag}:\n\n${err}`);
  }
}

export async function gitPush({
  gitRemote,
  dryRun,
  verbose,
  additionalArgs,
}: {
  gitRemote?: string;
  dryRun?: boolean;
  verbose?: boolean;
  additionalArgs?: string | string[];
}) {
  const commandArgs = [
    'push',
    // NOTE: It's important we use --follow-tags, and not --tags, so that we are precise about what we are pushing
    '--follow-tags',
    '--no-verify',
    '--atomic',
    // Set custom git remote if provided
    ...(gitRemote ? [gitRemote] : []),
  ];
  if (additionalArgs) {
    if (Array.isArray(additionalArgs)) {
      commandArgs.push(...additionalArgs);
    } else {
      commandArgs.push(...additionalArgs.split(' '));
    }
  }

  if (verbose) {
    console.log(
      dryRun
        ? `Would push the current branch to the remote with the following command, but --dry-run was set:`
        : `Pushing the current branch to the remote with the following command:`
    );
    console.log(redactUrlCredentials(`git ${commandArgs.join(' ')}`));
  }

  if (dryRun) {
    return;
  }

  try {
    await execCommand('git', commandArgs);
  } catch (err) {
    throw new Error(redactUrlCredentials(`Unexpected git push error: ${err}`));
  }
}

export function parseCommits(commits: RawGitCommit[]): GitCommit[] {
  return commits
    .map((commit) => parseGitCommit(commit))
    .filter((commit): commit is GitCommit => commit !== null);
}

export function parseConventionalCommitsMessage(message: string): {
  type: string;
  scope: string;
  description: string;
  breaking: boolean;
} | null {
  const match = message.match(ConventionalCommitRegex);
  if (!match) {
    return {
      type: '__INVALID__',
      scope: '',
      description: message,
      breaking: false,
    };
  }

  return {
    type: match.groups?.type || '',
    scope: match.groups?.scope || '',
    description: match.groups?.description || '',
    breaking: Boolean(match.groups?.breaking),
  };
}

export function extractReferencesFromCommit(commit: RawGitCommit): Reference[] {
  const references: Reference[] = [];

  // Extract GitHub style PR references from commit message
  for (const m of commit.message.matchAll(PullRequestRE)) {
    references.push({ type: 'pull-request', value: m[1] });
  }

  // Extract GitLab style merge request references from commit body
  for (const m of commit.body.matchAll(GitLabMergeRequestRE)) {
    if (m[1]) {
      references.push({ type: 'pull-request', value: m[1] });
    }
  }

  // Extract issue references from commit message
  for (const m of commit.message.matchAll(IssueRE)) {
    if (!references.some((i) => i.value === m[1])) {
      references.push({ type: 'issue', value: m[1] });
    }
  }

  // Extract issue references from commit body, only when linked via a closing
  // keyword so that other repos' issue numbers mentioned in prose are not
  // picked up (e.g. "web-infra-dev/rspack#2292")
  for (const m of commit.body.matchAll(IssueClosingKeywordRE)) {
    if (!references.some((i) => i.value === m[1])) {
      references.push({ type: 'issue', value: m[1] });
    }
  }

  // Add commit hash reference
  references.push({ value: commit.shortHash, type: 'hash' });

  return references;
}

function getAllAuthorsForCommit(commit: RawGitCommit): GitCommitAuthor[] {
  const authors: GitCommitAuthor[] = [commit.author];
  // Additional authors can be specified in the commit body (depending on the VCS provider)
  for (const line of commit.body.split(LineTerminatorRE)) {
    const coAuthor = parseCoAuthoredByLine(line);
    if (coAuthor) {
      authors.push(coAuthor);
    }
  }
  return authors;
}

// Parsed with string scans rather than a regex to stay linear on long lines.
function parseCoAuthoredByLine(line: string): GitCommitAuthor | null {
  const prefix = CoAuthoredByRE.exec(line);
  if (!prefix) {
    return null;
  }
  const value = line.slice(prefix.index + prefix[0].length);
  const emailEnd = value.lastIndexOf('>');
  const emailStart = emailEnd < 2 ? -1 : value.lastIndexOf('<', emailEnd - 2);
  if (emailStart < 1) {
    return null;
  }
  return {
    name: value.slice(0, emailStart).trim(),
    email: value.slice(emailStart + 1, emailEnd).trim(),
  };
}

// https://www.conventionalcommits.org/en/v1.0.0/
// https://regex101.com/r/FSfNvA/1
const ConventionalCommitRegex =
  /^(?<type>[^\s():!]+)(?:\s*\((?<scope>.+?)\))?(?<breaking>!)?: (?<description>.+)$/u;
const BreakingChangeTokenRE = /BREAKING[ -]CHANGE:/;
const CoAuthoredByRE = /co-authored-by:/i;
const LineTerminatorRE = /\r\n|[\n\r\u2028\u2029]/;
// GitHub style PR references
const PullRequestRE = /\([ a-z]*(#\d+)\s*\)/gm;
// GitLab style merge request references
const GitLabMergeRequestRE = /See merge request (?:[a-z0-9._/-]+)?(![\d]+)/gim;
const IssueRE = /(#\d+)/gm;
// GitHub style issue closing keywords, e.g. "Fixes #1234"
const IssueClosingKeywordRE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(#\d+)/gim;
const ChangedFileRegex = /(A|M|D|R\d*|C\d*)\t([^\t\n]*)\t?(.*)?/gm;
const RevertHashRE = /This reverts commit (?<hash>[\da-f]{40})./gm;

export function parseVersionPlanCommit(commit: RawGitCommit): {
  references: Reference[];
  authors: GitCommitAuthor[];
} {
  return {
    references: extractReferencesFromCommit(commit),
    authors: getAllAuthorsForCommit(commit),
  };
}

export function parseGitCommit(commit: RawGitCommit): GitCommit | null {
  const parsedMessage = parseConventionalCommitsMessage(commit.message);
  if (!parsedMessage) {
    return null;
  }

  const scope = parsedMessage.scope;
  const isBreaking =
    parsedMessage.breaking || BreakingChangeTokenRE.test(commit.body);
  let description = parsedMessage.description;

  // Extract issue and PR references from the commit
  const references = extractReferencesFromCommit(commit);

  // Remove GitHub style references from description (NOTE: GitLab style references only seem to appear in the body, so we don't need to remove them here)
  description = description.replace(PullRequestRE, '').trim();

  let type = parsedMessage.type;
  // Extract any reverted hashes, if applicable
  const revertedHashes: string[] = [];
  const matchedHashes = commit.body.matchAll(RevertHashRE);
  for (const matchedHash of matchedHashes) {
    revertedHashes.push(matchedHash[1]);
  }
  if (revertedHashes.length) {
    type = 'revert';
    description = commit.message;
  }

  // Find all authors
  const authors = getAllAuthorsForCommit(commit);

  const affectedFiles = Array.from(
    (commit.nameStatus ?? '').matchAll(ChangedFileRegex)
  ).reduce(
    (prev, [, , file1, file2]: RegExpExecArray) =>
      // file2 only exists for some change types, such as renames
      file2
        ? [...prev, unquoteGitPath(file1), unquoteGitPath(file2)]
        : [...prev, unquoteGitPath(file1)],
    [] as string[]
  );

  return {
    ...commit,
    authors,
    description,
    type,
    scope,
    references,
    isBreaking,
    revertedHashes,
    affectedFiles,
  };
}

const GitPathEscapes: Record<string, string> = {
  a: '\x07',
  b: '\b',
  t: '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
};

/**
 * Git quotes a path that contains non-ASCII bytes, quotes, backslashes or
 * control characters like a C string, with other bytes in octal:
 * `"libs/gr\303\266\303\237e/index.ts"` is `libs/größe/index.ts`.
 */
function unquoteGitPath(path: string): string {
  if (!path.startsWith('"')) {
    return path;
  }
  // An octal escape is one byte of a UTF-8 character, so work on bytes
  const bytes = Buffer.from(path.slice(1, -1))
    .toString('latin1')
    .replace(/\\([0-7]{3}|.)/g, (_, escape: string) =>
      escape.length === 3
        ? String.fromCharCode(parseInt(escape, 8))
        : (GitPathEscapes[escape] ?? escape)
    );
  return Buffer.from(bytes, 'latin1').toString();
}

export async function getCommitHash(ref: string) {
  assertValidGitRevision(ref);
  try {
    return (await execCommand('git', ['rev-parse', '--verify', ref])).trim();
  } catch (e) {
    throw new Error(`Unknown revision: ${ref}`);
  }
}

export async function getFirstGitCommit() {
  try {
    return (
      await execCommand('git', [
        'rev-list',
        '--max-parents=0',
        'HEAD',
        '--first-parent',
      ])
    ).trim();
  } catch (e) {
    throw new Error(`Unable to find first commit in git history`);
  }
}

/**
 * Returns the parent of the first commit that touched the given project root,
 * so that `from..HEAD` ranges include the project's creation commit.
 * Falls back to getFirstGitCommit() if the project history cannot be determined.
 */
export async function getFirstProjectCommit(
  projectRoot: string
): Promise<string> {
  try {
    const result = (
      await execCommand('git', [
        'rev-list',
        '--reverse',
        'HEAD',
        '--first-parent',
        '--',
        projectRoot,
      ])
    ).trim();
    const firstCommit = result.split('\n')[0];

    if (firstCommit) {
      // Return the parent so the creation commit is included in from..to ranges
      try {
        return (
          await execCommand('git', ['rev-parse', `${firstCommit}~1`])
        ).trim();
      } catch {
        // No parent (project was added in the repo's very first commit)
        return firstCommit;
      }
    }
  } catch {
    // fall through to fallback
  }
  return getFirstGitCommit();
}

async function getGitRoot() {
  try {
    return (await execCommand('git', ['rev-parse', '--show-toplevel'])).trim();
  } catch (e) {
    throw new Error('Unable to find git root');
  }
}

let gitRootRelativePath: string;

async function getGitRootRelativePath() {
  if (!gitRootRelativePath) {
    const gitRoot = await getGitRoot();
    gitRootRelativePath = relative(gitRoot, workspaceRoot);
  }
  return gitRootRelativePath;
}
