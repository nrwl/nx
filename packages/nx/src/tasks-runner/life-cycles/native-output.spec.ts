import type { Task } from '../../config/task-graph';
import { createNativeOutput } from './native-output';

vi.mock('../../native-bindings', () => ({
  createOutput: (settings: unknown) => settings,
}));
vi.mock('../../config/nx-json', () => ({ readNxJson: () => ({}) }));

const task = (id: string): Task => {
  const [project, target] = id.split(':');
  return {
    id,
    target: { project, target },
    overrides: { __overrides_unparsed__: [] },
  } as Task;
};

const settings = (...args: Parameters<typeof createNativeOutput>) =>
  createNativeOutput(...args) as unknown as Record<string, unknown>;

describe('createNativeOutput', () => {
  it("lists run-many's overrides, without nx release's version data", () => {
    const overrides = { prod: true, nxReleaseVersionData: { a: 1 } };
    const tasks = [task('a:build')];
    const lines = (kind: 'runMany' | 'runOne' | 'summary') =>
      settings(kind, { tasks, args: { targets: ['build'] }, overrides })
        .overrideLines;
    expect(lines('runMany')).toEqual(['  --prod=true']);
    expect(lines('runOne')).toEqual([]);
    expect(lines('summary')).toEqual([]);
  });

  it('hands on only a whole parallel count', () => {
    const parallel = (parallel?: number) =>
      settings('dynamic', { tasks: [], args: { targets: ['build'], parallel } })
        .parallel;
    expect(parallel(3)).toBe(3);
    expect(parallel(2.5)).toBeUndefined();
    expect(parallel(undefined)).toBeUndefined();
  });

  it("names the run's targets where its style prints them", () => {
    const tasks = [task('a:build'), task('b:build')];
    const targets = (kind: 'runMany' | 'summary' | 'dynamic') =>
      settings(kind, {
        tasks,
        projectNames: ['a', 'b'],
        args: { targets: ['build'] },
      }).targets;
    expect(targets('runMany')).toContain('build');
    expect(targets('dynamic')).toContain('build');
    expect(targets('summary')).toBeUndefined();
    expect(
      settings('runMany', { tasks: [], args: { targets: ['build'] } }).targets
    ).toBeUndefined();
  });

  it("reads the terminal's width as it is created", () => {
    const columns = process.stdout.columns;
    process.stdout.columns = 123;
    try {
      expect(settings('runMany', { tasks: [] }).columns).toBe(123);
    } finally {
      process.stdout.columns = columns;
    }
  });
});
