/**
 * Rewrites compiled barrel files so that, in a plugin worker, each module they
 * re-export is required on the first read of one of its exports, not when the
 * barrel loads.
 *
 * Only plugin workers get this. A process that installs packages while it runs
 * (a generator, `nx add`, `nx migrate`) can have the package directory moved
 * under it, and a require made after that would not find its file.
 *
 * tsc compiles `export { a } from './a'` to an eager `const a_1 = require('./a')`
 * and a getter on `exports` that reads `a_1.a`. This replaces only the require
 * with a lazy stand-in, so the export names and their getters are untouched.
 *
 * Usage: node ./scripts/lazy-barrel-requires.js <compiled barrel>...
 */
const { execFileSync } = require('node:child_process');
const { readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { resolve } = require('node:path');

const MARKER = '/* lazy-barrel-requires */';
const ES_MODULE_FLAG =
  'Object.defineProperty(exports, "__esModule", { value: true });';
const EAGER_REQUIRE = /^(?:const|var) (\w+) = require\(("[^"]+")\);$/gm;

// In a plugin worker, stands in for a module until one of its properties is
// read. Everywhere else it is the module.
const LAZY_HELPER = `${MARKER}
const __lazyRequire = (load) => {
    if (!global.NX_PLUGIN_WORKER) {
        return load();
    }
    let loaded;
    const target = () => (loaded ??= load());
    return new Proxy({}, {
        get: (_, key) => target()[key],
        has: (_, key) => key in target(),
        ownKeys: () => Reflect.ownKeys(target()),
        getOwnPropertyDescriptor: (_, key) => {
            const descriptor = Object.getOwnPropertyDescriptor(target(), key);
            return descriptor && { ...descriptor, configurable: true };
        },
    });
};`;

function toLazy(source, file) {
  if (!source.includes(ES_MODULE_FLAG)) {
    throw new Error(`${file} is not a compiled CommonJS module.`);
  }
  let count = 0;
  const rewritten = source.replace(EAGER_REQUIRE, (line, name, specifier) => {
    // tslib's helpers run while the barrel loads.
    if (specifier === '"tslib"') {
      return line;
    }
    count++;
    return `const ${name} = __lazyRequire(() => require(${specifier}));`;
  });
  if (count === 0) {
    throw new Error(`${file} has no top-level requires to make lazy.`);
  }
  return rewritten.replace(ES_MODULE_FLAG, `${ES_MODULE_FLAG}\n${LAZY_HELPER}`);
}

// Loads both files in a fresh process and fails unless they export the same
// names bound to the same values, as a plugin worker and as any other process.
function assertSameExports(eagerFile, lazyFile) {
  for (const pluginWorker of [true, false]) {
    assertSameExportsAs(pluginWorker, eagerFile, lazyFile);
  }
}

function assertSameExportsAs(pluginWorker, eagerFile, lazyFile) {
  execFileSync(
    process.execPath,
    [
      '-e',
      `global.NX_PLUGIN_WORKER = ${pluginWorker};
       const eager = require(process.argv[1]);
       const lazy = require(process.argv[2]);
       const names = (m) => Object.keys(m).sort().join(',');
       if (names(eager) !== names(lazy)) {
         throw new Error('The lazy barrel exports different names.');
       }
       for (const name of Object.keys(eager)) {
         if (eager[name] !== lazy[name]) {
           throw new Error('The lazy barrel exports a different ' + name + '.');
         }
       }`,
      eagerFile,
      lazyFile,
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] }
  );
}

for (const file of process.argv.slice(2).map((f) => resolve(f))) {
  const source = readFileSync(file, 'utf8');
  if (source.includes(MARKER)) {
    continue;
  }
  const lazyFile = file.replace(/\.js$/, '.lazy.js');
  writeFileSync(lazyFile, toLazy(source, file));
  try {
    assertSameExports(file, lazyFile);
  } catch (e) {
    rmSync(lazyFile, { force: true });
    throw e;
  }
  renameSync(lazyFile, file);
}
