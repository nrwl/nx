import { runCommand } from '@nx/e2e-utils';

// TEMP: fails on purpose to check that a failed task's recording reaches its Nx Cloud artifact. Remove before merging.
describe('e2e recording artifact check', () => {
  it('fails after running one command', () => {
    runCommand('echo "this command is recorded"', { cwd: process.cwd() });
    expect('TEMP: forced failure to check the recording artifact').toBe('');
  });
});
