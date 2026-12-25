import { execFileSync } from 'child_process';
import { output } from '../../../utils/output';
import { Tree } from '../../../generators/tree';
import { readJson, updateJson } from '../../../generators/utils/json';
import { NxJsonConfiguration } from '../../../config/nx-json';
import { readNxJson } from '../../../generators/utils/nx-json';
import { formatChangedFiles } from '../../../generators/internal-utils/format-changed-files';
import { createNxCloudOnboardingURL } from '../../utilities/url-shorten';
import {
  getCloudOptions,
  getCloudUrl,
} from '../../utilities/get-cloud-options';
import { join } from 'path';
import { getVcsRemoteInfo } from '../../../utils/git-utils';
import { HttpError, httpRequest } from '../../../utils/http-client';
import {
  createNxCloudClientUnavailableError,
  createNxCloudLoginRequiredError,
  getNxCloudConnectCommand,
  normalizeNxCloudUrl,
} from '../../utilities/nx-cloud-login-error';
import type {
  CreateWorkspaceWithLoginOptions,
  CreateWorkspaceWithLoginResult,
} from '../../update-manager';

function printCloudConnectionDisabledMessage() {
  output.error({
    title: `Connections to Nx Cloud are disabled for this workspace`,
    bodyLines: [
      `This was an intentional decision by someone on your team.`,
      `Nx Cloud cannot and will not be enabled.`,
      ``,
      `To allow connections to Nx Cloud again, remove the 'neverConnectToCloud'`,
      `property in nx.json.`,
    ],
  });
}

function getRootPackageName(tree: Tree, directory: string | undefined): string {
  let packageJson;
  try {
    if (directory !== undefined) {
      const packageJsonPath = join(directory, 'package.json');
      packageJson = readJson(tree, packageJsonPath);
    }
  } catch (e) {}
  return packageJson?.name ?? 'my-workspace';
}

function getNxInitDate(): string | null {
  try {
    // No shell pipe to `tail`: Windows does not have it.
    const addedDates = execFileSync(
      'git',
      ['log', '--diff-filter=A', '--follow', '--format=%aI', '--', 'nx.json'],
      { encoding: 'utf8', stdio: 'pipe', windowsHide: true }
    )
      .trim()
      .split('\n');
    const nxInitDate = new Date(addedDates[addedDates.length - 1]);
    return nxInitDate.toISOString();
  } catch (e) {
    return new Date().toISOString();
  }
}

async function createNxCloudWorkspaceV1(
  apiUrl: string,
  workspaceName: string,
  installationSource: string,
  nxInitDate: string | null
): Promise<{ token: string; url: string }> {
  const response = await httpRequest(
    `${apiUrl}/nx-cloud/create-org-and-workspace`,
    {
      method: 'POST',
      data: {
        workspaceName,
        installationSource,
        nxInitDate,
      },
    }
  );

  if (response.data.message) {
    throw new Error(response.data.message);
  }

  return response.data;
}

async function createNxCloudWorkspaceV2(
  apiUrl: string,
  workspaceName: string,
  installationSource: string,
  nxInitDate: string | null
): Promise<{ nxCloudId: string; url: string }> {
  const response = await httpRequest(
    `${apiUrl}/nx-cloud/v2/create-org-and-workspace`,
    {
      method: 'POST',
      data: {
        workspaceName,
        installationSource,
        nxInitDate,
      },
    }
  );

  if (response.data.message) {
    throw new Error(response.data.message);
  }

  return response.data;
}

/**
 * Nx Cloud answered 401: it creates workspaces only for logged-in users. The
 * client bundle owns the stored `nx login` (and its OAuth refresh), so the
 * credentialed request goes through it.
 */
async function createNxCloudWorkspaceWithLogin(
  options: CreateWorkspaceWithLoginOptions,
  generateToken: boolean | undefined
): Promise<{ nxCloudId: string; url: string }> {
  const nxCloudUrl = normalizeNxCloudUrl(options.nxCloudUrl);
  const client = await loadCreateWorkspaceWithLogin(
    options.nxCloudUrl,
    options.customProxyConfigPath
  );
  if (client.status !== 'loaded') {
    throw createNxCloudClientUnavailableError(
      nxCloudUrl,
      getNxCloudConnectCommand({ generateToken }),
      client.status === 'failed' ? client.error : undefined
    );
  }

  let result: CreateWorkspaceWithLoginResult;
  try {
    result = await client.createWorkspaceWithLogin(options);
  } catch (e) {
    // A stored login Nx Cloud rejects (revoked or expired) needs a new one.
    if (!isHttpStatus(e, 401)) {
      throw e;
    }
    result = { status: 'login-required', nxCloudUrl };
  }
  if (result.status === 'created') {
    return { nxCloudId: result.nxCloudId, url: result.url };
  }
  throw createNxCloudLoginRequiredError(
    result.nxCloudUrl,
    getNxCloudConnectCommand({ generateToken })
  );
}

function isHttpStatus(error: unknown, status: number): boolean {
  const e = error as
    | { status?: unknown; response?: { status?: unknown } }
    | null
    | undefined;
  return e?.status === status || e?.response?.status === status;
}

type LoadedCreateWorkspaceWithLogin =
  | {
      status: 'loaded';
      createWorkspaceWithLogin: (
        options: CreateWorkspaceWithLoginOptions
      ) => Promise<CreateWorkspaceWithLoginResult>;
    }
  | { status: 'missing-export' }
  | { status: 'failed'; error: unknown };

async function loadCreateWorkspaceWithLogin(
  nxCloudUrl: string,
  customProxyConfigPath: string | undefined
): Promise<LoadedCreateWorkspaceWithLogin> {
  try {
    return await tryLoadCreateWorkspaceWithLogin(
      nxCloudUrl,
      customProxyConfigPath
    );
  } catch (error) {
    const { debugLog } = await import('../../debug-logger.js');
    debugLog('Could not load the Nx Cloud client: ', error);
    return { status: 'failed', error };
  }
}

async function tryLoadCreateWorkspaceWithLogin(
  nxCloudUrl: string,
  customProxyConfigPath: string | undefined
): Promise<LoadedCreateWorkspaceWithLogin> {
  // Imported lazily: this module is on the @nx/devkit/internal barrel.
  const { verifyOrUpdateNxCloudClient } =
    await import('../../update-manager.js');
  const { findAncestorNodeModules } =
    await import('../../resolution-helpers.js');

  // The installed bundle can predate the export, or come from another Nx
  // Cloud instance, so a miss revalidates it once against this one.
  for (const forceRevalidate of [false, true]) {
    const { nxCloudClient } = await verifyOrUpdateNxCloudClient({
      url: nxCloudUrl,
      customProxyConfigPath,
      forceRevalidate,
    });
    const createWorkspaceWithLogin = nxCloudClient.createWorkspaceWithLogin;
    if (typeof createWorkspaceWithLogin === 'function') {
      nxCloudClient.configureLightClientRequire()(
        findAncestorNodeModules(__dirname, [])
      );
      return {
        status: 'loaded',
        createWorkspaceWithLogin: (options) =>
          createWorkspaceWithLogin.call(nxCloudClient, options),
      };
    }
  }
  return { status: 'missing-export' };
}

export async function printSuccessMessage(
  token: string | null | undefined,
  installationSource: string
) {
  const connectCloudUrl = await createNxCloudOnboardingURL(
    installationSource,
    token,
    undefined,
    false
  );
  output.note({
    title: `Your Nx Cloud setup is almost complete`,
    bodyLines: [
      `1. Commit your changes and push a pull request to your repository.`,
      `2. Go to Nx Cloud and finish the setup: ${connectCloudUrl}`,
    ],
  });
  return connectCloudUrl;
}

export interface ConnectToNxCloudOptions {
  analytics?: boolean;
  installationSource?: string;
  hideFormatLogs?: boolean;
  github?: boolean;
  directory?: string;
  generateToken?: boolean;
}

function addNxCloudAccessTokenToNxJson(
  tree: Tree,
  token: string,
  directory: string = ''
) {
  const nxJsonPath = join(directory, 'nx.json');
  if (tree.exists(nxJsonPath)) {
    updateJson<NxJsonConfiguration>(
      tree,
      join(directory, 'nx.json'),
      (nxJson) => {
        const overrideUrl = process.env.NX_CLOUD_API || process.env.NRWL_API;
        if (overrideUrl) {
          nxJson.nxCloudUrl = overrideUrl;
        }
        nxJson.nxCloudAccessToken = token;

        return nxJson;
      }
    );
  }
}

function addNxCloudIdToNxJson(
  tree: Tree,
  nxCloudId: string,
  directory: string = ''
) {
  const nxJsonPath = join(directory, 'nx.json');
  if (tree.exists(nxJsonPath)) {
    updateJson<NxJsonConfiguration>(
      tree,
      join(directory, 'nx.json'),
      (nxJson) => {
        const overrideUrl = process.env.NX_CLOUD_API || process.env.NRWL_API;
        if (overrideUrl) {
          nxJson.nxCloudUrl = overrideUrl;
        }
        nxJson.nxCloudId = nxCloudId;

        return nxJson;
      }
    );
  }
}

export async function connectToNxCloud(
  tree: Tree,
  schema: ConnectToNxCloudOptions,
  nxJson = readNxJson(tree)
): Promise<string | null> {
  schema.installationSource ??= 'user';

  if (nxJson?.neverConnectToCloud) {
    printCloudConnectionDisabledMessage();
    return null;
  }
  const remoteInfo = await getVcsRemoteInfo();
  const isGitHubDetected = schema.github ?? remoteInfo?.domain === 'github.com';

  let responseFromCreateNxCloudWorkspaceV1:
    | {
        token: string;
      }
    | undefined;

  let responseFromCreateNxCloudWorkspaceV2:
    | {
        nxCloudId: string;
      }
    | undefined;

  /**
   * Do not create an Nx Cloud token if the user is using GitHub and
   * is running `nx-connect` AND `token` is undefined (override)
   */
  if (
    !schema.generateToken &&
    isGitHubDetected &&
    (schema.installationSource === 'nx-connect' ||
      schema.installationSource === 'nx-console')
  )
    return null;

  const workspaceDirectory = join(tree.root, schema.directory ?? '');
  const apiUrl = getCloudUrl(workspaceDirectory);
  try {
    responseFromCreateNxCloudWorkspaceV2 = await createNxCloudWorkspaceV2(
      apiUrl,
      getRootPackageName(tree, schema.directory),
      schema.installationSource,
      getNxInitDate()
    );
  } catch (e) {
    if (e instanceof HttpError && e.response.status === 404) {
      responseFromCreateNxCloudWorkspaceV1 = await createNxCloudWorkspaceV1(
        apiUrl,
        getRootPackageName(tree, schema.directory),
        schema.installationSource,
        getNxInitDate()
      );
    } else if (e instanceof HttpError && e.response.status === 401) {
      responseFromCreateNxCloudWorkspaceV2 =
        await createNxCloudWorkspaceWithLogin(
          {
            nxCloudUrl: apiUrl,
            workspaceName: getRootPackageName(tree, schema.directory),
            installationSource: schema.installationSource,
            nxInitDate: getNxInitDate(),
            customProxyConfigPath:
              getCloudOptions(workspaceDirectory).customProxyConfigPath,
          },
          schema.generateToken
        );
    } else {
      throw e;
    }
  }

  if (responseFromCreateNxCloudWorkspaceV2) {
    addNxCloudIdToNxJson(
      tree,
      responseFromCreateNxCloudWorkspaceV2?.nxCloudId,
      schema.directory
    );
    await formatChangedFiles(tree, {
      silent: schema.hideFormatLogs,
    });
    return responseFromCreateNxCloudWorkspaceV2.nxCloudId;
  } else if (responseFromCreateNxCloudWorkspaceV1) {
    addNxCloudAccessTokenToNxJson(
      tree,
      responseFromCreateNxCloudWorkspaceV1?.token,
      schema.directory
    );
    await formatChangedFiles(tree, {
      silent: schema.hideFormatLogs,
    });
    return responseFromCreateNxCloudWorkspaceV1.token;
  } else {
    throw new Error(
      'Could not create an Nx Cloud Workspace. Please try again.'
    );
  }
}

async function connectToNxCloudGenerator(
  tree: Tree,
  options: ConnectToNxCloudOptions
) {
  await connectToNxCloud(tree, options);
}

export default connectToNxCloudGenerator;
