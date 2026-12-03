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
    ['/Users/me/ws:evil/fstrace.darwin.dylib', 'darwin'],
  ] as const)(
    'should refuse %s on %s, which the loader would split',
    (tracer, platform) => {
      expect(isPreloadSafe(tracer, platform)).toBe(false);
    }
  );

  it('should accept a path the loader keeps whole', () => {
    expect(
      isPreloadSafe('/home/me/ws/node_modules/fstrace.linux.so', 'linux')
    ).toBe(true);
  });

  it('should accept a Windows path, which is never preloaded', () => {
    expect(isPreloadSafe('C:\\my ws\\fstrace-x64.exe', 'win32')).toBe(true);
  });
});
