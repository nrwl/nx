import { envOverlay } from './native-task-orchestrator';

describe('envOverlay', () => {
  it('should hold only what differs from the base', () => {
    expect(
      envOverlay(
        { SHARED: '1', CHANGED: 'base', BASE_ONLY: 'x' },
        { SHARED: '1', CHANGED: 'task', TASK_ONLY: 'y' }
      )
    ).toEqual({
      set: { CHANGED: 'task', TASK_ONLY: 'y' },
      unset: ['BASE_ONLY'],
    });
  });

  it('should be empty for the base itself', () => {
    const base = { A: '1' };
    expect(envOverlay(base, base)).toEqual({ set: {}, unset: [] });
  });
});
