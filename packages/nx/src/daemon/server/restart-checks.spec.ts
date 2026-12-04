import type { ChangeBatch } from '../../native';

// Stub the shutdown path so a restart decision can be observed without taking
// it. vi.hoisted runs before the hoisted vi.mock factories, which is the only
// way the spy can be shared with them.
const { terminate } = vi.hoisted(() => ({ terminate: vi.fn() }));
vi.mock('./shutdown-utils', () => ({
  handleServerProcessTermination: terminate,
}));

import {
  registerDaemonForRestartChecks,
  restartDaemonIfIgnoreRulesChanged,
} from './restart-checks';

function batch(ignoreRulesChanged: boolean): ChangeBatch {
  return {
    seq: 1,
    createdFiles: [],
    updatedFiles: [{ file: 'pkg/.gitignore', hash: 'h' }],
    deletedFiles: [],
    ignoreRulesChanged,
  };
}

describe('restartDaemonIfIgnoreRulesChanged', () => {
  beforeEach(() => {
    terminate.mockClear();
    registerDaemonForRestartChecks({} as import('net').Server, []);
  });

  it('restarts the daemon when the batch says the ignore rules changed', () => {
    expect(restartDaemonIfIgnoreRulesChanged(batch(true))).toBe(true);
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  // The workspace context decides what counts as an ignore file; the daemon
  // does not re-derive it from the paths.
  it('leaves the daemon running when the batch does not say so', () => {
    expect(restartDaemonIfIgnoreRulesChanged(batch(false))).toBe(false);
    expect(terminate).not.toHaveBeenCalled();
  });
});
