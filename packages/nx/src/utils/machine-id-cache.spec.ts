const exec = vi.hoisted(() => vi.fn());
vi.mock('child_process', () => ({ exec }));

describe('getCurrentMachineId', () => {
  beforeEach(() => {
    vi.resetModules();
    exec.mockReset();
    exec.mockImplementation(
      (
        _cmd: string,
        _opts: unknown,
        cb: (e: Error | null, out: string) => void
      ) => cb(null, 'IOPlatformUUID = "abc"\nREG_SZ abc\n')
    );
  });
  afterEach(() => {
    delete process.env.NX_MACHINE_ID;
  });

  it('should use the id the host passed without starting a process', async () => {
    process.env.NX_MACHINE_ID = 'from-host';
    const { getCurrentMachineId } = await import('./machine-id-cache');
    expect(await getCurrentMachineId()).toBe('from-host');
    expect(exec).not.toHaveBeenCalled();
  });

  it('should keep an empty id the host passed', async () => {
    process.env.NX_MACHINE_ID = '';
    const { getCurrentMachineId } = await import('./machine-id-cache');
    expect(await getCurrentMachineId()).toBe('');
    expect(exec).not.toHaveBeenCalled();
  });

  it('should read the id itself when the host passed none', async () => {
    const { getCurrentMachineId } = await import('./machine-id-cache');
    await getCurrentMachineId();
    expect(exec).toHaveBeenCalledTimes(1);
  });
});
