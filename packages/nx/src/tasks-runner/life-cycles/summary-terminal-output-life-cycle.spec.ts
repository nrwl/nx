import { stripVTControlCharacters } from 'util';
import { Task } from '../../config/task-graph';
import type { TaskResult } from '../life-cycle';
import { TaskStatus } from '../tasks-runner';
import { output } from '../../utils/output';
import { SummaryTerminalOutputLifeCycle } from './summary-terminal-output-life-cycle';

vi.mock('../terminal-output-path', async () => ({
  terminalOutputPathForHash: (hash: string) => `/cache/terminalOutputs/${hash}`,
}));

function makeTask(project: string, target = 'test'): Task {
  return {
    id: `${project}:${target}`,
    target: { project, target },
    overrides: { __overrides_unparsed__: [] },
    outputs: [],
    parallelism: true,
    hash: `hash-${project}`,
  } as Partial<Task> as Task;
}

function result(
  task: Task,
  status: TaskStatus,
  terminalOutput = ''
): TaskResult {
  return {
    task,
    status,
    code: status === 'failure' ? 1 : 0,
    terminalOutput,
  } as TaskResult;
}

function captureOutput(cb: () => void): string {
  const originalStdout = process.stdout.write;
  const originalStderr = process.stderr.write;
  let captured = '';
  const write = (chunk: any, ...rest: any[]) => {
    captured += chunk;
    rest.find((a) => typeof a === 'function')?.();
    return true;
  };
  process.stdout.write = write as any;
  process.stderr.write = write as any;
  try {
    cb();
  } finally {
    process.stdout.write = originalStdout;
    process.stderr.write = originalStderr;
  }
  return stripVTControlCharacters(captured);
}

describe('SummaryTerminalOutputLifeCycle', () => {
  it('prints nothing for a task as it completes', () => {
    const lifeCycle = new SummaryTerminalOutputLifeCycle([makeTask('a')]);

    const out = captureOutput(() => lifeCycle.printTaskTerminalOutput());

    expect(out).toEqual('');
  });

  it('reports counts and no task output when everything passes', () => {
    const a = makeTask('a');
    const b = makeTask('b');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([a, b]);

    const out = captureOutput(() => {
      lifeCycle.endTasks([
        result(a, 'success', 'a body'),
        result(b, 'local-cache', 'b body'),
      ]);
      lifeCycle.endCommand();
    });

    expect(out).toContain('2 tasks: 2 succeeded, 1 cached');
    // A passing run is the case that has to stay small.
    expect(out).not.toContain('a body');
    expect(out).not.toContain('b body');
    expect(out).not.toContain('full output available in');
    expect(out.split('\n').filter((l) => l.trim()).length).toBeLessThan(6);
  });

  it('prints the failure, the end of its output and the path to all of it', () => {
    const a = makeTask('a');
    const b = makeTask('b');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([a, b]);

    const out = captureOutput(() => {
      lifeCycle.endTasks([
        result(a, 'success', 'a body'),
        result(b, 'failure', 'boom line 1\nboom line 2'),
      ]);
      lifeCycle.endCommand();
    });

    expect(out).toContain('1 succeeded');
    expect(out).toContain('1 failed');
    expect(out).toContain('nx run b:test');
    // No exit code: `TaskResult.code` is rebuilt from the status, so it is
    // always 0 or 1 and would misreport a 137 or a 127 as 1.
    expect(out).not.toContain('(exit');
    expect(out).toContain(
      '  boom line 1\n  boom line 2\n  full output available in /cache/terminalOutputs/hash-b'
    );
    // Still nothing about the task that passed.
    expect(out).not.toContain('a body');
  });

  it('stays a fixed size however loud the failure was', () => {
    const a = makeTask('a');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([a]);
    const body = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join(
      '\n'
    );

    const out = captureOutput(() => {
      lifeCycle.endTasks([result(a, 'failure', body)]);
      lifeCycle.endCommand();
    });

    expect(out).not.toContain('line 4990\n');
    expect(out).toContain('line 4991\n');
    expect(out).toContain('line 5000\n');
    expect(out).toContain(
      'full output available in /cache/terminalOutputs/hash-a'
    );
    expect(out.split('\n').filter((l) => l.trim()).length).toBeLessThan(18);
  });

  it('drops trailing blank lines before taking the tail', () => {
    const a = makeTask('a');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([a]);

    const out = captureOutput(() => {
      lifeCycle.endTasks([result(a, 'failure', 'real error\r\n\n\n  \n')]);
      lifeCycle.endCommand();
    });

    expect(out).toContain(
      '  real error\n  full output available in /cache/terminalOutputs/hash-a'
    );
  });

  it('counts tasks that never reported as skipped', () => {
    const a = makeTask('a');
    const b = makeTask('b');
    const c = makeTask('c');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([a, b, c]);

    const out = captureOutput(() => {
      lifeCycle.endTasks([result(a, 'failure', 'boom')]);
      lifeCycle.endCommand();
    });

    // b and c never reached endTasks because a failed first.
    expect(out).toContain('2 skipped');
  });

  // A batch worker that stops before reaching a task reports it skipped, which
  // fails the run. A continuous task nothing needed is never started at all.
  it.each([
    ['discrete', 'error', false],
    ['continuous', 'success', true],
  ] as const)(
    'headlines a run whose %s task never reported through output.%s',
    (_, method, continuous) => {
      const a = makeTask('a');
      const b = { ...makeTask('b'), continuous };
      const lifeCycle = new SummaryTerminalOutputLifeCycle([a, b]);
      const headline = vi.spyOn(output, method).mockImplementation(() => {});

      try {
        lifeCycle.endTasks([result(a, 'success')]);
        lifeCycle.endCommand();

        expect(headline).toHaveBeenCalledWith(
          expect.objectContaining({ title: '2 tasks: 1 succeeded, 1 skipped' })
        );
      } finally {
        headline.mockRestore();
      }
    }
  );

  it('reports a stopped run as such rather than as a success', () => {
    const a = makeTask('a');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([a]);

    const out = captureOutput(() => {
      lifeCycle.endTasks([result(a, 'stopped', 'partial')]);
      lifeCycle.endCommand();
    });

    expect(out).toContain('1 stopped');
    expect(out).toContain('Stopped before finishing:');
    expect(out).toContain('a:test');
  });

  // A batch stopped by a CI step timeout carries the worker's partial log, the
  // only record of what got through. Listing the task without addressing it
  // leaves that log on disk with nothing pointing at it.
  it('addresses the log of a stopped task that produced output', () => {
    const a = makeTask('a');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([a]);

    const out = captureOutput(() => {
      lifeCycle.endTasks([result(a, 'stopped', 'how far gradle got')]);
      lifeCycle.endCommand();
    });

    expect(out).toContain('Stopped before finishing:');
    expect(out).toContain(
      'full output available in /cache/terminalOutputs/hash-a'
    );
    expect(out).not.toContain('how far gradle got');
  });

  it('does not address a log for a stopped task that produced none', () => {
    const a = makeTask('a');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([a]);

    const out = captureOutput(() => {
      lifeCycle.endTasks([
        { ...result(a, 'stopped'), terminalOutput: undefined } as TaskResult,
      ]);
      lifeCycle.endCommand();
    });

    expect(out).toContain('a:test');
    expect(out).not.toContain('full output available in');
  });

  // The production shape: `runBatch` gives every task of a stopped batch `''`,
  // not `undefined`, and `persistTerminalOutputs` writes that as a 0-byte file.
  // An address is only worth printing when something is behind it.
  it('does not address a log for a stopped task whose output is empty', () => {
    const a = makeTask('a');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([a]);

    const out = captureOutput(() => {
      lifeCycle.endTasks([result(a, 'stopped')]);
      lifeCycle.endCommand();
    });

    expect(out).toContain('a:test');
    expect(out).not.toContain('full output available in');
  });

  it('addresses every batch worker log it was told about', () => {
    const a = makeTask('a');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([a]);

    const out = captureOutput(() => {
      lifeCycle.batchOutputAvailable(
        '@nx/gradle:batch 1',
        '/cache/batchOutputs/g.log'
      );
      // A batch that reports a strict subset of its tasks re-runs the rest
      // under the same id, in a new worker with its own log.
      lifeCycle.batchOutputAvailable(
        '@nx/gradle:batch 1',
        '/cache/batchOutputs/g-2.log'
      );
      lifeCycle.endTasks([result(a, 'stopped')]);
      lifeCycle.endCommand();
    });

    expect(out).toContain('Batch worker logs:');
    expect(out).toContain('@nx/gradle:batch 1: /cache/batchOutputs/g.log');
    expect(out).toContain('@nx/gradle:batch 1: /cache/batchOutputs/g-2.log');
  });

  it('renders the cloud link when one is set', () => {
    const a = makeTask('a');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([a]);

    const out = captureOutput(() => {
      lifeCycle.setCloudLink('View run:', 'https://nx.app/runs/abc');
      lifeCycle.endTasks([result(a, 'success')]);
      lifeCycle.endCommand();
    });

    expect(out).toContain('View run: https://nx.app/runs/abc');
  });

  it('prints no hint when everything passes', () => {
    const a = makeTask('a');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([a]);

    const out = captureOutput(() => {
      lifeCycle.endTasks([result(a, 'success')]);
      lifeCycle.endCommand();
    });

    expect(out).not.toContain('--output-style=static');
  });

  it('adds no hint when every failure has a log', () => {
    const a = makeTask('a');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([a]);

    const out = captureOutput(() => {
      lifeCycle.endTasks([result(a, 'failure', 'boom')]);
      lifeCycle.endCommand();
    });

    expect(out).toContain('full log:');
    expect(out).not.toContain('--output-style=static');
  });

  it('points at the style that inlines logs when a failure has no log', () => {
    const a = makeTask('a');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([a]);

    const out = captureOutput(() => {
      lifeCycle.endTasks([
        { ...result(a, 'failure'), terminalOutput: undefined } as TaskResult,
      ]);
      lifeCycle.endCommand();
    });

    expect(out).toContain('Re-run with --output-style=static to inline logs.');
  });

  it('points at the style that inlines logs when a stopped task has no log', () => {
    const a = makeTask('a');
    const b = makeTask('b');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([a, b]);

    const out = captureOutput(() => {
      lifeCycle.endTasks([result(a, 'failure', 'boom'), result(b, 'stopped')]);
      lifeCycle.endCommand();
    });

    expect(out).toContain('Re-run with --output-style=static to inline logs.');
  });
  it('does not address a log for a failure that produced no output', () => {
    const task = makeTask('a:build');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([task]);

    const result = captureOutput(() => {
      // A batch executor can report a failure without attributing any output to
      // the task. `persistTerminalOutputs` skips those, so no file is written,
      // and the summary must not point at one that does not exist.
      lifeCycle.endTasks([
        { task, status: 'failure', code: 1, terminalOutput: undefined } as any,
      ]);
      lifeCycle.endCommand();
    });

    expect(result).toContain('a:build');
    expect(result).not.toContain('full output available in');
  });

  it('still addresses the log when the failure did produce output', () => {
    const task = makeTask('a:build');
    const lifeCycle = new SummaryTerminalOutputLifeCycle([task]);

    const result = captureOutput(() => {
      lifeCycle.endTasks([
        { task, status: 'failure', code: 1, terminalOutput: 'boom' } as any,
      ]);
      lifeCycle.endCommand();
    });

    expect(result).toContain('full output available in');
  });
});
