import * as native from '../native';
import { createTaskGraph } from './create-task-graph';
import './create-task-graph.spec';

// Every `createTaskGraph` spec again, against the Rust builder
beforeEach(() => {
  vi.stubEnv('NX_NATIVE_EXPERIMENT', 'true');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('fails when the Rust builder asks again for what it was given', () => {
  const build = vi.spyOn(native, 'buildTaskGraph').mockReturnValue({
    warnings: [],
    needsTargetPatterns: ['build-{a,b}'],
    needsProjectData: false,
  });

  expect(() =>
    createTaskGraph(
      {
        nodes: {
          app: {
            name: 'app',
            type: 'app',
            data: { root: 'app', targets: { build: {} } },
          },
        },
        dependencies: { app: [] },
      },
      {},
      ['app'],
      ['build'],
      undefined,
      {}
    )
  ).toThrow('asked for data it was already given');
  expect(build).toHaveBeenCalledTimes(2);
});
