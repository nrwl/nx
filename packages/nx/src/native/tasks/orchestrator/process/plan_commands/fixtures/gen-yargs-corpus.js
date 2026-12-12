// What normalizeArgs' yargsParser calls read from random `__unparsed__`
// arrays and `args` strings. yargs-corpus.json is generate(js) with the defaults;
// parity-corpora.spec.ts checks JS still gives it. After `nx build nx`:
// node gen-yargs-corpus.js > yargs-corpus.json
const COUNT = 2000;
const ARGS_COUNT = 1500;
const SEED = 7;

function generate(
  { normalizeArgs },
  count = COUNT,
  seed0 = SEED,
  argsCount = ARGS_COUNT
) {
  let seed = seed0 >>> 0;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const prefixes = ['', '-', '-', '-', '-', '--', '--', '---'];
  const pieces = [
    'a',
    'b',
    'x',
    'p',
    'e',
    'E',
    '1',
    '5',
    '0',
    '.',
    '.',
    '=',
    '=',
    '-',
    '_',
    '\n',
    '\r',
    String.fromCharCode(0x2028),
    'é',
    "'",
    '"',
    ' ',
    'true',
    'no-',
    'ab',
    '3000',
    'e5',
    '.5',
    '1.',
    '1e',
    '-1',
    '_x',
  ];
  const whole = ['--', '-', '---', '-1.5', '-.5', 'true', '--no-', '-1'];
  const arg = () => {
    if (rand() < 0.1) return pick(whole);
    let s = pick(prefixes);
    const n = Math.floor(rand() * 5);
    for (let i = 0; i < n; i++) s += pick(pieces);
    return s;
  };
  const unparsed = [];
  for (let i = 0; i < count; i++) {
    const args = Array.from({ length: 1 + Math.floor(rand() * 4) }, arg);
    const { unparsedCommandArgs } = normalizeArgs({
      command: 'x',
      __unparsed__: args,
    });
    unparsed.push({ args, parsed: unparsedCommandArgs });
  }
  // For `args`, which yargs reads with dot-notation, camel-case expansion
  // and numbers
  const words = [
    '--a',
    '--a-b',
    '--foo-bar',
    '--fooBar',
    '--Foo-bar',
    '--A-B',
    '--a.b',
    '--a.b.c',
    '--a-b.c-d',
    '--no-x',
    '--no-a-b',
    '--x=1',
    '--x=2',
    '--_',
    '--a-',
    '--',
    '-',
    '-n5',
    '-abc',
    '-a.b',
    '-x',
    '1',
    '0',
    '00',
    '01',
    '0x1F',
    '0X1f',
    '1e3',
    '1E3',
    '1e400',
    '-1',
    '-.5',
    '5.',
    '.5',
    '1.50',
    '9007199254740993',
    '-0',
    'true',
    'x',
    '"q v"',
    "'s'",
    '"',
    "'",
    '=',
    'é',
    '\t',
    '"--x"',
    '--k="a b"',
    '--a.b=1',
    '--a=1',
    '--a.b.c=2',
    '--a-b.c',
    '--a-b.c=1',
    '--aB.c',
  ];
  const args = [];
  for (let i = 0; i < argsCount; i++) {
    let s = rand() < 0.2 ? '"' : '';
    const n = 1 + Math.floor(rand() * 5);
    for (let j = 0; j < n; j++) {
      s += pick(words) + pick([' ', ' ', ' ', '  ', '', '=']);
    }
    if (rand() < 0.2) s += '"';
    try {
      const { parsedArgs } = normalizeArgs({
        command: 'x',
        args: s,
        __unparsed__: [],
      });
      args.push({ args: s, parsed: parsedArgs });
    } catch (e) {
      // As after `--_ 1 x`, where yargs pushes to `_` once a 1 made it "1"
      if (!(e instanceof TypeError)) throw e;
      args.push({ args: s, parsed: null });
    }
  }
  // Fixed cases no seed is sure to draw
  for (const s of [
    '--_ 1 x',
    '--_=1 -- y',
    '--foo-bar_baz=1',
    String.fromCharCode(0xa0) + '--a=1',
    '--0=x --1 y',
    '--a-é=1 --é-a',
    '--a.b=2 --a=1',
    '--a=x --a=y --a=1',
  ]) {
    try {
      const { parsedArgs } = normalizeArgs({
        command: 'x',
        args: s,
        __unparsed__: [],
      });
      args.push({ args: s, parsed: parsedArgs });
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
      args.push({ args: s, parsed: null });
    }
  }
  return { unparsed, args };
}

module.exports = { generate };

if (require.main === module) {
  const nx = require('path').resolve(__dirname, '../../../../../../..');
  const { normalizeArgs } = require(
    `${nx}/dist/src/executors/run-commands/run-commands.impl.js`
  );
  const [count, seed, argsCount] = process.argv.slice(2).map(Number);
  const { unparsed, args } = generate(
    { normalizeArgs },
    count,
    seed,
    argsCount
  );
  // A case a line, so a regenerated corpus diffs case by case
  const lines = (cases) => cases.map((c) => JSON.stringify(c)).join(',\n');
  process.stdout.write(
    `{"unparsed":[\n${lines(unparsed)}\n],\n"args":[\n${lines(args)}\n]}\n`
  );
}
