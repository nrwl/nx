import { createHash } from 'crypto';
import { resolve } from 'path';
import type { NxJsonConfiguration } from '../config/nx-json';
import {
  getFirstCommitSha,
  getGitRootRelativePath,
  getVcsRemoteInfo,
  isShallowRepository,
} from './git-utils';

/**
 * The workspace's identity: the Nx Cloud id when the workspace has one (most
 * stable — it survives repo moves and renames), else the repo key. Null when
 * neither is available. The Nx Cloud id or access token is returned raw, so
 * hash it before it leaves the process.
 */
export function generateWorkspaceId(
  root: string,
  nxJson: NxJsonConfiguration | null
): string | null {
  const nxCloudId = nxJson?.nxCloudId ?? nxJson?.nxCloudAccessToken;
  if (nxCloudId) {
    return nxCloudId;
  }
  return deriveRepoKey(root);
}

/**
 * Derive the stable, unsalted key identifying this workspace in the
 * repoTelemetry registry: `sha256(<repo identity> + '#' + <workspace path
 * relative to the git root>)`.
 *
 * The repo identity is the normalized `domain/slug` from the git remote
 * (protocol-independent: ssh, https, and token-authenticated URLs of the
 * same repo produce the same key), falling back to the first-commit SHA
 * when no remote exists. Returns null when no identity is derivable — not
 * a git repository, or a shallow clone without a remote.
 */
export function deriveRepoKey(directory: string): string | null {
  const fromHost = repoKeyFromHost(directory);
  if (fromHost !== undefined) {
    return fromHost;
  }
  if (inheritedRepoKey?.directory === directory) {
    return inheritedRepoKey.key;
  }
  const identity = getRepoIdentity(directory);
  const key = identity
    ? computeRepoKey(identity, getGitRootRelativePath(directory) ?? '')
    : null;
  process.env.NX_WORKSPACE_REPO_KEY = `${key ?? ''}|${directory}`;
  return key;
}

/**
 * The key a parent nx process derived, read once at load. Without a remote the
 * derivation runs git, and every plugin worker and nested nx would repeat it.
 * Only what was inherited is trusted, so this process still sees a remote that
 * changes under it.
 */
const inheritedRepoKey = readInheritedRepoKey();

function readInheritedRepoKey(): {
  key: string | null;
  directory: string;
} | null {
  const inherited = process.env.NX_WORKSPACE_REPO_KEY;
  if (inherited === undefined) {
    return null;
  }
  const separator = inherited.indexOf('|');
  if (separator === -1) {
    return null;
  }
  return {
    key: inherited.slice(0, separator) || null,
    directory: inherited.slice(separator + 1),
  };
}

/**
 * Set by the host for a traced plugin worker. Deriving the key can start
 * `git`, and a process the worker starts marks its calls as reading the whole
 * environment.
 */
export const REPO_KEY_ENV = 'NX_PLUGIN_WORKER_REPO_KEY';

export function repoKeyForTracedWorker(directory: string): string {
  return JSON.stringify({ directory, repoKey: deriveRepoKey(directory) });
}

function repoKeyFromHost(directory: string): string | null | undefined {
  const raw = process.env.FSTRACE_OUT ? process.env[REPO_KEY_ENV] : undefined;
  if (!raw) {
    return undefined;
  }
  try {
    const fromHost = JSON.parse(raw);
    return resolve(fromHost.directory) === resolve(directory)
      ? fromHost.repoKey
      : undefined;
  } catch {
    return undefined;
  }
}

export function computeRepoKey(identity: string, relativePath: string): string {
  return createHash('sha256')
    .update(`${identity}#${relativePath}`)
    .digest('hex');
}

function getRepoIdentity(directory: string): string | null {
  const remote = getVcsRemoteInfo(directory);
  if (remote) {
    // Hosts route case-insensitively and hold one canonical casing, so a
    // hand-typed remote must key the same as the canonical one the claim
    // flow derives from the host's API.
    return `${remote.domain}/${remote.slug}`.toLowerCase().replace(/\/+$/, '');
  }
  // Without a remote the first commit is the only stable identity, and a
  // shallow clone doesn't have a real one.
  return isShallowRepository(directory) ? null : getFirstCommitSha(directory);
}
