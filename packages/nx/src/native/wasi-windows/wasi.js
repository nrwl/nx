const fs = require('node:fs');
const { join, parse } = require('node:path');
const { WASI } = require('@napi-rs/wasm-runtime');

// libc's realpath returns `/C:\dir`, which the host resolves to `C:\C:\dir`.
const withoutDoubledDrive = (arg) =>
  typeof arg === 'string' ? arg.replace(/^[a-z]:\\(?=[a-z]:)/i, '') : arg;

const windowsFs = Object.fromEntries(
  Object.entries(fs)
    .filter(([name]) => name.endsWith('Sync'))
    .map(([name, fn]) => [
      name,
      (...args) => fn(...args.map(withoutDoubledDrive)),
    ])
);

// The host stats every entry, so one dangling link would fail the whole listing.
const { readdirSync } = windowsFs;
windowsFs.readdirSync = (dir, options) =>
  readdirSync(dir, options).filter(
    (entry) =>
      !entry.isSymbolicLink() || windowsFs.existsSync(join(dir, entry.name))
  );

/**
 * Stands in for `node:wasi` on Windows, where Node cannot list a directory and
 * a `C:\` path matches none of the generated loader's preopens.
 */
exports.WASI = class extends WASI {
  constructor(options) {
    const root = parse(process.cwd()).root;
    // libc looks a path without a leading slash, `C:\` included, up in `.`.
    super({ ...options, fs: windowsFs, preopens: { '/': root, '.': root } });
  }
};
