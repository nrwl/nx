import { syncBuiltinESMExports } from 'node:module';
import nodeWasi = require('node:wasi');
import { WASI } from './wasi';

// The generated worker imports `WASI` from `node:wasi` itself.
Object.assign(nodeWasi, { WASI });
syncBuiltinESMExports();
// The cast stops TypeScript resolving a file that only a WASM build creates.
import('../wasi-worker.mjs' as string);
