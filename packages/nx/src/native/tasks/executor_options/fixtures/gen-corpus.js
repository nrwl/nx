// combineOptionsForExecutor's results with run-commands' schema, for random input.
// corpus.json is generate(js) with the defaults; parity-corpora.spec.ts checks
// JS still gives it. After `nx build nx`: node gen-corpus.js > corpus.json.
// For a larger one: node gen-corpus.js COUNT SEED > big.json, then
// RUN_COMMANDS_OPTIONS_CORPUS=$PWD/big.json cargo test -p nx --lib executor_options
const COUNT = 200;
const SEED = 1;

function generate(
  { combineOptionsForExecutor, schema },
  count = COUNT,
  seed0 = SEED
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
  const props = Object.keys(schema.properties);
  const keys = [
    ...props,
    ...props,
    'forward-all-args',
    'ready-when',
    'env-file',
    'Forward-All-Args',
    'Env-File',
    'fo-rward',
    'foo',
    'verbose',
    'a-b',
    'x-y-z',
    'ß-x',
    'e-ﬀ',
    '1',
    '0',
    '01',
    '_',
    '_',
    '__overrides_unparsed__',
    '__overrides_unparsed__',
    'prefixColor',
    'description',
    'READY-WHEN',
    'cw-d',
    'parallel-',
    '+1',
    '+2',
  ];
  const strings = [
    '',
    'true',
    'false',
    'nottrue',
    'a,b',
    'echo hi',
    'echo {args.x}',
    'red',
    'pink',
    'bgRed',
    ',',
    'x',
    'a\nb',
    '"q"',
    'é',
  ];
  const colors = ['red', 'pink', 'bgRed', 'bgWhite', 'cyan', ''];
  function value(depth = 0) {
    const r = rand();
    if (r < 0.35) return pick(strings);
    if (r < 0.4) return pick([0, 1, -1.5, 1e21, 0.1, 2]);
    // Up to 17 significant digits, over many magnitudes
    if (r < 0.45) return rand() * 10 ** Math.floor(rand() * 40 - 20);
    if (r < 0.55) return pick([true, false]);
    if (r < 0.6) return null;
    if (r < 0.8 && depth < 2)
      return Array.from({ length: Math.floor(rand() * 3) }, () =>
        rand() < 0.6
          ? pick(strings)
          : rand() < 0.5
            ? commandObject()
            : value(depth + 1)
      );
    if (depth < 2) return rand() < 0.5 ? commandObject() : envObject(depth);
    return pick(strings);
  }
  function commandObject() {
    const o = {};
    if (rand() < 0.85) o.command = rand() < 0.9 ? pick(strings) : value(2);
    if (rand() < 0.3) o.prefixColor = pick(colors);
    if (rand() < 0.2) o.color = pick(colors);
    if (rand() < 0.2) o.bgColor = pick(colors);
    if (rand() < 0.2)
      o.forwardAllArgs = rand() < 0.8 ? pick([true, false]) : 'true';
    if (rand() < 0.15) o.prefix = pick(strings);
    if (rand() < 0.1) o.description = 'd';
    if (rand() < 0.08) o.extra = 1;
    if (rand() < 0.04) o._ = 'p';
    return o;
  }
  function envObject(depth) {
    const o = {};
    for (let i = 0; i < Math.floor(rand() * 3); i++)
      o[pick(['FOO', 'BAR', '1', '_', 'a-b'])] =
        rand() < 0.8 ? pick(strings) : value(depth + 1);
    return o;
  }
  function special(key) {
    if (key === 'commands')
      return Array.from({ length: Math.floor(rand() * 3) }, () =>
        rand() < 0.5 ? pick(strings) : commandObject()
      );
    if (key === 'env') return rand() < 0.8 ? envObject(0) : value();
    if (
      key === '_' ||
      key === '__overrides_unparsed__' ||
      key === '__unparsed__'
    )
      return pick([[], ['a'], ['a', 'b'], 0, '', false, null, ['x', 1]]);
    if (['parallel', 'color', 'forwardAllArgs', 'tty'].includes(key))
      return rand() < 0.6 ? pick([true, false, 'true', 'false']) : value();
    return value();
  }
  function object(n) {
    const o = {};
    for (let i = 0; i < n; i++) {
      const k = pick(keys);
      o[k] = special(k);
    }
    return o;
  }
  const cases = [];
  for (let i = 0; i < count; i++) {
    const input = { overrides: object(Math.floor(rand() * 4)) };
    if (rand() < 0.8) input.options = object(Math.floor(rand() * 4));
    if (rand() < 0.5)
      input.configuration = pick(['prod', 'missing', '', 'dev']);
    if (rand() < 0.5)
      input.configurations = {
        prod: object(Math.floor(rand() * 3)),
        '': object(1),
        dev: rand() < 0.5 ? null : object(1),
      };
    if (rand() < 0.75) {
      const holder = rand() < 0.7 ? (input.options ??= {}) : input.overrides;
      if (rand() < 0.5)
        holder.command =
          rand() < 0.85 ? pick(strings.filter(Boolean)) : special('command');
      else holder.commands = special('commands');
      if (rand() < 0.85) {
        delete (
          holder === input.overrides ? (input.options ?? {}) : input.overrides
        ).command;
      }
    }
    const verbose = rand() < 0.2;
    const clone = (v) =>
      v === undefined ? undefined : JSON.parse(JSON.stringify(v));
    let expected;
    try {
      const r = combineOptionsForExecutor(
        clone(input.overrides),
        clone(input.configuration),
        {
          options: clone(input.options),
          configurations: clone(input.configurations),
        },
        schema,
        'proj',
        '',
        verbose
      );
      expected = { ok: JSON.stringify(r) };
    } catch (e) {
      // The first line of its stack, which names its class
      expected = { error: (e.stack ?? e.message).split('\n')[0] };
    }
    cases.push({ input, verbose, ...expected });
  }
  return cases;
}

module.exports = { generate };

if (require.main === module) {
  const nx = require('path').resolve(__dirname, '../../../../..');
  const { combineOptionsForExecutor } = require(
    `${nx}/dist/src/utils/params.js`
  );
  const { normalizeExecutorSchema } = require(
    `${nx}/dist/src/command-line/run/executor-utils.js`
  );
  const schema = normalizeExecutorSchema(
    require(`${nx}/src/executors/run-commands/schema.json`)
  );
  const [count, seed] = process.argv.slice(2).map(Number);
  const cases = generate({ combineOptionsForExecutor, schema }, count, seed);
  // A case a line, so a regenerated corpus diffs case by case
  process.stdout.write(
    `[\n${cases.map((c) => JSON.stringify(c)).join(',\n')}\n]\n`
  );
  const ok = cases.filter((c) => c.ok).length;
  process.stderr.write(
    `${cases.length} cases, ${ok} ok, ${cases.length - ok} errors\n`
  );
}
