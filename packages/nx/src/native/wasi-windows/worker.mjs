import { createRequire, syncBuiltinESMExports } from 'node:module';

const require = createRequire(import.meta.url);

// The generated worker imports `WASI` from `node:wasi` itself.
require('node:wasi').WASI = require('./wasi.js').WASI;
syncBuiltinESMExports();
await import('../wasi-worker.mjs');
