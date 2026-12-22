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

export type NxCloud =
  | 'yes'
  | 'github'
  | 'gitlab'
  | 'azure'
  | 'bitbucket-pipelines'
  | 'circleci'
  | 'skip';

export async function createNxCloudOnboardingUrl(
  nxCloud: NxCloud,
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
    // No token: neither flow writes nxCloudId, onboarding creates the workspace.
    undefined,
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
