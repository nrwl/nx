const mocks = vi.hoisted(() => ({
  isAnalyticsEnabled: vi.fn(),
  resolveAnalyticsInputs: vi.fn(),
}));
vi.mock('../../../utils/workspace-id', () => ({
  REPO_KEY_ENV: 'NX_PLUGIN_WORKER_REPO_KEY',
  repoKeyForTracedWorker: () => '{"directory":"/ws","value":"key"}',
}));
vi.mock('../../../utils/package-manager', () => ({
  PACKAGE_MANAGER_ENV: 'NX_PLUGIN_WORKER_PACKAGE_MANAGER',
  detectPackageManager: () => 'pnpm',
  getPackageManagerVersion: () => '9.9.9',
}));
vi.mock('../../../utils/analytics-enabled', () => ({
  isAnalyticsEnabled: mocks.isAnalyticsEnabled,
}));
vi.mock('../../../config/nx-json', () => ({ readNxJson: () => ({}) }));
vi.mock('../../../analytics/analytics-inputs', () => ({
  ANALYTICS_INPUTS_ENV: 'NX_PLUGIN_WORKER_ANALYTICS_INPUTS',
  resolveAnalyticsInputs: mocks.resolveAnalyticsInputs,
}));

describe('hostValuesForTracedWorker', () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.resolveAnalyticsInputs.mockImplementation(async (packageManager) => ({
      packageManager,
      machineId: 'machine',
    }));
  });
  afterEach(() => vi.clearAllMocks());

  const hostValues = async () =>
    (await import('./read-tracing')).hostValuesForTracedWorker();

  it('should pass the repo key, package manager and analytics inputs', async () => {
    mocks.isAnalyticsEnabled.mockReturnValue(true);
    const env = await hostValues();

    expect(env.NX_PLUGIN_WORKER_REPO_KEY).toBeDefined();
    expect(JSON.parse(env.NX_PLUGIN_WORKER_PACKAGE_MANAGER).value).toEqual({
      name: 'pnpm',
      version: '9.9.9',
    });
    expect(JSON.parse(env.NX_PLUGIN_WORKER_ANALYTICS_INPUTS)).toEqual({
      packageManager: { name: 'pnpm', version: '9.9.9' },
      machineId: 'machine',
    });
  });

  it('should not read the machine id when analytics is off', async () => {
    mocks.isAnalyticsEnabled.mockReturnValue(false);
    const env = await hostValues();

    expect(env.NX_PLUGIN_WORKER_ANALYTICS_INPUTS).toBeUndefined();
    expect(mocks.resolveAnalyticsInputs).not.toHaveBeenCalled();
    expect(env.NX_PLUGIN_WORKER_PACKAGE_MANAGER).toBeDefined();
  });
});
