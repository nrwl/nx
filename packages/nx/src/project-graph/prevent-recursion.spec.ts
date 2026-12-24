import { GRAPH_BUILDER_NAME } from './prevent-recursion';

describe('preventRecursionInGraphConstruction', () => {
  it('looks for the graph builder by its real name', async () => {
    const { buildProjectGraphAndSourceMapsWithoutDaemon } =
      await vi.importActual<typeof import('./project-graph')>(
        './project-graph'
      );

    expect(GRAPH_BUILDER_NAME).toBe(
      buildProjectGraphAndSourceMapsWithoutDaemon.name
    );
  });
});
