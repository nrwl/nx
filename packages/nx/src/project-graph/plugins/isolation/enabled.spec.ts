async function isolationEnabledUnder(isWasm: boolean): Promise<boolean> {
  vi.resetModules();
  vi.doMock('../../../native', async () => ({
    ...(await vi.importActual('../../../native')),
    IS_WASM: isWasm,
  }));
  const { isIsolationEnabled } = await import('./enabled');
  return isIsolationEnabled();
}

describe('isIsolationEnabled', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock('../../../native');
  });

  it.each([true, false])(
    'should isolate plugins by default (IS_WASM: %s)',
    async (isWasm) => {
      vi.stubEnv('NX_ISOLATE_PLUGINS', undefined);
      expect(await isolationEnabledUnder(isWasm)).toBe(true);
    }
  );

  it('should not isolate plugins when NX_ISOLATE_PLUGINS is false', async () => {
    vi.stubEnv('NX_ISOLATE_PLUGINS', 'false');
    expect(await isolationEnabledUnder(false)).toBe(false);
  });
});
