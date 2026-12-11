import { isPreloadSafe, quoteWindowsArg } from './read-tracing';

describe('quoteWindowsArg', () => {
  it.each([
    ['plain', 'plain'],
    ['C:\\Program Files\\node.exe', '"C:\\Program Files\\node.exe"'],
    ['say "hi"', '"say \\"hi\\""'],
    ['trailing\\ slash\\', '"trailing\\ slash\\\\"'],
    ['a\\"b', '"a\\\\\\"b"'],
    ['', '""'],
  ])('should quote %j so CommandLineToArgvW reads it back', (arg, quoted) => {
    expect(quoteWindowsArg(arg)).toBe(quoted);
  });
});

describe('isPreloadSafe', () => {
  it.each([
    ['/tmp/my ws/node_modules/fstrace.linux.so', 'linux'],
    ['/tmp/ws:evil/fstrace.linux.so', 'linux'],
    ['/tmp/my\tws/fstrace.linux.so', 'linux'],
    ['/tmp/$LIB/ws/fstrace.linux.so', 'linux'],
    ['/tmp/${PLATFORM}/ws/fstrace.linux.so', 'linux'],
    ['/Users/me/ws:evil/fstrace.darwin.dylib', 'darwin'],
  ] as const)(
    'should refuse %s on %s, which the loader would split or expand',
    (tracer, platform) => {
      expect(isPreloadSafe(tracer, platform)).toBe(false);
    }
  );

  it.each([
    ['/home/me/ws/node_modules/fstrace.linux.so', 'linux'],
    ['/Users/me/My Projects/$ws/fstrace.darwin.dylib', 'darwin'],
  ] as const)(
    'should accept %s on %s, which the loader keeps whole',
    (tracer, platform) => {
      expect(isPreloadSafe(tracer, platform)).toBe(true);
    }
  );

  it('should accept a Windows path, which is never preloaded', () => {
    expect(isPreloadSafe('C:\\my ws\\fstrace-x64.exe', 'win32')).toBe(true);
  });
});

describe('traceWorkerCommand', () => {
  const env = process.env.NX_PLUGIN_CACHE;
  beforeEach(() => {
    vi.resetModules();
    process.env.NX_PLUGIN_CACHE = 'true';
  });
  afterEach(() => {
    vi.doUnmock('node:fs');
    if (env === undefined) delete process.env.NX_PLUGIN_CACHE;
    else process.env.NX_PLUGIN_CACHE = env;
  });

  it('runs the worker untraced when its read log cannot be created', async () => {
    vi.doMock('node:fs', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:fs')>()),
      existsSync: () => true,
      accessSync: () => undefined,
      readdirSync: () => [],
      mkdirSync: () => undefined,
      writeFileSync: () => {
        throw new Error('EROFS: read-only file system');
      },
    }));
    const { isReadTracingEnabled, traceWorkerCommand } =
      await import('./read-tracing');
    expect(isReadTracingEnabled()).toBe(true);

    expect(
      traceWorkerCommand(
        { command: 'node', args: ['worker.js'], env: {} },
        'id'
      )
    ).toBeNull();
  });
});

describe('findTracer', () => {
  const { platform, arch } = process;
  const stub = (p: string, a: string) => {
    Object.defineProperty(process, 'platform', { value: p });
    Object.defineProperty(process, 'arch', { value: a });
  };
  beforeEach(() => {
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:fs')>()),
      existsSync: () => true,
      accessSync: () => undefined,
    }));
  });
  afterEach(() => {
    vi.doUnmock('node:fs');
    stub(platform, arch);
  });

  it('should find the Linux tracer on an arch with a seccomp filter', async () => {
    stub('linux', 'arm64');
    const { findTracer } = await import('./read-tracing');
    expect(findTracer()).toMatch(/fstrace\.linux\.so$/);
  });

  it('should find no tracer on 32-bit arm Linux, which has no seccomp filter', async () => {
    stub('linux', 'arm');
    const { findTracer } = await import('./read-tracing');
    expect(findTracer()).toBeNull();
  });
});
