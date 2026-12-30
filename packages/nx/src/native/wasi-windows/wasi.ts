import type { Dirent } from 'node:fs';
import fs = require('node:fs');
import { join, parse } from 'node:path';
import type { WASI as NodeWasi, WASIOptions } from 'node:wasi';

type SyncFs = Record<string, (...args: any[]) => any>;

// The package ships no types.
const { WASI: RuntimeWasi } = require('@napi-rs/wasm-runtime') as {
  WASI: new (options: WASIOptions & { fs: SyncFs }) => NodeWasi;
};

// libc's realpath returns `/C:\dir`, which the host resolves to `C:\C:\dir`.
const withoutDoubledDrive = (arg: unknown) =>
  typeof arg === 'string' ? arg.replace(/^[a-z]:\\(?=[a-z]:)/i, '') : arg;

const windowsFs: SyncFs = Object.fromEntries(
  Object.entries(fs as unknown as SyncFs)
    .filter(([name]) => name.endsWith('Sync'))
    .map(([name, fn]) => [
      name,
      (...args: unknown[]) => fn(...args.map(withoutDoubledDrive)),
    ])
);

// The host stats every entry, so one dangling link would fail the whole listing.
const { readdirSync } = windowsFs;
windowsFs.readdirSync = (dir: string, options: { withFileTypes: true }) =>
  readdirSync(dir, options).filter(
    (entry: Dirent) =>
      !entry.isSymbolicLink() || windowsFs.existsSync(join(dir, entry.name))
  );

/**
 * Stands in for `node:wasi` on Windows, where Node cannot list a directory and
 * a `C:\` path matches none of the generated loader's preopens.
 */
export class WASI extends RuntimeWasi {
  constructor(options: WASIOptions) {
    const root = parse(process.cwd()).root;
    // libc looks a path without a leading slash, `C:\` included, up in `.`.
    super({ ...options, fs: windowsFs, preopens: { '/': root, '.': root } });
  }
}
