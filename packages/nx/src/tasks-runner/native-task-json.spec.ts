import type { ProjectGraph } from '../config/project-graph';
import type { Task } from '../config/task-graph';
import { runCommandsOptionsJson } from './native-task-json';

describe('runCommandsOptionsJson', () => {
  const task = {
    id: 'proj:go',
    target: { project: 'proj', target: 'go' },
    overrides: { __overrides_unparsed__: [] },
  } as unknown as Task;
  const json = (options: unknown, executor = 'nx:run-commands') =>
    runCommandsOptionsJson(
      {
        nodes: {
          proj: {
            name: 'proj',
            type: 'lib',
            data: {
              root: 'libs/proj',
              targets: {
                go: {
                  executor,
                  options,
                  defaultConfiguration: 'prod',
                  configurations: { prod: { a: 1 } },
                },
              },
            },
          },
        },
        dependencies: {},
      } as unknown as ProjectGraph,
      task
    );

  it('sends what run-commands merges, with the default configuration', () => {
    const options = { command: 'echo', n: 1.5, list: [{ a: null }] };
    expect(JSON.parse(json(options)!)).toEqual({
      overrides: { __overrides_unparsed__: [] },
      configuration: 'prod',
      options,
      configurations: { prod: { a: 1 } },
    });
  });

  it('sends nothing for another executor', () => {
    expect(json({ command: 'echo' }, 'nx:noop')).toBeUndefined();
  });

  it('sends nothing JSON would not carry exactly', () => {
    class Instance {}
    for (const value of [
      new Date(0),
      NaN,
      Infinity,
      -0,
      BigInt(1),
      new Instance(),
      undefined,
      () => 1,
      { toJSON: () => 1 },
    ]) {
      expect(json({ command: 'echo', value })).toBeUndefined();
      expect(json({ command: 'echo', list: [value] })).toBeUndefined();
    }
  });
});
