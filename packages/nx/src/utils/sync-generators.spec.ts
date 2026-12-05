vi.unmock('../project-graph/project-graph');
vi.mock('../daemon/client/client', () => ({
  daemonClient: {
    enabled: vi.fn(),
    getProjectGraphAndSourceMaps: vi.fn(),
  },
}));
vi.mock('../command-line/generate/generator-utils', () => ({
  getGeneratorInformation: vi.fn(),
}));

import { getGeneratorInformation } from '../command-line/generate/generator-utils';
import type { ProjectGraph } from '../config/project-graph';
import { daemonClient } from '../daemon/client/client';
import { createProjectGraphAsync } from '../project-graph/project-graph';
import { getSyncGeneratorChanges } from './sync-generators';

const graph = (name: string): ProjectGraph => ({
  nodes: { [name]: { name, type: 'lib', data: { root: name } } },
  dependencies: {},
});

describe('getSyncGeneratorChanges without the daemon', () => {
  const callerGraph = graph('from-caller');
  const rebuiltGraph = graph('rebuilt');
  let graphsSeenByGenerators: ProjectGraph[];

  beforeEach(() => {
    graphsSeenByGenerators = [];
    // Off for the sync run. On afterwards, so a graph request that is not
    // answered by the caller's graph resolves to `rebuiltGraph`.
    vi.mocked(daemonClient.enabled)
      .mockReset()
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    vi.mocked(daemonClient.getProjectGraphAndSourceMaps).mockResolvedValue({
      projectGraph: rebuiltGraph,
      sourceMaps: {},
    });
    vi.mocked(getGeneratorInformation).mockReturnValue({
      implementationFactory: () => async () => {
        graphsSeenByGenerators.push(await createProjectGraphAsync());
      },
    } as any);
  });

  it('gives each generator the graph the caller already built', async () => {
    await getSyncGeneratorChanges(
      ['@scope/a:sync', '@scope/b:sync'],
      callerGraph
    );

    expect(graphsSeenByGenerators).toEqual([callerGraph, callerGraph]);
    expect(graphsSeenByGenerators[0]).toBe(callerGraph);
    expect(daemonClient.getProjectGraphAndSourceMaps).not.toHaveBeenCalled();
  });

  it('stops reusing the graph once the generators have run', async () => {
    await getSyncGeneratorChanges(['@scope/a:sync'], callerGraph);

    expect(await createProjectGraphAsync()).toBe(rebuiltGraph);
  });
});
