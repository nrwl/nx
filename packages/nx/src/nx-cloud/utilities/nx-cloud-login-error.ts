import { output } from '../../utils/output';

export const NX_CLOUD_LOGIN_REQUIRED = 'NX_CLOUD_LOGIN_REQUIRED';
export const NX_CLOUD_CLIENT_UNAVAILABLE = 'NX_CLOUD_CLIENT_UNAVAILABLE';

export type NxCloudLoginErrorCode =
  | typeof NX_CLOUD_LOGIN_REQUIRED
  | typeof NX_CLOUD_CLIENT_UNAVAILABLE;

/**
 * Thrown when an Nx Cloud instance refuses to create a workspace without a
 * login. Callers match on `code` rather than the class, because
 * create-nx-workspace loads a different copy of nx than its own.
 */
export class NxCloudLoginError extends Error {
  constructor(
    readonly code: NxCloudLoginErrorCode,
    readonly nxCloudUrl: string,
    readonly title: string,
    readonly bodyLines: string[]
  ) {
    super([title, '', ...bodyLines].join('\n'));
    this.name = 'NxCloudLoginError';
  }
}

export function isNxCloudLoginError(
  error: unknown
): error is NxCloudLoginError {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return (
    (code === NX_CLOUD_LOGIN_REQUIRED ||
      code === NX_CLOUD_CLIENT_UNAVAILABLE) &&
    typeof (error as NxCloudLoginError).title === 'string' &&
    Array.isArray((error as NxCloudLoginError).bodyLines)
  );
}

export function printNxCloudLoginError(
  error: NxCloudLoginError,
  level: 'error' | 'warn'
): void {
  output[level]({ title: error.title, bodyLines: error.bodyLines });
}

/** Matches the client bundle's `normalizeNxCloudUrl`, which `nx login` stores logins under. */
export function normalizeNxCloudUrl(url: string): string {
  let normalized = url.trim();
  if (!/^https?:\/\//.test(normalized)) {
    normalized = `https://${normalized}`;
  }
  return normalized.replace(/\/+$/, '').replace(/\/api$/, '');
}

/** Repeats the API URL from the environment, as given, so the retry reaches the same instance. */
export function withNxCloudApiFromEnv(command: string): string {
  const apiUrl = process.env.NX_CLOUD_API || process.env.NRWL_API;
  return apiUrl ? `NX_CLOUD_API=${apiUrl} ${command}` : command;
}

export function getNxCloudConnectCommand(
  options: { generateToken?: boolean } = {}
): string {
  return withNxCloudApiFromEnv(
    `npx nx@latest connect${options.generateToken ? ' --generate-token' : ''}`
  );
}

export function createNxCloudLoginRequiredError(
  nxCloudUrl: string,
  connectCommand: string
): NxCloudLoginError {
  return new NxCloudLoginError(
    NX_CLOUD_LOGIN_REQUIRED,
    nxCloudUrl,
    `Log in to Nx Cloud to create a workspace on ${nxCloudUrl}`,
    [
      'This Nx Cloud instance creates workspaces only for logged-in users. Run:',
      '',
      `  npx nx@latest login ${nxCloudUrl}`,
      `  ${connectCommand}`,
      '',
      `No browser? Create a personal access token at ${nxCloudUrl}/profile/tokens, then run:`,
      `  npx nx-cloud configure --personal-access-token=<PAT> --nx-cloud-url=${nxCloudUrl}`,
    ]
  );
}

/** `loadError` is set when the client failed to load, unset when it loaded without login support. */
export function createNxCloudClientUnavailableError(
  nxCloudUrl: string,
  connectCommand: string,
  loadError?: unknown
): NxCloudLoginError {
  const bodyLines =
    loadError === undefined
      ? [
          'This Nx Cloud instance creates workspaces only for logged-in users (HTTP 401), but the Nx Cloud client it serves cannot create one with your login. Run:',
          '',
          `  ${connectCommand}`,
          '',
          'If it fails the same way, ask your Nx Cloud administrator to update the instance.',
        ]
      : [
          'This Nx Cloud instance creates workspaces only for logged-in users (HTTP 401), and the Nx Cloud client that would use your login failed to load:',
          `  ${loadError instanceof Error ? loadError.message : String(loadError)}`,
          '',
          'Fix the cause (network, proxy or file permissions), then run:',
          `  ${connectCommand}`,
          '',
          'Set NX_VERBOSE_LOGGING=true for details.',
        ];
  return new NxCloudLoginError(
    NX_CLOUD_CLIENT_UNAVAILABLE,
    nxCloudUrl,
    `Couldn't load the Nx Cloud client to use your login on ${nxCloudUrl}`,
    bodyLines
  );
}
