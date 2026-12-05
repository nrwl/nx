// combineOptionsForExecutor's results with run-commands' schema, for random input.
// After `nx build nx`: node gen-corpus.js COUNT SEED > corpus.json, then
// RUN_COMMANDS_OPTIONS_CORPUS=corpus.json cargo test -p nx --lib executor_options -- --ignored
const path = require('path');
const nx = path.resolve(__dirname, '../../../../..');
const { combineOptionsForExecutor } = require(`${nx}/dist/src/utils/params.js`);
const { normalizeExecutorSchema } = require(
  `${nx}/dist/src/command-line/run/executor-utils.js`
);
const schema = normalizeExecutorSchema(
  require(`${nx}/src/executors/run-commands/schema.json`)
);
let seed = Number(process.argv[3] ?? 1) >>> 0;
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
  if (r < 0.45) return pick([0, 1, -1.5, 1e21, 0.1, 2]);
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
  if (key === '_' || key === '__overrides_unparsed__' || key === '__unparsed__')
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
const count = Number(process.argv[2] ?? 1000);
for (let i = 0; i < count; i++) {
  const input = { overrides: object(Math.floor(rand() * 4)) };
  if (rand() < 0.8) input.options = object(Math.floor(rand() * 4));
  if (rand() < 0.5) input.configuration = pick(['prod', 'missing', '', 'dev']);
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
    expected = { error: e.message };
  }
  cases.push({ input: JSON.stringify(input), verbose, ...expected });
}
process.stdout.write(JSON.stringify(cases));
const ok = cases.filter((c) => c.ok).length;
process.stderr.write(
  `${cases.length} cases, ${ok} ok, ${cases.length - ok} errors\n`
);
