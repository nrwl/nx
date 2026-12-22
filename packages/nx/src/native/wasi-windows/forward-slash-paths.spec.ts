import { acceptWindowsPaths } from './forward-slash-paths';

describe('acceptWindowsPaths', () => {
  const pathsSeenBy = (...args: unknown[]) => {
    const binding = { echo: (...received: unknown[]) => received };
    acceptWindowsPaths(binding);
    return binding.echo(...args);
  };

  it.each([
    ['C:\\repo\\dist', 'C:/repo/dist'],
    ['d:\\repo', 'd:/repo'],
    ['\\\\server\\share\\repo', '//server/share/repo'],
  ])('should rewrite the absolute path %s', (path, expected) => {
    expect(pathsSeenBy(path)).toEqual([expected]);
  });

  it('should leave every other argument alone', () => {
    const args = ['libs/\\[id\\]/*', 'a\\b', '/repo', { root: 'C:\\repo' }, 1];
    expect(pathsSeenBy(...args)).toEqual(args);
  });

  it('should rewrite constructor arguments and keep the class usable', () => {
    class Context {
      static create = () => 'created';
      constructor(readonly root: string) {}
    }
    const binding = { Context, IS_WASM: true };
    acceptWindowsPaths(binding);

    const context = new binding.Context('C:\\repo');

    expect(context.root).toBe('C:/repo');
    expect(context).toBeInstanceOf(binding.Context);
    expect(binding.Context.create()).toBe('created');
    expect(binding.IS_WASM).toBe(true);
  });
});
