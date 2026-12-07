import { output } from '../utils/output';
import { shareTerminal, unshareTerminal } from './native-terminal';

describe('shareTerminal', () => {
  it('routes writes from the first owner to the last, however they overlap', async () => {
    const stdout = process.stdout.write;
    const exitListeners = process.listenerCount('exit');
    await shareTerminal();
    const routed = process.stdout.write;
    await shareTerminal();
    unshareTerminal();
    expect(process.stdout.write).toBe(routed);
    expect(output.lineStartDelegate).toBeDefined();
    expect(process.listenerCount('exit')).toBe(exitListeners + 1);
    unshareTerminal();
    expect(process.stdout.write).toBe(stdout);
    expect(output.lineStartDelegate).toBeUndefined();
    expect(process.listenerCount('exit')).toBe(exitListeners);
  });
});
