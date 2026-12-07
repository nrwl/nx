import { setImmediate as nextTurn } from 'node:timers/promises';
import { RustTerminalOutputLifeCycle } from './rust-terminal-output-life-cycle';

vi.mock('../../native', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  NativeTerminalOutput: class {
    startCommand() {}
    endCommand() {}
  },
}));

describe('RustTerminalOutputLifeCycle', () => {
  it('routes JS writes from its creation, as a runner with no start may need, to its end', async () => {
    const stdout = process.stdout.write;
    const lifeCycle = new RustTerminalOutputLifeCycle('runMany', []);
    await vi.waitFor(() => expect(process.stdout.write).not.toBe(stdout));
    await lifeCycle.endCommand();
    expect(process.stdout.write).toBe(stdout);
  });

  it("leaves the programmatic runner's writes to the orchestrator", async () => {
    const stdout = process.stdout.write;
    new RustTerminalOutputLifeCycle('invokeRunner', []);
    await nextTurn();
    expect(process.stdout.write).toBe(stdout);
  });
});
