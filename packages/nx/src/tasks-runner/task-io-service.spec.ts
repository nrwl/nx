import { getTaskIOService, TaskPidUpdate } from './task-io-service';
import {
  hasTaskInputSubscribers,
  notifyTaskInputs,
  notifyTaskOutputs,
  registerTaskProcessStart,
} from '../native';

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
    registerTaskProcessStart('proj:disabled', 200, true);
    registerTaskProcessStart('proj:tracked', 201, false);

    expect(updates).toEqual([{ taskId: 'proj:tracked', pid: 201 }]);
  });

  // The decision travels with the call, so one run's opt-out cannot leak into
  // another task that reuses the id.
  it('decides per call rather than remembering a task id', () => {
    registerTaskProcessStart('proj:same', 400, true);
    registerTaskProcessStart('proj:same', 401, false);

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
  });
});
