import { join } from 'path';
import { format } from 'util';
import type { Task } from '../../config/task-graph';
import { output } from '../../utils/output';
import * as taskHistoryUtils from '../../utils/task-history';
import * as rustStatic from './rust-terminal-output-life-cycle';
import * as staticOne from './static-run-one-terminal-output-life-cycle';
import * as staticMany from './static-run-many-terminal-output-life-cycle';
import * as summary from './summary-terminal-output-life-cycle';
import * as invoke from './invoke-runner-terminal-output-life-cycle';
import * as dynOne from './dynamic-run-one-terminal-output-life-cycle';
import * as dynMany from './dynamic-run-many-terminal-output-life-cycle';
import * as rustDynamic from './rust-dynamic-output-life-cycle';
import * as tui from './tui-summary-life-cycle';
import * as rustTui from './rust-tui-summary-life-cycle';
import { createNativeOutput } from './native-output';

// Rust replays this corpus's native calls and expects the JS life cycles'
// bytes. When a JS change fails it here, run with -u and bring Rust in step.
const CORPUS = join(
  __dirname,
  '../../native/tasks/orchestrator/fixtures/terminal-corpus.json'
);

const native = vi.hoisted(() => ({ calls: [] as unknown[] }));

const colors = vi.hoisted(() => ({ on: false }));

// output.ts keeps picocolors' functions, so these look up the variant's colors
vi.mock('picocolors', async (importOriginal) => {
  const pc = await importOriginal<typeof import('picocolors')>();
  const both = { true: pc.createColors(true), false: pc.createColors(false) };
  const mocked = Object.fromEntries(
    Object.entries(both.false)
      .filter(([, value]) => typeof value === 'function')
      .map(([name]) => [
        name,
        (...args: unknown[]) => (both[`${colors.on}`] as any)[name](...args),
      ])
  );
  Object.defineProperty(mocked, 'isColorSupported', {
    get: () => colors.on,
    enumerable: true,
  });
  return Object.assign(mocked, { default: mocked });
});
vi.mock('../../native-bindings', async (importOriginal) => {
  const { isLogGroupingEnabled } = await import('../../utils/output');
  const real = await importOriginal<Record<string, any>>();
  const createOutput = (settings: any) => {
    const cls =
      settings.kind === 'dynamic'
        ? 'DynamicOutput'
        : settings.kind === 'tui'
          ? 'TuiSummary'
          : 'TerminalOutput';
    native.calls.push({
      cls,
      op: 'createOutput',
      args: [settings, isLogGroupingEnabled()],
    });
    // Only the class's own methods, as the composite looks for hooks
    return new Proxy(
      {},
      {
        get: (_, op: string) =>
          typeof real[cls].prototype[op] === 'function'
            ? (...args: unknown[]) => {
                native.calls.push({ cls, op, args });
                // run-many with no projects is done once it starts
                if (cls === 'DynamicOutput' && op === 'writeStart') {
                  return !settings.runOne && settings.projectNames.length === 0;
                }
              }
            : undefined,
      }
    );
  };
  return {
    ...real,
    createOutput,
    flushTerminal: () => {},
  };
});
vi.mock('../../config/nx-json', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readNxJson: () => ({}),
}));
vi.mock('../../utils/nx-cloud-utils', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isNxCloudUsed: () => false,
}));
// Routing would take the writes this captures
vi.mock('../native-terminal', () => ({
  shareTerminal: () => Promise.resolve(),
  unshareTerminal: () => {},
}));
vi.mock('../terminal-output-path', () => ({
  terminalOutputPathForHash: (hash: string) => `/cache/terminalOutputs/${hash}`,
}));
vi.mock('../../utils/cache-directory', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  cacheDir: '/cache',
}));
vi.mock('./task-history-life-cycle', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  printNativeFlakyTasksMessage: () => {},
}));

const VARIANTS = {
  'columns-unset': { columns: undefined, grouping: false, colors: false },
  'columns-unset-grouped': {
    columns: undefined,
    grouping: true,
    colors: false,
  },
  'columns-40': { columns: 40, grouping: false, colors: false },
  'columns-40-grouped': { columns: 40, grouping: true, colors: false },
  'colors-columns-unset': { columns: undefined, grouping: false, colors: true },
  'colors-columns-unset-grouped': {
    columns: undefined,
    grouping: true,
    colors: true,
  },
  'colors-columns-40': { columns: 40, grouping: false, colors: true },
  'colors-columns-40-grouped': { columns: 40, grouping: true, colors: true },
};

const task = (
  id: string,
  extra: { unparsed?: string[]; hash?: string; continuous?: boolean } = {}
) => {
  const at = id.lastIndexOf(':');
  return {
    id,
    target: { project: id.slice(0, at), target: id.slice(at + 1) },
    overrides: { __overrides_unparsed__: extra.unparsed ?? [] },
    hash: extra.hash,
    continuous: !!extra.continuous,
  } as unknown as Task;
};
const res = (t: Task, status: string, terminalOutput?: string) => ({
  task: t,
  status,
  terminalOutput,
  code: status === 'failure' ? 1 : 0,
});

describe('the terminal corpus Rust replays', () => {
  let intervals: (Function | null)[];
  let written: [string, string][];

  beforeEach(() => {
    vi.spyOn(taskHistoryUtils, 'getTaskHistory').mockReturnValue(null);
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: Function) =>
      intervals.push(fn)) as any);
    vi.spyOn(globalThis, 'clearInterval').mockImplementation(((id: number) => {
      if (id) intervals[id - 1] = null;
    }) as any);
    const capture = (name: string, text: string) => {
      const last = written[written.length - 1];
      if (!text) return;
      if (last?.[0] === name) last[1] += text;
      else written.push([name, text]);
    };
    for (const [stream, name] of [
      [process.stdout, 'out'],
      [process.stderr, 'err'],
    ] as const) {
      vi.spyOn(stream, 'write').mockImplementation(((chunk, ...rest) => {
        capture(name, typeof chunk === 'string' ? chunk : chunk.toString());
        rest.find((a) => typeof a === 'function')?.();
        return true;
      }) as typeof stream.write);
    }
    // vitest takes console's writes before they reach the streams
    for (const [method, name] of [
      ['log', 'out'],
      ['info', 'out'],
      ['warn', 'err'],
      ['error', 'err'],
    ] as const) {
      vi.spyOn(console, method).mockImplementation((...args) =>
        capture(name, format(...args) + '\n')
      );
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.GITHUB_ACTIONS;
    colors.on = false;
  });

  // figures draws plainer glyphs on Windows, and Rust replays it elsewhere
  it.skipIf(process.platform === 'win32')(
    'holds what the JS life cycles write and what Rust is called with',
    async () => {
      const corpus: Record<string, Record<string, unknown>> = {};
      for (const [variant, { columns, grouping, colors: on }] of Object.entries(
        VARIANTS
      )) {
        colors.on = on;
        const columnsWas = Object.getOwnPropertyDescriptor(
          process.stdout,
          'columns'
        );
        Object.defineProperty(process.stdout, 'columns', {
          value: columns,
          configurable: true,
        });
        if (grouping) process.env.GITHUB_ACTIONS = 'true';
        else delete process.env.GITHUB_ACTIONS;
        corpus[variant] = {};
        try {
          for (const [name, scenario] of Object.entries(scenarios())) {
            const js = await record(true, scenario);
            // Rust writes everything, so the wrappers write nothing themselves
            expect(await record(false, scenario)).toEqual([]);
            const calls = native.calls;
            corpus[variant][name] = {
              // napi reads only these fields of a task
              calls: JSON.parse(
                JSON.stringify(calls, (_, v) =>
                  v?.target && v.id ? { id: v.id, hash: v.hash } : v
                )
              ),
              js,
            };
          }
        } finally {
          if (columnsWas)
            Object.defineProperty(process.stdout, 'columns', columnsWas);
          else delete (process.stdout as { columns?: number }).columns;
        }
      }
      await expect(JSON.stringify(corpus, null, 1) + '\n').toMatchFileSnapshot(
        CORPUS
      );
    }
  );

  async function record(js: boolean, scenario: Scenario) {
    written = [];
    intervals = [];
    native.calls = [];
    (output as unknown as { atLineStart: boolean }).atLineStart = true;
    const listeners = ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP'].map(
      (event) => [event, process.listeners(event as 'exit')] as const
    );
    try {
      await scenario({
        make: (kind, p) => make(js, kind, p),
        tick: () =>
          js
            ? intervals.forEach((fn) => fn?.())
            : native.calls.push({ op: 'tick', args: [] }),
        signal: () => process.emit('SIGINT' as 'exit', 0),
      });
    } finally {
      for (const [event, before] of listeners) {
        for (const listener of process.listeners(event as 'exit')) {
          if (!before.includes(listener)) {
            process.off(event as 'exit', listener);
          }
        }
      }
    }
    return written.map(([stream, text]) => [stream, normalizeTimes(text)]);
  }
});

/** Durations differ run to run; Rust's replay normalizes its own the same way */
const normalizeTimes = (text: string) =>
  text.replace(/\((\d+(ns|μs|ms|s|m|h))?\)/g, '(T)');

type Kind =
  | 'staticOne'
  | 'staticMany'
  | 'summary'
  | 'invoke'
  | 'dynOne'
  | 'dynMany'
  | 'tui';
type Made = { lc: any; printSummary?: () => void };
type Scenario = (h: {
  make: (kind: Kind, p: any) => Promise<Made>;
  tick: () => void;
  signal: () => void;
}) => Promise<void>;

async function make(js: boolean, kind: Kind, p: any): Promise<Made> {
  const made = await make0(js, kind, p);
  // Hooks one life cycle has and the other lacks are no-ops
  const lc = new Proxy(made.lc, {
    get: (t, k) =>
      typeof t[k] === 'function' ? t[k].bind(t) : k in t ? t[k] : () => {},
  });
  return { ...made, lc };
}

async function make0(js: boolean, kind: Kind, p: any): Promise<Made> {
  switch (kind) {
    case 'staticOne':
      return {
        lc: js
          ? new staticOne.StaticRunOneTerminalOutputLifeCycle(
              p.initiatingProject,
              p.projectNames,
              p.tasks,
              p.args
            )
          : rustStatic.createRustTerminalOutputLifeCycle(
              createNativeOutput('runOne', p),
              'runOne'
            ),
      };
    case 'staticMany':
      return {
        lc: js
          ? new staticMany.StaticRunManyTerminalOutputLifeCycle(
              p.projectNames,
              p.tasks,
              p.args,
              p.overrides
            )
          : rustStatic.createRustTerminalOutputLifeCycle(
              createNativeOutput('runMany', p),
              'runMany'
            ),
      };
    case 'summary':
      return {
        lc: js
          ? new summary.SummaryTerminalOutputLifeCycle(p.tasks)
          : rustStatic.createRustTerminalOutputLifeCycle(
              createNativeOutput('summary', p),
              'summary'
            ),
      };
    case 'invoke':
      return {
        lc: js
          ? new invoke.InvokeRunnerTerminalOutputLifeCycle(p.tasks)
          : rustStatic.createRustTerminalOutputLifeCycle(
              createNativeOutput('invokeRunner', p),
              'invokeRunner'
            ),
      };
    case 'dynOne':
    case 'dynMany': {
      const settings =
        kind === 'dynOne'
          ? {
              initiatingProject: p.initiatingProject,
              tasks: p.tasks,
              args: p.args,
              overrides: p.overrides,
            }
          : {
              projectNames: p.projectNames,
              tasks: p.tasks,
              args: p.args,
              overrides: p.overrides,
            };
      const { lifeCycle } = js
        ? await (
            (kind === 'dynOne'
              ? dynOne.createRunOneDynamicOutputRenderer
              : dynMany.createRunManyDynamicOutputRenderer) as Function
          )(settings)
        : await rustDynamic.createRustDynamicOutputRenderer(
            createNativeOutput('dynamic', settings)
          );
      return { lc: lifeCycle };
    }
    case 'tui': {
      const { lifeCycle, printSummary } = js
        ? (tui.getTuiTerminalSummaryLifeCycle as Function)({
            ...p,
            resolveRenderIsDonePromise: () => {},
          })
        : rustTui.getRustTuiTerminalSummaryLifeCycle({
            ...p,
            native: createNativeOutput('tui', p),
            resolveRenderIsDonePromise: () => {},
          });
      return { lc: lifeCycle, printSummary };
    }
  }
}

function scenarios(): Record<string, Scenario> {
  const STOPPED = 9;
  const SKIPPED = 2;
  const graph = (ts: Task[], deps: Record<string, string[]> = {}) => ({
    tasks: Object.fromEntries(ts.map((t) => [t.id, t])),
    dependencies: Object.fromEntries(
      ts.map((t) => [t.id, (deps[t.id] ?? []).map((id) => ({ id }))])
    ),
    continuousDependencies: Object.fromEntries(ts.map((t) => [t.id, []])),
  });
  const ran = (lc: any, t: Task, status: string, out?: string) => {
    lc.printTaskTerminalOutput(t, status, out);
    lc.endTasks([res(t, status, out)]);
  };
  const S: Record<string, Scenario> = {};

  S.static_many_fail = async ({ make }) => {
    const [a, b, c, d] = ['a:t', 'b:t', 'c:t', 'd:t'].map((id) => task(id));
    const { lc } = await make('staticMany', {
      projectNames: ['a', 'b', 'c', 'd'],
      tasks: [a, b, c, d],
      args: { targets: ['t'] },
      overrides: { foo: 'bar', nxReleaseVersionData: { x: 1 } },
    });
    await lc.startCommand();
    ran(lc, a, 'success', 'hello\n');
    ran(lc, d, 'local-cache', 'cached');
    ran(lc, b, 'failure', 'boom');
    await lc.endCommand();
  };
  S.static_many_verbose_ok = async ({ make }) => {
    const a = task('a:t');
    const b = task('b:t', { continuous: true });
    const c = task('c:t');
    const { lc } = await make('staticMany', {
      projectNames: ['a', 'b', 'c'],
      tasks: [a, b, c],
      args: { targets: ['t'], verbose: true },
      overrides: {},
    });
    await lc.startCommand();
    ran(lc, a, 'success', 'x\n');
    ran(lc, c, 'remote-cache', 'y');
    await lc.endCommand();
  };
  S.static_many_stopped = async ({ make }) => {
    const a = task('a:t');
    const b = task('b:t');
    const { lc } = await make('staticMany', {
      projectNames: ['a', 'b'],
      tasks: [a, b],
      args: { targets: ['t'] },
      overrides: {},
    });
    await lc.startCommand();
    ran(lc, a, 'success', 'x\n');
    ran(lc, b, 'stopped', 'partial');
    await lc.endCommand();
  };
  S.static_many_none = async ({ make }) => {
    const { lc } = await make('staticMany', {
      projectNames: [],
      tasks: [],
      args: { targets: ['t'] },
      overrides: {},
    });
    await lc.startCommand();
    await lc.endCommand();
  };
  for (const app of ['app', '@s:app']) {
    S[`static_one_ok_${app}`] = async ({ make }) => {
      const lib = task('lib:build');
      const main = task(`${app}:build`, { unparsed: ['--prod'] });
      const { lc } = await make('staticOne', {
        initiatingProject: app,
        projectNames: [app],
        tasks: [lib, main],
        args: { targets: ['build'] },
      });
      await lc.startCommand();
      ran(lc, lib, 'success', 'lib out\n');
      ran(lc, main, 'success', 'app out\n');
      await lc.endCommand();
    };
  }
  S.static_one_fail = async ({ make }) => {
    const lib = task('lib:build');
    const x = task('x:build');
    const app = task('app:build');
    const { lc } = await make('staticOne', {
      initiatingProject: 'app',
      projectNames: ['app'],
      tasks: [lib, x, app],
      args: { targets: ['build'] },
    });
    await lc.startCommand();
    ran(lc, lib, 'failure', 'oops\n');
    ran(lc, x, 'stopped', 'partial');
    await lc.endCommand();
  };
  S.static_one_single = async ({ make }) => {
    const app = task('app:build');
    const { lc } = await make('staticOne', {
      initiatingProject: 'app',
      projectNames: ['app'],
      tasks: [app],
      args: { targets: ['build'] },
    });
    await lc.startCommand();
    ran(lc, app, 'local-cache-kept-existing', 'kept');
    await lc.endCommand();
  };
  S.summary_mix = async ({ make }) => {
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((p) =>
      task(`${p}:t`, { hash: `h${p}` })
    );
    const e = task('e:t', { continuous: true });
    const f = task('f:t');
    const { lc } = await make('summary', { tasks: [a, b, c, d, e, f] });
    await lc.startCommand();
    ran(lc, a, 'failure', 'out');
    ran(lc, b, 'failure', '');
    ran(lc, c, 'stopped', 'x');
    ran(lc, d, 'local-cache', 'y');
    lc.setCloudLink('View logs:', 'https://cloud.example/runs/1');
    lc.batchOutputAvailable('batch-1', '/tmp/b1.log');
    await lc.endCommand();
  };
  S.summary_ok = async ({ make }) => {
    const a = task('a:t', { hash: 'ha' });
    const { lc } = await make('summary', { tasks: [a] });
    await lc.startCommand();
    ran(lc, a, 'success', 'ok');
    await lc.endCommand();
  };
  S.invoke = async ({ make }) => {
    const a = task('a:t', { unparsed: ['--x=1'] });
    const b = task('b:t');
    // As the programmatic API runs it: nothing starts or ends it
    const { lc } = await make('invoke', { tasks: [a, b] });
    ran(lc, a, 'local-cache', 'cached\n');
    ran(lc, b, 'success', 'ok');
  };

  const tuiOne =
    (body: (lc: any, lib: Task, app: Task) => void): Scenario =>
    async ({ make }) => {
      const lib = task('lib:build');
      const app = task('app:build');
      const { lc, printSummary } = await make('tui', {
        projectNames: ['app'],
        tasks: [lib, app],
        taskGraph: graph([lib, app], { 'app:build': ['lib:build'] }),
        args: { targets: ['build'] },
        overrides: { foo: 'bar' },
        initiatingProject: 'app',
        initiatingTasks: [app],
      });
      body(lc, lib, app);
      printSummary!();
    };
  S.tui_one_ok = tuiOne((lc, lib, app) => {
    lc.startTasks([lib]);
    lc.appendTaskOutput(lib.id, 'l1\n');
    ran(lc, lib, 'success', 'l1\n');
    lc.startTasks([app]);
    lc.appendTaskOutput(app.id, 'a1');
    ran(lc, app, 'local-cache', 'cached a\n');
    lc.endCommand();
  });
  S.tui_one_fail = tuiOne((lc, lib, app) => {
    lc.startTasks([lib]);
    lc.appendTaskOutput(lib.id, 'boom\n');
    ran(lc, lib, 'failure', 'boom\n');
    lc.setTaskStatus(app.id, SKIPPED);
    lc.batchOutputAvailable('batch-1', '/tmp/b1.log');
    lc.endCommand();
  });
  S.tui_one_cancel = tuiOne((lc, lib, app) => {
    lc.startTasks([lib]);
    ran(lc, lib, 'success', 'l\n');
    lc.startTasks([app]);
    lc.appendTaskOutput(app.id, 'serving');
  });
  S.tui_many_fail = async ({ make }) => {
    const fails = [1, 2, 3, 4, 5, 6].map((i) => task(`f${i}:t`));
    const [ok, st, sk, ip, ns] = ['ok', 'st', 'sk', 'ip', 'ns'].map((p) =>
      task(`${p}:t`)
    );
    const all = [...fails, ok, st, sk, ip, ns];
    const { lc, printSummary } = await make('tui', {
      projectNames: all.map((t) => t.target.project),
      tasks: all,
      taskGraph: graph(all),
      args: { targets: ['t'] },
      overrides: { foo: 'bar' },
      initiatingProject: null,
      initiatingTasks: all,
    });
    lc.startTasks([ok, ...fails.slice(0, 3)]);
    ran(lc, ok, 'remote-cache', 'cached ok\n');
    for (const f of fails.slice(0, 3)) {
      lc.appendTaskOutput(f.id, `${f.id} failed\n`);
      ran(lc, f, 'failure', `${f.id} failed\n`);
    }
    lc.startTasks([...fails.slice(3), st, ip]);
    for (const f of fails.slice(3)) ran(lc, f, 'failure', `${f.id} failed`);
    lc.appendTaskOutput(st.id, 'stopping');
    lc.setTaskStatus(st.id, STOPPED);
    lc.endTasks([res(st, 'stopped', undefined)]);
    lc.setTaskStatus(sk.id, SKIPPED);
    lc.appendTaskOutput(ip.id, 'still going');
    lc.batchOutputAvailable('batch-1', '/tmp/b1.log');
    printSummary!();
  };
  S.tui_many_ok = async ({ make }) => {
    const a = task('a:t');
    const b = task('b:t');
    const { lc, printSummary } = await make('tui', {
      projectNames: ['a', 'b'],
      tasks: [a, b],
      taskGraph: graph([a, b]),
      args: { targets: ['t'] },
      overrides: { foo: 'bar' },
      initiatingProject: null,
      initiatingTasks: [a, b],
    });
    lc.startTasks([a, b]);
    ran(lc, a, 'local-cache-kept-existing', 'k');
    ran(lc, b, 'success', 'b');
    lc.endCommand();
    printSummary!();
  };
  S.tui_zero = async ({ make }) => {
    const { lc, printSummary } = await make('tui', {
      projectNames: [],
      tasks: [],
      taskGraph: graph([]),
      args: { targets: ['t'] },
      overrides: {},
      initiatingProject: null,
      initiatingTasks: [],
    });
    lc.endCommand();
    printSummary!();
  };

  const dynMany =
    (
      verbose: boolean,
      body: (h: Parameters<Scenario>[0], lc: any, ...ts: Task[]) => unknown
    ): Scenario =>
    async (h) => {
      const ts = ['a:t', 'b:t', 'c:t', 'd:t'].map((id) => task(id));
      const { lc } = await h.make('dynMany', {
        projectNames: ['a', 'b', 'c', 'd'],
        tasks: ts,
        args: { targets: ['t'], parallel: 3 },
        overrides: verbose ? { verbose: true } : { foo: 'bar' },
      });
      await body(h, lc, ...ts);
    };
  S.dyn_many = dynMany(false, async ({ tick }, lc, a, b, c) => {
    await lc.startCommand();
    lc.startTasks([a, b]);
    tick();
    ran(lc, a, 'success', 'a out\n');
    tick();
    lc.startTasks([c]);
    ran(lc, c, 'failure', '  c failed\n\n\n\n');
    tick();
    ran(lc, b, 'local-cache', 'b');
    await lc.endCommand();
  });
  S.dyn_many_verbose_ok = dynMany(true, async ({ tick }, lc, a, b, c, d) => {
    await lc.startCommand();
    lc.startTasks([a, b, c, d]);
    tick();
    for (const [t, s] of [
      [a, 'success'],
      [b, 'remote-cache'],
      [c, 'local-cache-kept-existing'],
      [d, 'success'],
    ] as const) {
      ran(lc, t, s, `${t.id} line1\r\nline2\n`);
      tick();
    }
    await lc.endCommand();
  });
  S.dyn_many_signal = dynMany(false, async ({ tick, signal }, lc, a, b) => {
    await lc.startCommand();
    lc.startTasks([a, b]);
    tick();
    ran(lc, a, 'failure', 'boom');
    signal();
    tick();
    ran(lc, b, 'stopped', '');
    await lc.endCommand();
  });
  S.dyn_many_none = async ({ make }) => {
    const { lc } = await make('dynMany', {
      projectNames: [],
      tasks: [],
      args: { targets: ['t'] },
      overrides: {},
    });
    await lc.startCommand();
    await lc.endCommand();
  };

  const dynOne =
    (
      body: (
        h: Parameters<Scenario>[0],
        lc: any,
        l1: Task,
        l2: Task,
        app: Task
      ) => unknown
    ): Scenario =>
    async (h) => {
      const l1 = task('lib1:build');
      const l2 = task('lib2:build');
      const app = task('app:build');
      const { lc } = await h.make('dynOne', {
        initiatingProject: 'app',
        tasks: [app, l1, l2],
        args: { targets: ['build'] },
        overrides: {},
      });
      await body(h, lc, l1, l2, app);
    };
  S.dyn_one_ok = dynOne(async ({ tick }, lc, l1, l2, app) => {
    await lc.startCommand();
    lc.startTasks([l1, l2]);
    tick();
    tick();
    ran(lc, l1, 'success', 'l1');
    tick();
    ran(lc, l2, 'remote-cache', 'l2');
    lc.startTasks([app]);
    tick();
    ran(lc, app, 'success', 'app out\n');
    await lc.endCommand();
  });
  S.dyn_one_depfail = dynOne(async ({ tick }, lc, l1, l2) => {
    await lc.startCommand();
    lc.startTasks([l1, l2]);
    tick();
    ran(lc, l1, 'failure', 'boom\n');
    tick();
    ran(lc, l2, 'stopped', '');
    await lc.endCommand();
  });
  S.dyn_one_alone = async ({ make, tick }) => {
    const app = task('app:build');
    const { lc } = await make('dynOne', {
      initiatingProject: 'app',
      tasks: [app],
      args: { targets: ['build'] },
      overrides: { foo: 'bar' },
    });
    await lc.startCommand();
    lc.startTasks([app]);
    tick();
    ran(lc, app, 'failure', 'app broke\n');
    await lc.endCommand();
  };
  return S;
}
