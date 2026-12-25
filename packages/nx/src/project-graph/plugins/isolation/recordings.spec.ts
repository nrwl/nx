const native = vi.hoisted(() => ({
  finishRecordings: vi.fn(),
  hurryRecordings: vi.fn(),
}));
vi.mock('../../../native', () => native);

import { handOver, recordingsHandedOver, trackRecording } from './recordings';

describe('recordingsHandedOver', () => {
  const settled = async (promise: Promise<unknown>) => {
    let done = false;
    promise.then(() => (done = true));
    await new Promise((resolve) => setImmediate(resolve));
    return done;
  };

  beforeEach(() => vi.clearAllMocks());

  it('should wait until native code has every result, not until it stored them', async () => {
    const [one, two] = [1, 2].map(() => {
      const trace = Promise.withResolvers<void>();
      const stored = Promise.withResolvers<void>();
      const done = trackRecording(
        trace.promise.then(() => handOver(stored.promise))
      );
      return { trace, stored, done };
    });
    const handedOver = recordingsHandedOver();
    one.trace.resolve();
    expect(await settled(handedOver)).toBe(false);

    two.trace.resolve();
    expect(await settled(handedOver)).toBe(true);
    expect(native.hurryRecordings.mock.calls).toEqual([[true]]);

    one.stored.resolve();
    two.stored.resolve();
    await Promise.all([one.done, two.done]);
    await vi.waitFor(() =>
      expect(native.hurryRecordings.mock.lastCall).toEqual([false])
    );
  });

  it('should not wait for a recording that ends without a result to store', async () => {
    const trace = Promise.withResolvers<void>();
    trackRecording(trace.promise);
    const handedOver = recordingsHandedOver();
    expect(await settled(handedOver)).toBe(false);

    trace.resolve();
    expect(await settled(handedOver)).toBe(true);
  });

  it('should finish what was handed over before the listener that closes the database', async () => {
    vi.resetModules();
    const closeDatabase = () => {};
    process.on('exit', closeDatabase);
    const before = process.rawListeners('exit').length;
    try {
      const { handOver } = await import('./recordings');
      await handOver(Promise.resolve());
      await handOver(Promise.resolve());

      const listeners = process.rawListeners('exit');
      expect(listeners).toHaveLength(before + 1);
      const [first] = listeners as Array<() => void>;
      first();
      expect(native.finishRecordings).toHaveBeenCalledTimes(1);
    } finally {
      process.off('exit', closeDatabase);
    }
  });
});
