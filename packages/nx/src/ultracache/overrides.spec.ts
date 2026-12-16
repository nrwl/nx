import { join } from 'path';
import { TempFs } from '../internal-testing-utils/temp-fs';
import type { ProjectGraph } from '../config/project-graph';
import type { TaskGraph } from '../config/task-graph';

const HEAD = 'a'.repeat(40);
let configurationDb: ReturnType<typeof connectToNxDb>;

vi.mock('../tasks-runner/utils', () => ({
  getExecutorForTask: vi.fn((task: { target: { target: string } }) => ({
    hasherFactory: task.target.target === 'custom' ? () => ({}) : undefined,
  })),
}));

import {
  closeDbConnection,
  connectToNxDb,
  UltracacheConfigurationStore,
} from '../native';
import {
  applyUltracacheTaskDefaults,
  buildUltracacheOverrides,
} from './overrides';

function node(name: string, root: string, targets: Record<string, any>) {
  return { name, type: 'lib' as const, data: { root, targets } };
}

const projectGraph: ProjectGraph = {
  nodes: {
    web: node('web', 'apps/web', {
      build: { executor: 'nx:run-commands', cache: true },
      lint: {
        executor: 'nx:run-commands',
        cache: true,
        ultracache: { mode: 'off' },
      },
      custom: { executor: 'nx:run-commands', cache: true },
    }),
    ui: node('ui', 'libs/ui', {
      build: { executor: 'nx:run-commands', cache: true },
    }),
    root: node('root', '.', {
      build: { executor: 'nx:run-commands', cache: true },
    }),
  },
  dependencies: { web: [], ui: [], root: [] },
  externalNodes: {},
};

function task(project: string, target: string) {
  return {
    id: `${project}:${target}`,
    target: { project, target },
    overrides: {},
    outputs: [],
    projectRoot: projectGraph.nodes[project].data.root,
    cache: true,
    parallelism: true,
    // As createTaskGraph does: the task carries its target's ultracache config.
    ultracache: projectGraph.nodes[project].data.targets[target]?.ultracache,
  };
}

function graph(...ids: string[]): TaskGraph {
  const tasks = Object.fromEntries(
    ids.map((id) => {
      const [project, target] = id.split(':');
      return [id, task(project, target)];
    })
  );
  return {
    roots: ids,
    tasks,
    dependencies: Object.fromEntries(ids.map((id) => [id, []])),
    continuousDependencies: Object.fromEntries(ids.map((id) => [id, []])),
  };
}

function writeConfigurations(entries: Record<string, unknown>) {
  return new UltracacheConfigurationStore(configurationDb).import({
    requestedCommit: HEAD,
    configurationsJson: JSON.stringify(entries),
  });
}

describe('applyUltracacheTaskDefaults', () => {
  it.each([true, false])(
    'applies %s without changing target settings or explicit overrides',
    (includeUnstableFiles) => {
      const tasks = graph('web:lint', 'web:build', 'ui:build', 'root:build');
      const target = projectGraph.nodes.web.data.targets!.lint.ultracache;
      tasks.tasks['web:build'].ultracache = {
        includeUnstableFiles: !includeUnstableFiles,
      };
      tasks.tasks['ui:build'].target.configuration = 'production';
      const resolve = vi.fn(({ project }) =>
        project === 'root' ? undefined : { includeUnstableFiles }
      );

      applyUltracacheTaskDefaults(tasks, resolve);

      expect(tasks.tasks['web:lint'].ultracache).toEqual({
        mode: 'off',
        includeUnstableFiles,
      });
      expect(target).toEqual({ mode: 'off' });
      expect(tasks.tasks['web:build'].ultracache.includeUnstableFiles).toBe(
        !includeUnstableFiles
      );
      expect(resolve).toHaveBeenCalledWith({
        project: 'ui',
        target: 'build',
        configuration: 'production',
      });
      expect(tasks.tasks['ui:build'].ultracache).toEqual({
        includeUnstableFiles,
      });
      expect(tasks.tasks['root:build'].ultracache).toBeUndefined();
    }
  );

  it('leaves the task unchanged if resolving its default fails', () => {
    const tasks = graph('web:lint');
    applyUltracacheTaskDefaults(tasks, () => {
      throw new Error('invalid default');
    });
    expect(tasks.tasks['web:lint'].ultracache).toEqual({ mode: 'off' });
  });
});

describe('buildUltracacheOverrides', () => {
  let tempFs: TempFs;

  beforeEach(() => {
    tempFs = new TempFs('ultracache-overrides');
    configurationDb = connectToNxDb(join(tempFs.tempDir, 'db'), 'ultracache');
  });

  afterEach(() => {
    closeDbConnection(configurationDb);
    tempFs.cleanup();
  });

  it('uses flat entries, including one that read nothing', () => {
    const configurations = writeConfigurations({
      'web:build': {
        commit: HEAD,
        inputs: ['apps/web/src/**/*.ts', 'dist/libs/ui/index.js'],
        outputs: [],
      },
      'root:build': { commit: HEAD, inputs: [], outputs: [] },
    });
    const result = buildUltracacheOverrides(
      projectGraph,
      graph('web:build', 'ui:build', 'root:build'),
      configurations
    );
    expect(result.used).toEqual(['root:build', 'web:build']);
    expect(result.diagnostics.map((d) => [d.reason, d.taskId])).toEqual([
      ['missing', 'ui:build'],
    ]);
  });

  it('withholds disabled, custom-hasher, and invalid-glob tasks', () => {
    const configurations = writeConfigurations({
      'web:lint': { commit: HEAD, inputs: [], outputs: [] },
      'web:custom': { commit: HEAD, inputs: [], outputs: [] },
      'ui:build': {
        commit: HEAD,
        inputs: ['libs/ui/a.ts', 'libs/./ui/*.gen'],
        outputs: [],
      },
    });
    const result = buildUltracacheOverrides(
      projectGraph,
      graph('web:lint', 'web:custom', 'ui:build'),
      configurations
    );
    expect(result.used).toEqual([]);
    expect(result.diagnostics.map((d) => [d.reason, d.taskId])).toEqual([
      ['invalid-glob', 'ui:build'],
      ['custom-hasher', 'web:custom'],
      ['disabled', 'web:lint'],
    ]);
    expect(result.diagnostics[0].glob).toBe('libs/./ui/*.gen');
  });

  it('withholds continuous tasks even when a configuration is stored', () => {
    const configurations = writeConfigurations({
      'web:serve': { commit: HEAD, inputs: ['apps/web/src/a.ts'], outputs: [] },
      'web:build': { commit: HEAD, inputs: ['apps/web/src/a.ts'], outputs: [] },
    });
    const taskGraph = graph('web:serve', 'web:build');
    taskGraph.tasks['web:serve'].continuous = true;
    const result = buildUltracacheOverrides(
      projectGraph,
      taskGraph,
      configurations
    );
    expect(result.used).toEqual(['web:build']);
    expect(result.diagnostics.map((d) => [d.reason, d.taskId])).toEqual([
      ['continuous', 'web:serve'],
    ]);
  });
});
