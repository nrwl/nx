import type { ProjectGraph } from '../config/project-graph';
import { transferProjectGraph } from './index';
import { toRustProjectGraph } from './transform-objects';

describe('toRustProjectGraph', () => {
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
});
