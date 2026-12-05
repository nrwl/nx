// dotenv's and dotenv-expand's results for random dotenv files. corpus.json is
// generate(js) with the defaults; parity-corpora.spec.ts checks JS still gives
// it. node gen-corpus.js > corpus.json. For a larger one: node gen-corpus.js
// COUNT SEED > big.json, then DOTENV_CORPUS=big.json cargo test -p nx --lib
// tasks::dotenv. Some seeds at 1000 cases run dotenv-expand out of memory.
const COUNT = 250;
const SEED = 1;

function generate({ dotenv, expand }, count = COUNT, seed0 = SEED) {
  let seed = seed0 >>> 0;
  const rand = (k) => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * k);
  };
  const tokens = [
    'A',
    'B',
    'C',
    'D',
    '1',
    '0',
    '01',
    '2',
    'export',
    'export ',
    ' ',
    '  ',
    '\t',
    '\n',
    '\n',
    '\n',
    '\r\n',
    '\r',
    '=',
    '=',
    '=',
    ':',
    ': ',
    '#',
    ' #',
    '"',
    "'",
    '`',
    '\\',
    '\\n',
    '\\r',
    '\\$',
    '$',
    '${',
    '}',
    '{',
    ':-',
    '-',
    ':+',
    '+',
    'null',
    'nullable',
    '$A',
    '${B}',
    '${A:-x}',
    '${Z:-dflt}',
    '${A:+alt}',
    '${Z+alt}',
    '$EMPTY',
    '${SET}',
    '\u2028',
    '\u2029',
    '\ufeff',
    '\u00a0',
    '\u0085',
    'é',
    '__proto__',
    'x',
    'y',
    'A=',
    'B=',
    'C=',
    'D=',
    'SET=',
    'EMPTY=',
    '$&',
    "$'",
    '$`',
    '$$',
    '.',
    '_',
    '\v',
  ];
  const doc = () => {
    let s = '';
    const k = 1 + rand(30);
    for (let i = 0; i < k; i++) s += tokens[rand(tokens.length)];
    return s;
  };
  const base = { SET: 'from-env', EMPTY: '', ESC: 'x\\$y', A: 'a' };
  const cases = [];
  for (let i = 0; i < count; i++) {
    const files = [doc(), doc()];
    const parse = Object.entries(dotenv.parse(files[0]));
    const env = { ...base };
    const parsed = {};
    for (const f of files) dotenv.populate(parsed, dotenv.parse(f));
    dotenv.populate(env, parsed);
    let error = null;
    try {
      expand({ parsed, processEnv: env });
    } catch (e) {
      error = String(e);
    }
    cases.push({ files, parse, env: Object.entries(env).sort(), error });
  }
  return { base, cases };
}

module.exports = { generate };

if (require.main === module) {
  const nx = require('path').resolve(__dirname, '../../../../..');
  const dotenv = require(require.resolve('dotenv', { paths: [nx] }));
  const { expand } = require(require.resolve('dotenv-expand', { paths: [nx] }));
  const [count, seed] = process.argv.slice(2).map(Number);
  const { base, cases } = generate({ dotenv, expand }, count, seed);
  // A case a line, so a regenerated corpus diffs case by case
  const lines = cases.map((c) => JSON.stringify(c)).join(',\n');
  process.stdout.write(
    `{"base":${JSON.stringify(base)},"cases":[\n${lines}\n]}\n`
  );
}
