import type { Task } from '../config/task-graph';
import { setWorkspaceRoot, workspaceRoot } from '../utils/workspace-root';
import {
  findInvocationLoop,
  getInvocationAncestors,
  serializeInvocationAncestors,
} from './invocation-ancestors';

function task(id: string, overrides: Record<string, unknown> = {}): Task {
  const [project, target] = id.split(':');
  return {
    id,
    target: { project, target },
    overrides,
    outputs: [],
    projectRoot: `libs/${project}`,
  } as unknown as Task;
}

// The ancestors a nested Nx process sees when `tasks` started it, one hop per
// entry, outermost first.
function ancestorsOf(...hops: Task[][]) {
  for (const hop of hops) {
    process.env.NX_INVOCATION_ANCESTORS = serializeInvocationAncestors(hop);
  }
  return getInvocationAncestors();
}

describe('invocation ancestors', () => {
  const originalEnv = process.env;
  const originalWorkspaceRoot = workspaceRoot;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.NX_INVOCATION_ANCESTORS;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  afterEach(() => {
    setWorkspaceRoot(originalWorkspaceRoot);
  });

  it('should not report a loop in a root invocation', () => {
    expect(findInvocationLoop(task('a:build'), ancestorsOf())).toBeNull();
  });

  it('should report a task that re-runs an ancestor task', () => {
    const ancestors = ancestorsOf([task('a:build')], [task('b:build')]);

    expect(findInvocationLoop(task('a:build'), ancestors)).toEqual({
      chain: ['a:build', 'b:build'],
      inBatch: false,
    });
  });

  it('should allow a task its ancestor process runs beside the spawning task', () => {
    // `nx run-many -t slow,nested` runs a:slow and b:nested side by side, and
    // b:nested runs a:slow again in a nested Nx process.
    const ancestors = ancestorsOf([task('b:nested')]);

    expect(findInvocationLoop(task('a:slow'), ancestors)).toBeNull();
  });

  it('should count every task of a batch ancestor', () => {
    const ancestors = ancestorsOf([task('a:build'), task('b:build')]);

    expect(findInvocationLoop(task('b:build'), ancestors)).toEqual({
      chain: ['b:build (in a batch of 2 tasks)'],
      inBatch: true,
    });
  });

  it('should tell a batch on the way to the loop from one that runs the task', () => {
    const ancestors = ancestorsOf(
      [task('a:build')],
      [task('b:build'), task('c:build')]
    );

    expect(findInvocationLoop(task('a:build'), ancestors)).toEqual({
      chain: ['a:build', 'b:build (in a batch of 2 tasks)'],
      inBatch: false,
    });
  });

  it('should allow one re-run of an ancestor task with different overrides', () => {
    const ancestors = ancestorsOf([task('a:build')]);

    expect(
      findInvocationLoop(task('a:build', { flag: true }), ancestors)
    ).toBeNull();
  });

  it('should report a task whose overrides change on every hop', () => {
    const ancestors = ancestorsOf(
      [task('a:build')],
      [task('a:build', { depth: 1 })]
    );

    expect(
      findInvocationLoop(task('a:build', { depth: 2 }), ancestors)
    ).not.toBeNull();
  });

  it('should treat a malformed NX_INVOCATION_ANCESTORS as a root invocation', () => {
    process.env.NX_INVOCATION_ANCESTORS = '123,456';
    expect(getInvocationAncestors()).toEqual([]);

    process.env.NX_INVOCATION_ANCESTORS = JSON.stringify([{ workspaceRoot }]);
    expect(getInvocationAncestors()).toEqual([]);

    process.env.NX_INVOCATION_ANCESTORS = JSON.stringify([
      { tasks: { 'a:build': 'h' } },
    ]);
    expect(getInvocationAncestors()).toEqual([]);
  });

  it('should allow the same task in a nested Nx process of another workspace', () => {
    setWorkspaceRoot('/repos/outer');
    const ancestors = ancestorsOf([task('app:build')]);

    setWorkspaceRoot('/repos/inner');
    expect(findInvocationLoop(task('app:build'), ancestors)).toBeNull();
  });

  it('should report a loop that re-enters the workspace through another one', () => {
    setWorkspaceRoot('/repos/outer');
    process.env.NX_INVOCATION_ANCESTORS = serializeInvocationAncestors([
      task('app:build'),
    ]);
    setWorkspaceRoot('/repos/inner');
    process.env.NX_INVOCATION_ANCESTORS = serializeInvocationAncestors([
      task('app:build'),
    ]);

    setWorkspaceRoot('/repos/outer');
    expect(
      findInvocationLoop(task('app:build'), getInvocationAncestors())
    ).toEqual({ chain: ['app:build', 'app:build'], inBatch: false });
  });

  it('should pass on only the inherited ancestors for a batch too large for one env string', () => {
    const inherited = ancestorsOf([task('outer:build')]);
    const batch = Array.from({ length: 2000 }, (_, i) =>
      task(`maven-module-with-a-long-name-${i}:install`)
    );

    const serialized = serializeInvocationAncestors(batch);

    expect(Buffer.byteLength(serialized)).toBeLessThan(128 * 1024);
    expect(JSON.parse(serialized)).toEqual(inherited);
  });

  it('should list every member of a batch that fits in one env string', () => {
    const batch = Array.from({ length: 50 }, (_, i) => task(`lib${i}:build`));

    const ancestors = JSON.parse(serializeInvocationAncestors(batch));

    expect(ancestors).toHaveLength(1);
    expect(Object.keys(ancestors[0].tasks)).toEqual(batch.map((t) => t.id));
  });
});
