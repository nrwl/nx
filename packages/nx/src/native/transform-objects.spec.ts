import type { ProjectGraph } from '../config/project-graph';
import { transferProjectGraph } from './index';
import {
  adoptDaemonProjectGraph,
  buildGlobalTaskHasherOverGraph,
  toRustProjectGraph,
  transformProjectGraphForRust,
} from './transform-objects';

const native = vi.hoisted(() => ({
  buildGlobalTaskHasher: vi.fn(),
  buildGlobalTaskHasherOverDaemonGraph: vi.fn(),
  projectGraphForHashing: vi.fn(),
}));
vi.mock('./index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./index')>()),
  ...native,
}));

describe('buildGlobalTaskHasherOverGraph', () => {
  const options = {
    workspaceRoot: '/root',
    nxJson: { namedInputs: { default: ['{projectRoot}/**/*'] } },
    runnerOptions: null,
    selectivelyHashTsConfig: false,
  };
  const readRootTsConfig = vi.fn();
  const graph = () =>
    ({
      nodes: {
        app: {
          name: 'app',
          type: 'app',
          data: { root: 'app', targets: { build: { executor: 'nx:noop' } } },
        },
      },
      dependencies: {},
      externalNodes: {},
    }) as unknown as ProjectGraph;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should leave the daemon's graph for Rust to read, without waiting for it", () => {
    const fromDaemon = graph();
    const handle = {} as any;
    const configurations = {} as any;
    const planner = {} as any;
    const built = {};
    adoptDaemonProjectGraph(fromDaemon, handle);
    native.buildGlobalTaskHasherOverDaemonGraph.mockReturnValue(built);

    expect(
      buildGlobalTaskHasherOverGraph(
        options,
        fromDaemon,
        readRootTsConfig,
        configurations,
        planner
      )
    ).toBe(built);

    const [call] = native.buildGlobalTaskHasherOverDaemonGraph.mock.calls;
    expect(call).toEqual([
      options,
      handle,
      {},
      readRootTsConfig,
      configurations,
      planner,
    ]);
    expect(call[1]).toBe(handle);
    expect(native.projectGraphForHashing).not.toHaveBeenCalled();
    expect(native.buildGlobalTaskHasher).not.toHaveBeenCalled();
    expect(readRootTsConfig).not.toHaveBeenCalled();
  });

  it('should hand Rust a graph it copies from JS', () => {
    const fromJs = graph();
    native.buildGlobalTaskHasher.mockReturnValue(null);

    expect(
      buildGlobalTaskHasherOverGraph(options, fromJs, readRootTsConfig)
    ).toBeNull();

    const [call] = native.buildGlobalTaskHasher.mock.calls;
    expect(call[0]).toBe(options);
    expect(call[1]).toBe(transformProjectGraphForRust(fromJs));
    expect(call.slice(2)).toEqual([readRootTsConfig, undefined, undefined]);
    expect(native.buildGlobalTaskHasherOverDaemonGraph).not.toHaveBeenCalled();
  });
});

describe('toRustProjectGraph', () => {
  const withServe = (serve: Record<string, unknown>) =>
    ({
      nodes: {
        app: {
          name: 'app',
          type: 'app',
          data: { root: 'app', targets: { serve } },
        },
      },
      dependencies: {},
      externalNodes: {},
    }) as unknown as ProjectGraph;

  it('should copy only the readyWhen keys the graph validated', () => {
    const readyWhen = {
      url: 'http://localhost',
      host: NaN,
      extra: () => {},
    };
    const copied = (continuous: unknown) =>
      toRustProjectGraph(withServe({ continuous, readyWhen }), '/root').nodes
        .app.targets.serve.readyWhen;

    expect(copied(true)).toEqual({ url: 'http://localhost' });
    expect(copied('true')).toBeUndefined();
    expect(copied(undefined)).toBeUndefined();
    expect(
      toRustProjectGraph(
        withServe({ continuous: true, readyWhen: { port: 1, host: 'h' } }),
        '/root'
      ).nodes.app.targets.serve.readyWhen
    ).toEqual({ port: 1, host: 'h' });
  });

  it('should keep only the string arrays of targetGroups', () => {
    const graph = {
      nodes: {
        app: {
          name: 'app',
          type: 'app',
          data: {
            root: 'app',
            targets: {},
            metadata: {
              targetGroups: { a: 'e2e', b: [1, 'e2e-ci'], c: ['e2e'] },
            },
          },
        },
      },
      dependencies: {},
      externalNodes: {},
    } as unknown as ProjectGraph;

    const rust = toRustProjectGraph(graph, '/root');

    expect(rust.nodes.app.targetGroups).toEqual([['e2e-ci'], ['e2e']]);
    expect(() => transferProjectGraph(rust)).not.toThrow();
  });

  it('should drop a defaultConfiguration that is not a string', () => {
    const rust = toRustProjectGraph(
      withServe({ executor: 'nx:noop', defaultConfiguration: true }),
      '/root'
    );

    expect(rust.nodes.app.targets.serve.defaultConfiguration).toBeUndefined();
    expect(() => transferProjectGraph(rust)).not.toThrow();
  });
});
