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
  const env = process.env.NX_CREATE_NODES_CACHE;
  beforeEach(() => {
    vi.resetModules();
    process.env.NX_CREATE_NODES_CACHE = 'true';
  });
  afterEach(() => {
    vi.doUnmock('node:fs');
    if (env === undefined) delete process.env.NX_CREATE_NODES_CACHE;
    else process.env.NX_CREATE_NODES_CACHE = env;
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
    const { findTracer, traceWorkerCommand } = await import('./read-tracing');
    expect(findTracer()).not.toBeNull();

    expect(
      traceWorkerCommand(
        { command: 'node', args: ['worker.js'], env: {} },
        'id'
      )
    ).toBeNull();
  });
});
