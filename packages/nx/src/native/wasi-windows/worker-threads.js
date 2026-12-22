const { join } = require('node:path');
const workerThreads = require('node:worker_threads');

module.exports = {
  ...workerThreads,
  Worker: class extends workerThreads.Worker {
    constructor(_wasiWorker, options) {
      super(join(__dirname, 'worker.mjs'), options);
    }
  },
};
