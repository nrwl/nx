// node's path.win32 on random paths, for win32.rs: node gen-win32-paths.js >
// win32-paths-corpus.json. Device paths (\\?\, \\.\) are left out: the planner
// declines them, as node versions resolve them differently. A resolve that
// reads the process's cwd is null, as win32.rs declines it.
const { win32 } = require('path');

const ROOT = 'C:\\ws\\root';

function generate(count = 2000, seed0 = 7) {
  let seed = seed0 >>> 0;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const parts = [
    'C:',
    'd:',
    '\\',
    '/',
    '\\\\',
    'a',
    'bc',
    '..',
    '.',
    '...',
    'srv',
    'é',
    ' x',
  ];
  const cwd = process.cwd;
  process.cwd = () => {
    throw new Error('process.cwd');
  };
  const resolve = (...parts) => {
    try {
      return win32.resolve(...parts);
    } catch (e) {
      if (e.message === 'process.cwd') return null;
      throw e;
    }
  };
  const cases = [];
  while (cases.length < count) {
    const start = rand() < 0.4 ? pick(['C:\\', 'd:/', '\\\\srv\\sh\\']) : '';
    const path =
      start +
      Array.from({ length: 1 + Math.floor(rand() * 6) }, () =>
        pick(parts)
      ).join('');
    if (/^[\\/]{2}[?.]([\\/]|$)/.test(path)) continue;
    cases.push({
      path,
      isAbsolute: win32.isAbsolute(path),
      normalize: win32.normalize(path),
      join: win32.join(ROOT, path),
      resolve: resolve(path),
      resolveUp: resolve(path, '..'),
      // npm-run-path's `resolve(cwd, execPath, '..')`
      resolveUnder: resolve(ROOT, path, '..'),
    });
  }
  process.cwd = cwd;
  return { node: process.version, root: ROOT, cases };
}

module.exports = { generate };

if (require.main === module) {
  const { cases, ...rest } = generate();
  const lines = cases.map((c) => JSON.stringify(c)).join(',\n');
  process.stdout.write(
    `${JSON.stringify(rest).slice(0, -1)},"cases":[\n${lines}\n]}\n`
  );
}
