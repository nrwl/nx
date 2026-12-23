import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

/**
 * Logs which programs on this agent use the disk and wait on it. Samples in a
 * worker because tests block the main thread with `execSync`.
 */
export function startDiskUsageReport(): () => Promise<void> {
  if (process.platform !== 'linux') {
    return async () => {};
  }
  let failure: Error | undefined;
  const worker = new Worker(join(__dirname, 'disk-usage-worker.cjs'));
  worker.on('error', (err) => (failure = err));
  worker.unref();

  return () =>
    new Promise<void>((resolve) => {
      const finish = (lines: string[]) => {
        clearTimeout(timeout);
        console.log(lines.join('\n'));
        worker.terminate().then(() => resolve());
      };
      const timeout = setTimeout(
        () => finish(['[disk] unavailable: no report within 10s']),
        10_000
      );
      if (failure) {
        return finish([`[disk] unavailable: ${failure.message}`]);
      }
      worker.once('error', (err) =>
        finish([`[disk] unavailable: ${err.message}`])
      );
      worker.once('message', finish);
      worker.postMessage('report');
    });
}
