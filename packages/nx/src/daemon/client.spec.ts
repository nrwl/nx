async function clientClassUnder(isWasm: boolean): Promise<string> {
  vi.resetModules();
  vi.doMock('../native-bindings', async () => ({
    ...(await vi.importActual('../native-bindings')),
    IS_WASM: isWasm,
    nativeExperimentEnabled: () => true,
  }));
  const { daemonClient } = await import('./client');
  return daemonClient.constructor.name;
}

describe('daemonClient under NX_NATIVE_EXPERIMENT', () => {
  afterEach(() => {
    vi.doUnmock('../native-bindings');
  });

  it('uses the native client', async () => {
    expect(await clientClassUnder(false)).toBe('NativeDaemonClient');
  });

  it('stays on the TypeScript client under WASM, which has no native daemon binding', async () => {
    expect(await clientClassUnder(true)).toBe('TsDaemonClient');
  });
});

describe('nx/src/daemon/client/client', () => {
  it('exports the daemon client, which lerna imports from this path', async () => {
    vi.resetModules();
    const { daemonClient } = await import('./client');

    expect((await import('./client/client')).daemonClient).toBe(daemonClient);
  });
});
