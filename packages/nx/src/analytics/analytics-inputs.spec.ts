const mocks = vi.hoisted(() => ({
  generateWorkspaceId: vi.fn(),
  detectPackageManager: vi.fn(),
  getPackageManagerVersion: vi.fn(),
  getCurrentMachineId: vi.fn(),
  isAnalyticsEnabled: vi.fn(),
}));
vi.mock('../utils/workspace-id', () => ({
  generateWorkspaceId: mocks.generateWorkspaceId,
}));
vi.mock('../utils/package-manager', () => ({
  detectPackageManager: mocks.detectPackageManager,
  getPackageManagerVersion: mocks.getPackageManagerVersion,
}));
vi.mock('../utils/machine-id-cache', () => ({
  getCurrentMachineId: mocks.getCurrentMachineId,
}));
vi.mock('../utils/analytics-enabled', () => ({
  isAnalyticsEnabled: mocks.isAnalyticsEnabled,
}));
vi.mock('../config/nx-json', () => ({ readNxJson: () => ({}) }));
vi.mock('../utils/is-ci', () => ({ isCI: () => false }));

import type { AnalyticsInputs } from './analytics-inputs';

const resolved: AnalyticsInputs = {
  workspaceId: 'workspace',
  packageManager: { name: 'npm', version: '10.9.0' },
  machineId: 'machine',
};

describe('analytics inputs', () => {
  const userAgent = process.env.npm_config_user_agent;
  beforeEach(() => {
    vi.resetModules();
    delete process.env.npm_config_user_agent;
    delete process.env.NX_ANALYTICS_PACKAGE_MANAGER_VERSION;
    mocks.generateWorkspaceId.mockReturnValue(resolved.workspaceId);
    mocks.detectPackageManager.mockReturnValue('npm');
    mocks.getPackageManagerVersion.mockReturnValue('10.9.0');
    mocks.getCurrentMachineId.mockResolvedValue('machine');
    mocks.isAnalyticsEnabled.mockReturnValue(true);
  });
  afterEach(() => {
    vi.clearAllMocks();
    delete process.env.FSTRACE_OUT;
    delete process.env.NX_PLUGIN_WORKER_ANALYTICS_INPUTS;
    delete process.env.NX_ANALYTICS_PACKAGE_MANAGER_VERSION;
    if (userAgent !== undefined) {
      process.env.npm_config_user_agent = userAgent;
    }
  });

  const startsProcesses = () =>
    mocks.generateWorkspaceId.mock.calls.length +
    mocks.getPackageManagerVersion.mock.calls.length +
    mocks.getCurrentMachineId.mock.calls.length;

  it("should use the host's inputs in a traced worker without starting processes", async () => {
    const { analyticsInputs } = await import('./analytics-inputs');
    process.env.FSTRACE_OUT = '/tmp/worker.log';
    process.env.NX_PLUGIN_WORKER_ANALYTICS_INPUTS = JSON.stringify({
      ...resolved,
      workspaceId: 'from-host',
    });

    expect((await analyticsInputs({}))?.workspaceId).toBe('from-host');
    expect(startsProcesses()).toBe(0);
  });

  it('should ignore inputs passed to a process that is not traced', async () => {
    const { analyticsInputs } = await import('./analytics-inputs');
    process.env.NX_PLUGIN_WORKER_ANALYTICS_INPUTS = JSON.stringify({
      ...resolved,
      workspaceId: 'from-host',
    });

    expect(await analyticsInputs({})).toEqual(resolved);
  });

  it('should pass a traced worker the inputs it would have read', async () => {
    const { analyticsInputsForTracedWorker } =
      await import('./analytics-inputs');
    expect(JSON.parse(await analyticsInputsForTracedWorker())).toEqual(
      resolved
    );
  });

  it('should pass nothing when analytics is off', async () => {
    mocks.isAnalyticsEnabled.mockReturnValue(false);
    const { analyticsInputsForTracedWorker } =
      await import('./analytics-inputs');
    expect(await analyticsInputsForTracedWorker()).toBeUndefined();
    expect(startsProcesses()).toBe(0);
  });

  it('should have no inputs outside a git repository', async () => {
    mocks.generateWorkspaceId.mockReturnValue(null);
    const { resolveAnalyticsInputs } = await import('./analytics-inputs');
    expect(await resolveAnalyticsInputs({})).toBeNull();
    expect(mocks.getPackageManagerVersion).not.toHaveBeenCalled();
  });
});
