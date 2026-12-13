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

  it('routes nothing for an owner that lets go before the share is ready', async () => {
    const stdout = process.stdout.write;
    const ready = shareTerminal();
    unshareTerminal();
    await ready;
    expect(process.stdout.write).toBe(stdout);
    expect(output.lineStartDelegate).toBeUndefined();
  });

  it("hands output's cursor to Rust's queue and back", async () => {
    output.atLineStart = false;
    await shareTerminal();
    unshareTerminal();
    expect(output.atLineStart).toBe(false);
    await shareTerminal();
    process.stdout.write('\n');
    unshareTerminal();
    expect(output.atLineStart).toBe(true);
  });
});
