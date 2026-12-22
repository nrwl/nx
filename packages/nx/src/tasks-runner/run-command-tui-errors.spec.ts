import type { Task, TaskGraph } from '../config/task-graph';
import { output } from '../utils/output';
import { getTerminalOutputLifeCycle } from './run-command';

const native = vi.hoisted(() => ({
  restoreTerminal: vi.fn(),
  appendTaskOutput: vi.fn(),
  endTasks: vi.fn(),
  endCommand: vi.fn(),
}));

vi.mock('../utils/handle-import', () => ({
  handleImport: async () => ({
    restoreTerminal: native.restoreTerminal,
    AppLifeCycle: class {
      __init() {}
      appendTaskOutput(...args: unknown[]) {
        native.appendTaskOutput(...args);
      }
      endTasks(...args: unknown[]) {
        native.endTasks(...args);
      }
      endCommand() {
        native.endCommand();
      }
    },
  }),
}));

vi.mock('./is-tui-enabled', async (importActual) => ({
  ...(await importActual<typeof import('./is-tui-enabled')>()),
  isTuiEnabled: () => true,
}));

const task: Task = {
  id: 'app:build',
  target: { project: 'app', target: 'build' },
  overrides: {},
  outputs: [],
  parallelism: true,
};
const taskGraph: TaskGraph = {
  roots: [task.id],
  tasks: { [task.id]: task },
  dependencies: { [task.id]: [] },
  continuousDependencies: { [task.id]: [] },
};

describe('errors while the TUI owns the terminal', () => {
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  const { log, error } = console;
  let printed: string;
  let restore: () => void;

  async function startTui(initiatingProject: string | null = null) {
    const tui = await getTerminalOutputLifeCycle(
      initiatingProject,
      [task],
      ['app'],
      [task],
      taskGraph,
      { nodes: {}, dependencies: {} },
      { targets: ['build'] },
      { neverConnectToCloud: true },
      {}
    );
    restore = () => {
      tui.restoreTerminal!();
    };
    return tui;
  }

  beforeEach(() => {
    vi.resetAllMocks();
    printed = '';
    const record = (...args: unknown[]) => {
      printed += args.join(' ') + '\n';
    };
    // The real streams are captured when run-command loads, so observe what
    // `output` prints rather than the streams themselves.
    vi.spyOn(output, 'error').mockImplementation(({ title, bodyLines }) =>
      record(title, ...(bodyLines ?? []))
    );
  });

  afterEach(() => {
    restore?.();
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
    console.log = log;
    console.error = error;
    globalThis.tuiOnProcessExit = undefined;
    vi.restoreAllMocks();
  });

  it('should keep the run going and still feed the summary when a TUI callback throws', async () => {
    native.appendTaskOutput.mockImplementation(() => {
      throw new Error('tui broke');
    });
    const logCommandOutput = vi
      .spyOn(output, 'logCommandOutput')
      .mockImplementation(() => {});
    const { lifeCycle, printSummary } = await startTui('app');
    await lifeCycle.startTasks!([task], { groupId: 0 });

    expect(() => {
      lifeCycle.appendTaskOutput!(task.id, 'one', true);
      lifeCycle.appendTaskOutput!(task.id, 'two', true);
    }).not.toThrow();
    expect(printed).toBe('');

    restore();

    expect(printed).toContain('tui broke');
    expect(printed).toContain('Later terminal UI errors: 1');
    expect(native.restoreTerminal).toHaveBeenCalledBefore(
      vi.mocked(output.error)
    );

    printSummary!();
    expect(logCommandOutput).toHaveBeenCalledWith(task.id, undefined, 'onetwo');
  });

  it('should report a swallowed error only once', async () => {
    native.endTasks.mockImplementation(() => {
      throw new Error('tui broke');
    });
    const { lifeCycle } = await startTui();
    await lifeCycle.endTasks!([], { groupId: 0 });

    restore();
    restore();

    expect(output.error).toHaveBeenCalledTimes(1);
  });

  it('should not swallow a failed endCommand, which would leave the run waiting on the TUI', async () => {
    native.endCommand.mockImplementation(() => {
      throw new Error('tui broke');
    });
    const { lifeCycle } = await startTui();

    await expect(lifeCycle.endCommand!()).rejects.toThrow('tui broke');
  });

  it('should report a swallowed error when the process exits mid-run', async () => {
    native.appendTaskOutput.mockImplementation(() => {
      throw new Error('tui broke');
    });
    const { lifeCycle } = await startTui();
    lifeCycle.appendTaskOutput!(task.id, 'one', true);

    globalThis.tuiOnProcessExit!(1);

    expect(printed).toContain('tui broke');
    expect(native.restoreTerminal).toHaveBeenCalledBefore(
      vi.mocked(output.error)
    );
  });
});
