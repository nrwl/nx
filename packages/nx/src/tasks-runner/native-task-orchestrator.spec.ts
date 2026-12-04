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

  it('should treat keys named like Object.prototype members as plain keys', () => {
    const env = JSON.parse('{"__proto__": "p", "constructor": "c"}');
    const overlay = envOverlay({ toString: 'base' }, env);
    expect(Object.keys(overlay.set).sort()).toEqual([
      '__proto__',
      'constructor',
    ]);
    expect(overlay.set['constructor']).toBe('c');
    expect(overlay.unset).toEqual(['toString']);
  });

  it('should be empty for the base itself', () => {
    const base = { A: '1' };
    expect(envOverlay(base, base)).toEqual({ set: {}, unset: [] });
  });
});
