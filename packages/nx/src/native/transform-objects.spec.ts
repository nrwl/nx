import type { ProjectGraph } from '../config/project-graph';
import { transferProjectGraph } from './index';
import {
  adoptDaemonProjectGraph,
  setGlobalDaemonTaskHasherOverGraph,
  toRustProjectGraph,
  transformProjectGraphForRust,
} from './transform-objects';

const native = vi.hoisted(() => ({
  setGlobalDaemonTaskHasher: vi.fn(),
  setGlobalDaemonTaskHasherOverDaemonGraph: vi.fn(),
  projectGraphForHashing: vi.fn(),
}));
vi.mock('./index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./index')>()),
  ...native,
}));

describe('setGlobalDaemonTaskHasherOverGraph', () => {
  const hashing = { runnerOptions: null };
  const nxJson = { namedInputs: { default: ['{projectRoot}/**/*'] } };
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
    adoptDaemonProjectGraph(fromDaemon, handle);

    setGlobalDaemonTaskHasherOverGraph(hashing, nxJson, fromDaemon);

    expect(native.setGlobalDaemonTaskHasherOverDaemonGraph.mock.calls).toEqual([
      [hashing, nxJson, handle, {}],
    ]);
    expect(
      native.setGlobalDaemonTaskHasherOverDaemonGraph.mock.calls[0][2]
    ).toBe(handle);
    expect(native.projectGraphForHashing).not.toHaveBeenCalled();
    expect(native.setGlobalDaemonTaskHasher).not.toHaveBeenCalled();
  });

  it('should hand Rust a graph it copies from JS', () => {
    const fromJs = graph();

    setGlobalDaemonTaskHasherOverGraph(hashing, nxJson, fromJs);

    const [call] = native.setGlobalDaemonTaskHasher.mock.calls;
    expect(call.slice(0, 2)).toEqual([hashing, nxJson]);
    expect(call[2]).toBe(transformProjectGraphForRust(fromJs));
    expect(
      native.setGlobalDaemonTaskHasherOverDaemonGraph
    ).not.toHaveBeenCalled();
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
