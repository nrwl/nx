import { setImmediate as nextTurn } from 'node:timers/promises';
import { RustTerminalOutputLifeCycle } from './rust-terminal-output-life-cycle';

const native = { startCommand() {}, endCommand() {} } as never;

describe('RustTerminalOutputLifeCycle', () => {
  it('routes JS writes from its creation, as a runner with no start may need, to its end', async () => {
    const stdout = process.stdout.write;
    const lifeCycle = new RustTerminalOutputLifeCycle(native, 'runMany', []);
    await vi.waitFor(() => expect(process.stdout.write).not.toBe(stdout));
    await lifeCycle.endCommand();
    expect(process.stdout.write).toBe(stdout);
  });

  it("leaves the programmatic runner's writes to the orchestrator", async () => {
    const stdout = process.stdout.write;
    new RustTerminalOutputLifeCycle(native, 'invokeRunner', []);
    await nextTurn();
    expect(process.stdout.write).toBe(stdout);
  });
});
