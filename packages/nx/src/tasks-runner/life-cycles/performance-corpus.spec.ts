import { join } from 'path';
import { performance } from 'perf_hooks';
import { TaskReadiness } from '../../native-bindings';
import type { TaskGraph } from '../../config/task-graph';
import { performanceEnv } from './performance-analysis';
import { PerformanceLifeCycle } from './performance-life-cycle';

// Rust replays this corpus's runs and expects the JS summaries. When a JS
// change fails it here, run with -u and bring Rust in step.
const CORPUS = join(
  __dirname,
  '../../native/tasks/life_cycles/fixtures/performance-corpus.json'
);

const env = vi.hoisted(() => ({
  isCi: false,
  cloudUsed: false,
  cloudDisabled: false,
  cores: 4,
}));

vi.mock('../../utils/is-ci', () => ({ isCI: () => env.isCi }));
vi.mock('../../utils/nx-cloud-utils', () => ({
  isNxCloudUsed: () => env.cloudUsed,
  isNxCloudDisabled: () => env.cloudDisabled,
}));
vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>();
  const mocked = { ...os, availableParallelism: () => env.cores };
  return { ...mocked, default: mocked };
});

/** mulberry32, so the corpus is the same on every run */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STATUSES = [
  'success',
  'success',
  'failure',
  'local-cache',
  'local-cache-kept-existing',
  'remote-cache',
  'skipped',
  'stopped',
] as const;

const T0 = 1_750_000_000_000;

function makeCase(rand: () => number) {
  // Whole seconds in some runs, so finish estimates tie
  const grain = rand() < 0.3 ? 1000 : 1;
  const int = (n: number) => Math.floor(rand() * n);
  const ms = (n: number) => int(n / grain) * grain;
  const pick = <T>(xs: readonly T[]) => xs[int(xs.length)];
  const count = 1 + int(12);
  const tasks = Array.from({ length: count }, (_, i) => ({
    id: `p${i}:t`,
    continuous: rand() < 0.15,
    parallelism: rand() >= 0.15,
  }));
  const dependencies: Record<string, string[]> = {};
  const continuousDependencies: Record<
    string,
    { id: string; waitFor?: 'ready' | 'started' }[]
  > = {};
  for (const [i, t] of tasks.entries()) {
    dependencies[t.id] = [];
    continuousDependencies[t.id] = [];
    for (const dep of tasks.slice(0, i)) {
      if (rand() >= 0.35) continue;
      if (dep.continuous) {
        const waitFor = pick(['ready', 'started', undefined] as const);
        continuousDependencies[t.id].push(
          waitFor ? { id: dep.id, waitFor } : { id: dep.id }
        );
      } else {
        dependencies[t.id].push(dep.id);
      }
    }
  }

  const events: any[] = [];
  const discrete = tasks.filter((t) => !t.continuous);
  if (discrete.length > 1 && rand() < 0.3) {
    const ids = discrete.filter(() => rand() < 0.6).map((t) => t.id);
    if (ids.length > 1) events.push({ op: 'batch', ids });
  }
  for (const t of tasks.filter((t) => t.continuous)) {
    for (let n = int(4); n > 0; n--) {
      events.push({
        op: 'ready',
        id: t.id,
        now: T0 + ms(4000),
        status: pick(['ready', 'ready', 'pending'] as const),
      });
    }
  }
  // Some runs are short, as cached ones are, so coordinator time dominates
  const longest = pick([25000, 25000, 300]);
  const ends = tasks
    .filter(() => rand() < 0.95)
    .map((t) => {
      const start = T0 + ms(6000);
      return {
        id: t.id,
        status: pick(STATUSES),
        start: rand() < 0.08 ? undefined : start,
        end: rand() < 0.08 ? undefined : start + ms(longest),
      };
    });
  // A task can end over two calls, the second without its start
  for (const e of ends.filter(() => rand() < 0.05)) {
    ends.push({ ...e, start: undefined });
  }
  while (ends.length) {
    events.push({ op: 'end', results: ends.splice(0, 1 + int(3)) });
  }
  for (let i = events.length - 1; i > 0; i--) {
    const j = int(i + 1);
    [events[i], events[j]] = [events[j], events[i]];
  }

  const origin = performance.timeOrigin;
  const hashMeasures = Array.from({ length: int(5) }, () => {
    const start = T0 - 3000 + int(5000) - origin;
    return {
      name: pick(['hashMultipleTasks', 'hashSingleTask', 'other']),
      startTime: start,
      duration: int(2500),
    };
  });

  return {
    tasks,
    dependencies,
    continuousDependencies,
    parallel: 1 + int(rand() < 0.5 ? 2 : 5),
    skipNxCache: rand() < 0.2,
    withNxJson: rand() < 0.7,
    isCi: rand() < 0.5,
    cloudUsed: rand() < 0.4,
    cloudDisabled: rand() < 0.2,
    distributing: rand() < 0.2,
    cores: 1 + int(8),
    hashMeasures,
    events,
  };
}

function run(c: ReturnType<typeof makeCase>) {
  Object.assign(env, {
    isCi: c.isCi,
    cloudUsed: c.cloudUsed,
    cloudDisabled: c.cloudDisabled,
    cores: c.cores,
  });
  if (c.distributing) {
    process.env.NX_CLOUD_DISTRIBUTED_EXECUTION_AGENT_COUNT = '3';
  } else {
    delete process.env.NX_CLOUD_DISTRIBUTED_EXECUTION_AGENT_COUNT;
  }
  vi.spyOn(performance, 'getEntriesByType').mockReturnValue(
    c.hashMeasures as any
  );
  const graphTasks = Object.fromEntries(
    c.tasks.map((t) => [
      t.id,
      {
        id: t.id,
        target: { project: t.id.split(':')[0], target: 't' },
        overrides: {},
        outputs: [],
        continuous: t.continuous,
        parallelism: t.parallelism,
      },
    ])
  );
  const taskGraph = {
    roots: [],
    tasks: graphTasks,
    dependencies: Object.fromEntries(
      Object.entries(c.dependencies).map(([id, deps]) => [
        id,
        deps.map((d) => ({ id: d })),
      ])
    ),
    continuousDependencies: c.continuousDependencies,
  } as unknown as TaskGraph;
  const options = {
    skipNxCache: c.skipNxCache,
    nxJson: c.withNxJson ? {} : undefined,
  };
  const lc = new PerformanceLifeCycle(taskGraph, options);
  lc.startCommand(undefined, c.parallel);
  for (const e of c.events) {
    if (e.op === 'batch') {
      lc.registerRunningBatch('b', {
        executorName: 'x',
        taskIds: e.ids,
      } as any);
    } else if (e.op === 'ready') {
      vi.spyOn(Date, 'now').mockReturnValue(e.now);
      lc.setTaskReadiness(
        e.id,
        e.status === 'ready' ? TaskReadiness.Ready : TaskReadiness.Pending
      );
      vi.mocked(Date.now).mockRestore();
    } else {
      lc.endTasks(
        e.results.map((r) => ({
          task: { ...graphTasks[r.id], startTime: r.start, endTime: r.end },
          status: r.status,
          code: 0,
        }))
      );
    }
  }
  return {
    tasks: c.tasks,
    dependencies: c.dependencies,
    continuousDependencies: c.continuousDependencies,
    parallel: c.parallel,
    events: c.events,
    env: performanceEnv(options),
    summary: lc.getSummary(),
  };
}

describe('performance summary corpus', () => {
  const distributing = process.env.NX_CLOUD_DISTRIBUTED_EXECUTION_AGENT_COUNT;
  afterAll(() => {
    if (distributing === undefined) {
      delete process.env.NX_CLOUD_DISTRIBUTED_EXECUTION_AGENT_COUNT;
    } else {
      process.env.NX_CLOUD_DISTRIBUTED_EXECUTION_AGENT_COUNT = distributing;
    }
  });

  it('records what the JS analysis makes of random runs', async () => {
    const rand = random(0x5eed);
    const corpus = Array.from({ length: 300 }, () => run(makeCase(rand)));
    expect(corpus.filter((c) => c.summary).length).toBeGreaterThan(250);
    await expect(JSON.stringify(corpus) + '\n').toMatchFileSnapshot(CORPUS);
  });
});
