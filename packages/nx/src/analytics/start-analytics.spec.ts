import { createHash } from 'crypto';
import { deriveRepoKey } from '../utils/workspace-id';
import { workspaceRoot } from '../utils/workspace-root';

const nxJson = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

vi.mock('../config/nx-json', () => ({ readNxJson: () => nxJson.current }));
vi.mock('../utils/analytics-enabled', () => ({
  isAnalyticsEnabled: () => true,
}));
vi.mock('../utils/is-ci', () => ({ isCI: () => true }));
vi.mock('../utils/db-connection', () => ({ getDbConnection: () => ({}) }));
const getPackageManagerVersion = vi.hoisted(() => vi.fn(() => '10.0.0'));
vi.mock('../utils/package-manager', () => ({
  detectPackageManager: () => 'npm',
  getPackageManagerVersion,
}));
// handleImport loads through `require`, which skips the vi.mock above.
vi.mock('../utils/handle-import', () => ({
  handleImport: async (path: string, relativeTo?: string) =>
    import(
      relativeTo ? (await import('node:path')).resolve(relativeTo, path) : path
    ),
}));

// analytics.ts reads the binding through `require`, which vi.mock does not
// intercept, so patch the loaded module before analytics.ts captures it.
const native = require('../native');
const initializeTelemetry = vi.fn(() => 'session');
native.initializeTelemetry = initializeTelemetry;

let startAnalytics: typeof import('./analytics').startAnalytics;

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

const originalUserAgent = process.env.npm_config_user_agent;

beforeAll(async () => {
  ({ startAnalytics } = await import('./analytics'));
});

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.NX_ANALYTICS_SESSION_ID;
  delete process.env.NX_ANALYTICS_PACKAGE_MANAGER_VERSION;
  delete process.env.npm_config_user_agent;
});

afterAll(() => {
  delete process.env.NX_ANALYTICS_SESSION_ID;
  delete process.env.NX_ANALYTICS_PACKAGE_MANAGER_VERSION;
  if (originalUserAgent !== undefined) {
    process.env.npm_config_user_agent = originalUserAgent;
  }
});

describe('startAnalytics workspace id', () => {
  it.each([
    ['nxCloudId', { nxCloudId: 'cloud-id-123' }, 'cloud-id-123'],
    [
      'nxCloudAccessToken',
      { nxCloudAccessToken: 'access-token-456' },
      'access-token-456',
    ],
  ])('should report a digest of the %s', async (_, config, secret) => {
    nxJson.current = config;

    await startAnalytics();

    expect(initializeTelemetry).toHaveBeenCalledTimes(1);
    const [, workspaceId] = initializeTelemetry.mock.calls[0];
    expect(workspaceId).toEqual(sha256(secret));
    expect(JSON.stringify(initializeTelemetry.mock.calls)).not.toContain(
      secret
    );
  });

  it('should report the repo key unchanged', async () => {
    nxJson.current = {};

    await startAnalytics();

    const [, workspaceId] = initializeTelemetry.mock.calls[0];
    expect(workspaceId).toEqual(deriveRepoKey(workspaceRoot));
  });
});

describe('startAnalytics package manager version', () => {
  const reportedVersion = () => initializeTelemetry.mock.calls[0][5];

  beforeEach(() => {
    nxJson.current = {};
  });

  it('should take the version from the package manager that launched nx', async () => {
    process.env.npm_config_user_agent = 'npm/11.2.0 node/v24.0.0 darwin arm64';

    await startAnalytics();

    expect(reportedVersion()).toEqual('11.2.0');
    expect(getPackageManagerVersion).not.toHaveBeenCalled();
  });

  it('should ask the package manager when a different one launched nx', async () => {
    process.env.npm_config_user_agent = 'pnpm/9.1.0 npm/? node/v24.0.0';

    await startAnalytics();

    expect(reportedVersion()).toEqual('10.0.0');
  });

  it('should reuse the version a parent nx process resolved', async () => {
    await startAnalytics();
    expect(process.env.NX_ANALYTICS_PACKAGE_MANAGER_VERSION).toEqual('10.0.0');

    await startAnalytics();

    expect(getPackageManagerVersion).toHaveBeenCalledTimes(1);
  });
});
