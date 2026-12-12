describe('isBinarySerializerEnabled', () => {
  const names = ['NX_USE_BINARY_SERIALIZER', 'NX_USE_V8_SERIALIZER'];
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    names.forEach((name) => delete process.env[name]);
    vi.resetModules();
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    vi.restoreAllMocks();
  });

  async function enabled() {
    const { isBinarySerializerEnabled } =
      await import('./is-binary-serializer-enabled');
    return isBinarySerializerEnabled;
  }

  it('is off unless a name is set to true', async () => {
    process.env.NX_USE_BINARY_SERIALIZER = 'false';
    expect((await enabled())()).toBe(false);
  });

  it('is on for NX_USE_BINARY_SERIALIZER without a warning', async () => {
    const { logger } = await import('../utils/logger');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    process.env.NX_USE_BINARY_SERIALIZER = 'true';
    expect((await enabled())()).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('still reads NX_USE_V8_SERIALIZER and warns once', async () => {
    const { logger: freshLogger } = await import('../utils/logger');
    const warn = vi.spyOn(freshLogger, 'warn').mockImplementation(() => {});
    process.env.NX_USE_V8_SERIALIZER = 'true';
    const isBinarySerializerEnabled = await enabled();

    expect(isBinarySerializerEnabled()).toBe(true);
    expect(isBinarySerializerEnabled()).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('NX_USE_BINARY_SERIALIZER');
  });
});
