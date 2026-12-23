import type { Task } from '../config/task-graph';
import type { TaskPidUpdate } from '../native-bindings';
import { getTaskIOService } from './task-io-service';
import {
  hasTaskInputSubscribers,
  notifyTaskInputs,
  notifyTaskOutputs,
  registerTaskProcessStart,
} from '../native-bindings';

describe('registerTaskProcessStart', () => {
  // Subscribers have no unsubscribe, so one subscription for the file
  const updates: TaskPidUpdate[] = [];

  beforeAll(() =>
    getTaskIOService().subscribeToTaskPids((update) => updates.push(update))
  );

  beforeEach(() => {
    updates.length = 0;
  });

  it('notifies PID subscribers unless the task opted out of ultracache', () => {
    registerTaskProcessStart(
      { id: 'proj:disabled', ultracache: { mode: 'off' } },
      200
    );
    registerTaskProcessStart({ id: 'proj:tracked' }, 201);

    expect(updates).toEqual([{ taskId: 'proj:tracked', pid: 201 }]);
  });

  // Every mode but `off` records, so an on-only gate would pass the no-mode
  // case and still suppress `warn` and `error`.
  it.each(['on', 'warn', 'error'] as const)(
    'notifies PID subscribers for mode %s',
    (mode) => {
      registerTaskProcessStart(
        { id: `proj:${mode}`, ultracache: { mode } },
        300
      );

      expect(updates).toEqual([{ taskId: `proj:${mode}`, pid: 300 }]);
    }
  );

  it('notifies PID subscribers for an ultracache configuration with no mode', () => {
    const task: Pick<Task, 'id' | 'ultracache'> = {
      id: 'proj:ignores-only',
      ultracache: { ignoreReads: ['tmp/**'] },
    };
    registerTaskProcessStart(task, 300);

    expect(updates).toEqual([{ taskId: 'proj:ignores-only', pid: 300 }]);
  });

  it('notifies PID subscribers for a mode it does not know', () => {
    registerTaskProcessStart(
      { id: 'proj:unknown', ultracache: { mode: 'later' as never } },
      300
    );

    expect(updates).toEqual([{ taskId: 'proj:unknown', pid: 300 }]);
  });

  // The decision travels with the call, so one run's opt-out cannot leak into
  // another task that reuses the id.
  it('decides per call rather than remembering a task id', () => {
    registerTaskProcessStart(
      { id: 'proj:same', ultracache: { mode: 'off' } },
      400
    );
    registerTaskProcessStart({ id: 'proj:same' }, 401);

    expect(updates).toEqual([{ taskId: 'proj:same', pid: 401 }]);
  });
});

describe('task IO subscribers', () => {
  const inputs = {
    files: ['a.ts'],
    runtime: [],
    environment: ['A'],
    depOutputs: [],
    external: [],
  };

  it('hear inputs and outputs before the notify returns, past one that throws', () => {
    const io = getTaskIOService();
    expect(hasTaskInputSubscribers()).toBe(false);
    const heard: unknown[] = [];
    io.subscribeToTaskInputs(() => {
      throw new Error('a subscriber failed');
    });
    // `push` returns a value, which Rust ignores too
    io.subscribeToTaskInputs((info) => heard.push(info));
    io.subscribeToTaskOutputs((update) => heard.push(update));

    notifyTaskInputs('proj:build', inputs);
    notifyTaskOutputs('proj:build', ['dist/proj']);

    expect(hasTaskInputSubscribers()).toBe(true);
    expect(heard).toEqual([
      { taskId: 'proj:build', inputs },
      { taskId: 'proj:build', outputs: ['dist/proj'] },
    ]);
    // Not copied through Rust: the file lists can be long
    expect((heard[0] as { inputs: unknown }).inputs).toBe(inputs);
  });
});
