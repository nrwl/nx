// dotenv's and dotenv-expand's results for random dotenv files.
// node gen-corpus.js OUT COUNT SEED, then
// DOTENV_CORPUS=OUT cargo test -p nx --lib tasks::dotenv -- --ignored
const nx = require('path').resolve(__dirname, '../../../../..');
const dotenv = require(require.resolve('dotenv', { paths: [nx] }));
const { expand } = require(require.resolve('dotenv-expand', { paths: [nx] }));
const [out, n, seed0] = process.argv.slice(2);
let seed = Number(seed0);
const rand = (k) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % k;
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
for (let i = 0; i < Number(n); i++) {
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
require('fs').writeFileSync(out, JSON.stringify({ base, cases }));
