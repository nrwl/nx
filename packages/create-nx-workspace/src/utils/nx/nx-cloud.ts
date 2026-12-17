import { VcsPushStatus } from '../git/git';
import { isCI } from '../ci/is-ci';
import { CLIOutput } from '../output';
import {
  getCompletionMessage,
  getSkippedCloudMessage,
  CompletionMessageKey,
} from './messages';
import { getBannerVariant, getFlowVariant } from './ab-testing';
import { nxVersion } from './nx-version';
import ora from 'ora';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type NxCloud =
  | 'yes'
  | 'github'
  | 'gitlab'
  | 'azure'
  | 'bitbucket-pipelines'
  | 'circleci'
  | 'skip';

export async function connectToNxCloudForTemplate(
  directory: string,
  installationSource: string,
  useGitHub?: boolean
): Promise<string | null> {
  // nx-ignore-next-line
  const { connectToNxCloud } = require(
    require.resolve(
      'nx/src/nx-cloud/generators/connect-to-nx-cloud/connect-to-nx-cloud',
      {
        paths: [directory],
      }
      // nx-ignore-next-line
    )
  ) as typeof import('nx/src/nx-cloud/generators/connect-to-nx-cloud/connect-to-nx-cloud');

  // nx-ignore-next-line
  const { FsTree, flushChanges } = require(
    require.resolve('nx/src/generators/tree', {
      paths: [directory],
      // nx-ignore-next-line
    })
  ) as typeof import('nx/src/generators/tree');

  const tree = new FsTree(directory, false);
  const result = await connectToNxCloud(tree, {
    installationSource,
    directory: '',
    github: useGitHub,
  });

  // Flush the tree changes to disk
  flushChanges(directory, tree.listChanges());

  return result;
}

const NX_CLOUD_LOGIN_ERROR_CODES: unknown[] = [
  'NX_CLOUD_LOGIN_REQUIRED',
  'NX_CLOUD_CLIENT_UNAVAILABLE',
];

export interface NxCloudLoginRequired {
  nxCloudUrl: string;
  reason: 'login-required' | 'client-unavailable';
  /** What nx printed for a client it couldn't use, when it said. */
  detail?: string[];
}

/**
 * Recognises an Nx Cloud that creates workspaces only for logged-in users. The
 * template's own nx throws a coded error, or a bare 401 when it predates that.
 */
export function getNxCloudLoginRequired(
  error: unknown,
  directory: string
): NxCloudLoginRequired | null {
  const e = error as
    | {
        code?: unknown;
        nxCloudUrl?: unknown;
        bodyLines?: unknown;
        status?: unknown;
        response?: { status?: unknown };
      }
    | null
    | undefined;
  if (
    NX_CLOUD_LOGIN_ERROR_CODES.includes(e?.code) &&
    typeof e?.nxCloudUrl === 'string'
  ) {
    if (e.code === 'NX_CLOUD_CLIENT_UNAVAILABLE') {
      return {
        nxCloudUrl: e.nxCloudUrl,
        reason: 'client-unavailable',
        detail:
          Array.isArray(e.bodyLines) &&
          e.bodyLines.every((line) => typeof line === 'string')
            ? e.bodyLines
            : undefined,
      };
    }
    return { nxCloudUrl: e.nxCloudUrl, reason: 'login-required' };
  }
  if (e?.status === 401 || e?.response?.status === 401) {
    return {
      nxCloudUrl: normalizeNxCloudUrl(readNxCloudUrl(directory)),
      reason: 'login-required',
    };
  }
  return null;
}

function readNxCloudUrl(directory: string): string {
  const fromEnv = getNxCloudApiFromEnv();
  if (fromEnv) {
    return fromEnv;
  }
  try {
    const nxJson = JSON.parse(
      readFileSync(join(directory, 'nx.json'), 'utf-8')
    );
    if (typeof nxJson.nxCloudUrl === 'string') {
      return nxJson.nxCloudUrl;
    }
  } catch {}
  return 'https://cloud.nx.app';
}

function getNxCloudApiFromEnv(): string | undefined {
  return process.env.NX_CLOUD_API || process.env.NRWL_API;
}

/** Matches the Nx Cloud client's `normalizeNxCloudUrl`, which `nx login` stores logins under. */
function normalizeNxCloudUrl(url: string): string {
  let normalized = url.trim();
  if (!/^https?:\/\//.test(normalized)) {
    normalized = `https://${normalized}`;
  }
  return normalized.replace(/\/+$/, '').replace(/\/api$/, '');
}

/** `workspacePath` is relative to where the user ran create-nx-workspace; '' when it is there. */
export function getNxCloudLoginRequiredMessage(
  { nxCloudUrl, reason, detail }: NxCloudLoginRequired,
  workspacePath: string
): { title: string; bodyLines: string[] } {
  const apiUrl = getNxCloudApiFromEnv();
  const connectCommand = `  ${apiUrl ? `NX_CLOUD_API=${apiUrl} ` : ''}npx nx@latest connect`;
  const cdLines = workspacePath ? [`  cd ${workspacePath}`] : [];
  if (reason === 'client-unavailable') {
    return {
      title:
        "Your workspace was created, but Nx couldn't load the Nx Cloud client to connect it.",
      bodyLines: detail
        ? [
            ...(workspacePath
              ? [`From the workspace (cd ${workspacePath}):`, '']
              : []),
            ...detail,
          ]
        : [
            `This Nx Cloud instance (${nxCloudUrl}) creates workspaces only for logged-in users, and Nx could not load a client from it that supports logging in. Run:`,
            '',
            ...cdLines,
            connectCommand,
            '',
            'If it fails the same way, ask your Nx Cloud administrator to update the instance.',
          ],
    };
  }
  return {
    title:
      'Your workspace was created, but connecting it to Nx Cloud needs a login.',
    bodyLines: [
      `This Nx Cloud instance (${nxCloudUrl}) creates workspaces only for logged-in users. Run:`,
      '',
      ...cdLines,
      `  npx nx@latest login ${nxCloudUrl}`,
      connectCommand,
      '',
      `No browser? Create a personal access token at ${nxCloudUrl}/profile/tokens, then run:`,
      `  npx nx-cloud configure --personal-access-token=<PAT> --nx-cloud-url=${nxCloudUrl}`,
    ],
  };
}

export function getNxCloudLoginRequiredInfo(
  loginRequired: NxCloudLoginRequired,
  workspacePath: string
): string {
  const out = new CLIOutput(false);
  out.warn(getNxCloudLoginRequiredMessage(loginRequired, workspacePath));
  return out.getOutput();
}

export function readNxCloudToken(directory: string) {
  const nxCloudSpinner = ora(`Checking Nx Cloud setup`).start();
  // nx-ignore-next-line
  const { getCloudOptions } = require(
    require.resolve(
      'nx/src/nx-cloud/utilities/get-cloud-options',
      {
        paths: [directory],
      }
      // nx-ignore-next-line
    )
  ) as typeof import('nx/src/nx-cloud/utilities/get-cloud-options');

  const { accessToken, nxCloudId } = getCloudOptions(directory);
  nxCloudSpinner.succeed('Nx Cloud configuration was successfully added');
  return accessToken || nxCloudId;
}

export async function createNxCloudOnboardingUrl(
  nxCloud: NxCloud,
  token: string | undefined,
  directory: string,
  useGitHub?: boolean
): Promise<string> {
  // nx-ignore-next-line
  const { createNxCloudOnboardingURL } = require(
    require.resolve(
      'nx/src/nx-cloud/utilities/url-shorten',
      {
        paths: [directory],
      }
      // nx-ignore-next-line
    )
  ) as any;

  // Source determines the onboarding flow type
  const source =
    nxCloud === 'yes'
      ? 'create-nx-workspace-success-cache-setup'
      : 'create-nx-workspace-success-ci-setup';

  const meta = JSON.stringify({
    variant: getFlowVariant(),
    nxVersion,
  });

  return createNxCloudOnboardingURL(
    source,
    token,
    meta,
    false,
    useGitHub ??
      (nxCloud === 'yes' || nxCloud === 'github' || nxCloud === 'circleci'),
    directory
  );
}

export async function getNxCloudInfo(
  connectCloudUrl: string,
  pushedToVcs: VcsPushStatus,
  completionMessageKey?: CompletionMessageKey,
  workspaceName?: string
) {
  const out = new CLIOutput(false);
  // Get the banner variant based on the cloud URL
  // Enterprise URLs automatically get variant 0 (plain link)
  const bannerVariant = getBannerVariant(connectCloudUrl);
  const message = getCompletionMessage(
    completionMessageKey,
    connectCloudUrl,
    pushedToVcs,
    workspaceName,
    bannerVariant
  );

  // Variant 2 (deferred connection): No title, just output the banner directly
  // without the NX badge since nothing was actually configured
  if (!message.title) {
    out.addNewline();
    out.writeLines(message.bodyLines ?? []);
  } else {
    out.success(message);
  }
  return out.getOutput();
}

export function getSkippedNxCloudInfo() {
  const out = new CLIOutput(false);
  out.success(getSkippedCloudMessage());
  return out.getOutput();
}

export function openCloudSetupUrl(opts: {
  connectUrl: string;
  workspaceDirectory: string;
}): void {
  if (isCI()) {
    return;
  }

  try {
    // Open through the workspace's own Nx rather than bundling a second opener
    // here. Only the preset flow installs this CLI's version — `--template` and
    // third-party presets install whatever Nx *they* pin, which may predate
    // `openUrl`, so the optional call no-ops. The banner printed after this
    // carries the URL either way.
    //
    // Load the bindings directly: `nx/src/native` is a loader shim that copies
    // the multi-MB .node into a cache and loads the copy. The key is derived from
    // cwd, which here is the parent of the new workspace, so nothing ever reuses
    // it. Skipping the shim also loses its WASI ExperimentalWarning filter, but
    // that only surfaces on the wasm fallback, where `openUrl` is a stub anyway.
    // nx-ignore-next-line
    const nativePath = require.resolve('nx/src/native/native-bindings.js', {
      paths: [opts.workspaceDirectory],
    });
    const { openUrl } = require(nativePath) as {
      openUrl?: (url: string) => boolean;
    };
    openUrl?.(opts.connectUrl);
  } catch {
    // Fail gracefully — the banner still carries the URL
  }
}
