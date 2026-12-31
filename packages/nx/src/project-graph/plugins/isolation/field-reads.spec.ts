import { hashObject } from '../../../hasher/file-hasher';
import { ProjectGraphBuilder } from '../../project-graph-builder';
import type { CreateDependenciesContext } from '../public-api';
import { recordContextReads } from './field-reads';

describe('recordContextReads', () => {
  const context = (): CreateDependenciesContext => ({
    fileMap: {
      projectFileMap: { a: [{ file: 'a/x.ts', hash: 'x' }], b: [] },
      nonProjectFiles: [
        { file: 'README.md', hash: 'r', deps: [['b', 'a', 'static']] },
      ],
    },
    filesToProcess: {
      projectFileMap: { a: [{ file: 'a/x.ts', hash: 'x' }] },
      nonProjectFiles: [],
    },
    projects: {
      a: { root: 'a', targets: { build: {} } },
      b: { root: 'b', tags: ['t'] },
    },
    externalNodes: {},
    nxJsonConfiguration: {},
    workspaceRoot: '/ws',
  });
  const readsOf = (use: (context: CreateDependenciesContext) => unknown) => {
    const reads = new Set<string>();
    use(recordContextReads(context(), reads));
    return [...reads].sort();
  };

  it.each<[string, string[], (context: CreateDependenciesContext) => unknown]>([
    ['nothing', [], () => {}],
    ['a plain field', ['workspaceRoot'], (c) => c.workspaceRoot],
    ['project names', ['projects.'], (c) => Object.keys(c.projects)],
    ['a missing project', ['projects.'], (c) => c.projects.none],
    [
      'a project field',
      ['projects.', 'projects.root'],
      (c) => Object.values(c.projects).map(({ root }) => root),
    ],
    [
      'a field one project lacks',
      ['projects.', 'projects.tags'],
      (c) => Object.values(c.projects).map((p) => p.tags),
    ],
    [
      'whole projects',
      ['projects.', 'projects.root', 'projects.tags', 'projects.targets'],
      (c) => JSON.stringify(c.projects),
    ],
    [
      'spread projects',
      ['projects.', 'projects.root', 'projects.targets'],
      (c) => ({ ...c.projects.a }),
    ],
    [
      'hashed projects',
      ['projects.', 'projects.root', 'projects.targets'],
      (c) => hashObject(c.projects.a),
    ],
    [
      'file names',
      ['fileMap.', 'filesToProcess.'],
      (c) => [
        c.fileMap.projectFileMap.a.map(({ file }) => file),
        c.filesToProcess.projectFileMap.a[0].file,
      ],
    ],
    [
      'a file hash',
      ['fileMap', 'fileMap.'],
      (c) => c.fileMap.projectFileMap.a[0].hash,
    ],
    [
      'the dependencies of a file',
      ['fileMap', 'fileMap.'],
      (c) => c.fileMap.nonProjectFiles[0].deps,
    ],
    [
      'a spread file',
      ['filesToProcess', 'filesToProcess.'],
      (c) => ({ ...c.filesToProcess.projectFileMap.a[0] }),
    ],
  ])('should record reading %s', (_, expected, use) => {
    expect(readsOf(use)).toEqual(expected);
  });

  it('should stay cloneable, recording everything', () => {
    let clone: unknown;
    const reads = readsOf((c) => (clone = structuredClone(c)));

    expect(clone).toEqual(context());
    expect(reads).toEqual(
      expect.arrayContaining([
        ...Object.keys(context()).filter((field) => field !== 'projects'),
        'projects.root',
        'projects.tags',
        'projects.targets',
      ])
    );
  });

  it('should give the plugin the values it writes', () => {
    const original = context();
    const recorded = recordContextReads(original, new Set());

    recorded.projects.a.root = 'other';
    recorded.fileMap.projectFileMap.a[0].deps = ['b'];
    expect(recorded.projects.a.root).toBe('other');
    expect(recorded.fileMap.projectFileMap.a[0].deps).toEqual(['b']);

    recorded.projects = {};
    recorded.workspaceRoot = '/other';
    expect(recorded.projects).toEqual({});
    expect(recorded.workspaceRoot).toBe('/other');
  });

  it('should give the same object on every read', () => {
    const recorded = recordContextReads(context(), new Set());

    expect(recorded.projects).toBe(recorded.projects);
    expect(recorded.projects.a).toBe(recorded.projects.a);
    expect(recorded.fileMap).toBe(recorded.fileMap);
  });

  it('should work with the graph builder', () => {
    const recorded = recordContextReads(context(), new Set());
    const builder = new ProjectGraphBuilder(
      null,
      recorded.fileMap.projectFileMap,
      recorded.fileMap.nonProjectFiles
    );
    for (const [name, data] of Object.entries(recorded.projects)) {
      builder.addNode({ name, type: 'lib', data });
    }
    builder.addStaticDependency('a', 'b', 'a/x.ts');

    expect(builder.getUpdatedProjectGraph().dependencies.a).toEqual([
      { source: 'a', target: 'b', type: 'static' },
    ]);
  });
});
