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
    ['\\\\server\\share\\repo\\libs', '\\\\server\\share/repo/libs'],
    ['\\\\server\\share', '\\\\server\\share'],
  ])('should rewrite the absolute path %s', (path, expected) => {
    expect(pathsSeenBy(path)).toEqual([expected]);
  });

  it('should leave every other argument alone', () => {
    const args = ['libs/\\[id\\]/*', 'a\\b', '/repo', { root: 'C:\\repo' }, 1];
    expect(pathsSeenBy(...args)).toEqual(args);
  });

  it('should rewrite constructor arguments and keep the class usable', () => {
    class Context {
      constructor(readonly root: string) {}
    }
    const binding = { Context, IS_WASM: true };
    acceptWindowsPaths(binding);

    const context = new binding.Context('C:\\repo');

    expect(context.root).toBe('C:/repo');
    expect(context).toBeInstanceOf(binding.Context);
    expect(binding.IS_WASM).toBe(true);
  });

  it('should rewrite the arguments of static factories', () => {
    class WorkspaceContext {
      static fromArchive(root: string) {
        return new WorkspaceContext(root);
      }
      constructor(readonly root: string) {}
    }
    // napi defines static methods this way.
    Object.defineProperty(WorkspaceContext, 'fromArchive', {
      writable: false,
      configurable: false,
    });
    const binding = { WorkspaceContext };
    acceptWindowsPaths(binding);

    const context = binding.WorkspaceContext.fromArchive('C:\\repo');

    expect(context.root).toBe('C:/repo');
    expect(context).toBeInstanceOf(binding.WorkspaceContext);
  });

  it.each(['hashPlans', 'hashPlansFor', 'hashPlansUpfront'] as const)(
    'should rewrite the cwd passed to %s',
    (method) => {
      const seeCwd = (_plans: object, cwd: string) => cwd;
      class TaskHasher {}
      Object.assign(TaskHasher.prototype, {
        hashPlans: seeCwd,
        hashPlansFor: seeCwd,
        hashPlansUpfront: seeCwd,
      });
      const binding = { TaskHasher };
      acceptWindowsPaths(binding);

      expect(new binding.TaskHasher()[method]({}, 'C:\\repo\\libs')).toBe(
        'C:/repo/libs'
      );
    }
  );

  it('should not rewrite the arguments of methods that are not listed', () => {
    class Matcher {
      feed(text: string) {
        return text;
      }
    }
    const binding = { Matcher };
    acceptWindowsPaths(binding);

    expect(new binding.Matcher().feed('C:\\repo> build')).toBe(
      'C:\\repo> build'
    );
  });
});
