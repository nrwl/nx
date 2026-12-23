import { join } from 'node:path';
import { Worker as NodeWorker, type WorkerOptions } from 'node:worker_threads';

export * from 'node:worker_threads';

export class Worker extends NodeWorker {
  constructor(_wasiWorker: string | URL, options?: WorkerOptions) {
    super(join(__dirname, 'worker.js'), options);
  }
}
