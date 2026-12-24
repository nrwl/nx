import { join } from 'node:path';
import { TempFs } from '../../../internal-testing-utils/temp-fs';
import type { ApiTypescriptBackend } from './typescript-backend';

type ServerDouble = {
  createSnapshot(): Promise<unknown>;
  createModuleResolver(options: unknown): Promise<{
    resolveModuleName(moduleName: string): Promise<unknown>;
  }>;
  close(): Promise<void>;
};

const requests = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    moduleName: `module-${i}`,
    containingDirectory: '/workspace',
  }));

describe('resolveModuleNames', () => {
  let tempFs: TempFs;
  let backend: ApiTypescriptBackend;

  beforeEach(() => {
    tempFs = new TempFs('typescript-async-resolution', false);
    // A `typescript` install whose async API hands out the test's server double
    tempFs.createFilesSync({
      'typescript/package.json': JSON.stringify({
        name: 'typescript',
        version: '7.1.0',
        exports: {
          './package.json': './package.json',
          './async': './async.cjs',
        },
      }),
      'typescript/async.cjs':
        'exports.API = function API() { return globalThis.createServerDouble(); };',
    });
    backend = {
      kind: 'api',
      version: '7.1.0',
      packageJsonPath: join(tempFs.tempDir, 'typescript/package.json'),
    } as ApiTypescriptBackend;
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as { createServerDouble?: unknown }).createServerDouble;
    tempFs.cleanup();
  });

  // A stall turns the server off for the module's lifetime, so each test
  // loads it into a new registry
  async function load(createServerDouble: () => ServerDouble) {
    (globalThis as { createServerDouble?: unknown }).createServerDouble =
      createServerDouble;
    vi.resetModules();
    const { resolveModuleNames } =
      await import('nx/src/plugins/js/utils/typescript-async-resolution');
    const { logger } = await import('nx/src/utils/logger');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    return { resolveModuleNames, warn };
  }

  it('should stop waiting for a server that stops answering, warn once, and start no other server in the process', async () => {
    vi.useFakeTimers({
      toFake: [
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
        'performance',
      ],
    });
    const never = () => new Promise<never>(() => {});
    let started = 0;
    const { resolveModuleNames, warn } = await load(() => {
      started++;
      return {
        createSnapshot: never,
        createModuleResolver: never,
        close: never,
      };
    });
    const onResolved = vi.fn();

    const resolving = resolveModuleNames(
      backend,
      {},
      requests(200),
      onResolved
    );
    await vi.advanceTimersByTimeAsync(15_000);
    await resolving;
    await resolveModuleNames(backend, {}, requests(200), onResolved);

    expect(onResolved).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(started).toBe(1);
  });

  it('should resolve nothing when the server fails to start, and start one again on the next call', async () => {
    let started = 0;
    const { resolveModuleNames, warn } = await load(() => {
      started++;
      throw new Error('spawn failed');
    });
    const onResolved = vi.fn();

    await resolveModuleNames(backend, {}, requests(200), onResolved);
    await resolveModuleNames(backend, {}, requests(200), onResolved);

    expect(onResolved).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(started).toBe(2);
  });

  it('should pass on the answers to the requests that succeed and close the server', async () => {
    const failing = (moduleName: string) => moduleName.endsWith('3');
    let closed = false;
    const { resolveModuleNames } = await load(() => ({
      createSnapshot: async () => ({}),
      createModuleResolver: async () => ({
        resolveModuleName: async (moduleName) => {
          if (failing(moduleName)) {
            throw new Error('request failed');
          }
          return {
            resolvedModule: { resolvedFileName: `/workspace/${moduleName}.ts` },
          };
        },
      }),
      close: async () => {
        closed = true;
      },
    }));
    const results = new Map<number, string | undefined>();

    // More requests than one batch, so the requests go out over several ticks
    await resolveModuleNames(
      backend,
      {},
      requests(600),
      (index: number, file: string | undefined) => results.set(index, file)
    );

    const expected = new Map<number, string>();
    requests(600).forEach(({ moduleName }, index) => {
      if (!failing(moduleName)) {
        expected.set(index, `/workspace/${moduleName}.ts`);
      }
    });
    expect(results).toEqual(expected);
    expect(closed).toBe(true);
  });
});
