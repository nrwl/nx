// planPlainCommands' plans, after combineOptionsForExecutor, for random input.
// After `nx build nx`: node gen-corpus.js COUNT SEED > corpus.json, then
// PLAN_COMMANDS_CORPUS=corpus.json cargo test -p nx --lib plan_commands -- --ignored
const path = require('path');
const nx = path.resolve(__dirname, '../../../../../../..');
const dist = `${nx}/dist/src`;
const { combineOptionsForExecutor } = require(`${dist}/utils/params.js`);
const { normalizeExecutorSchema } = require(
  `${dist}/command-line/run/executor-utils.js`
);
const { planPlainCommands } = require(
  `${dist}/executors/run-commands/run-commands.impl.js`
);
const pc = require(require.resolve('picocolors', { paths: [nx] }));
const schema = normalizeExecutorSchema(
  require(`${nx}/src/executors/run-commands/schema.json`)
);
const fx = __dirname;
let seed = Number(process.argv[3] ?? 1) >>> 0;
const rand = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (xs) => xs[Math.floor(rand() * xs.length)];
const some = (xs, max) =>
  Array.from({ length: Math.floor(rand() * (max + 1)) }, () => pick(xs));
const argForms = [
  ['--foo=bar'],
  ['--foo'],
  ['bar'],
  ['--foo', 'bar'],
  ['--no-foo'],
  ['-f'],
  ['-abc'],
  ['--'],
  ['pos'],
  ['-1'],
  ['--x=-1'],
  ['--x', '-1.5'],
  ['--cwd'],
  ['--cwd', 'dir'],
  ['--args=--z'],
  ['--parallel'],
  ['--parallel=false'],
  ['--no-color'],
  ['--no-parallel'],
  ['--a.b=1'],
  ['--k="q v"'],
  ["--k='q'"],
  ['"start', 'frag"'],
  ["'open"],
  ['--=x'],
  ['--=a=b'],
  ['---'],
  ['----=y'],
  ['---z'],
  ['--_=u'],
  ['--json={"a":1}'],
  ['--msg', 'hello world'],
  ['a|b'],
  ['--weird$'],
  [''],
  ['--color=true'],
  ['--env.FOO=1'],
  ['--readyWhen=x'],
  ['--constructor'],
  ['--FOO-bar=1'],
  ['--foo=1', '--foo=2'],
  ['--foo', '--foo'],
  ['-'],
  ['--no-'],
  ['--port', '3000'],
  ['--name=a b'],
  ['--x=$HOME'],
  ['--usePty'],
];
const commands = [
  'echo hi',
  'echo {args}',
  'echo {args.foo}',
  'echo {args.foo ?? env.FOO ?? none}',
  'echo {args.missing ?? lit {args.foo}}',
  'echo {args} {args.x}',
  'echo {env.FOO}',
  'echo {args.a.b}',
  'echo $& {args}',
  'echo { args } {args.port}',
  'echo {args.foo ?? x ?? y}',
  'echo {args.}',
  'echo {args.foo?? env.HOME}',
  'run "{args}"',
  'echo {args.name ?? env.MISSING}',
  'echo {args.port}',
  'echo {args._}',
  'printf "%s" {args}',
  'echo {args.json ?? env.NEW}',
];
const colors = ['red', 'green', 'bgRed'];
function command() {
  if (rand() < 0.6) return pick(commands);
  const c = { command: pick(commands) };
  if (rand() < 0.2) c.forwardAllArgs = pick([true, false]);
  if (rand() < 0.15) c.prefix = pick(['p', '']);
  if (rand() < 0.1) c.prefixColor = pick(colors.slice(0, 2));
  if (rand() < 0.1) c.color = pick(colors.slice(0, 2));
  if (rand() < 0.08) c.bgColor = 'bgRed';
  if (rand() < 0.05) c.description = 'd';
  return c;
}
function options() {
  const o = {};
  if (rand() < 0.5)
    o.command =
      rand() < 0.85 ? pick(commands) : some(['echo', 'a', '{args}'], 3);
  else
    o.commands = Array.from(
      { length: Math.floor(rand() * 3) + (rand() < 0.95 ? 1 : 0) },
      command
    );
  if (rand() < 0.3) o.parallel = pick([true, false]);
  if (rand() < 0.15) o.readyWhen = pick(['ready', ['a', 'b'], []]);
  if (rand() < 0.25)
    o.args = pick(['--watch', '', ['--a', '--b'], '$1 $& $$', '--x="1 2"']);
  if (rand() < 0.25)
    o.envFile = pick([
      `${fx}/.env.a`,
      `${fx}/.env.b`,
      `${fx}/.env.c`,
      `${fx}/missing`,
      fx,
    ]);
  if (rand() < 0.2) o.color = pick([true, false]);
  if (rand() < 0.3)
    o.cwd = pick([
      'apps/a',
      '../x',
      '/abs/dir/',
      './',
      'a/../../..',
      '/',
      'a//b/./c/',
    ]);
  if (rand() < 0.25)
    o.env = pick([{ FOO: 'opt', PATH: '/opt' }, { ZED: 'z' }, { Path: 'w' }]);
  if (rand() < 0.15) o.forwardAllArgs = pick([true, false]);
  if (rand() < 0.15) o.tty = pick([true, false]);
  for (const k of some(
    ['port', 'flag', 'name', 'obj', 'arr', 'nil', 'a-b', '1', 'foo', 'json'],
    2
  )) {
    o[k] = {
      port: 3000,
      flag: true,
      name: 'a b',
      obj: { x: 1 },
      arr: [1],
      nil: null,
      'a-b': 'x',
      1: 2,
      foo: 'opt-foo',
      json: '{"q":1}',
    }[k];
  }
  return o;
}
const cases = [];
const count = Number(process.argv[2] ?? 1000);
const colorSupported = pc.isColorSupported;
let planned = 0;
for (let i = 0; i < count; i++) {
  const unparsed = some(argForms, 3).flat();
  const overrides = { __overrides_unparsed__: unparsed };
  if (rand() < 0.3) overrides.foo = pick(['ov', true]);
  if (rand() < 0.15) overrides._ = pick([['p1'], []]);
  const input = { overrides, options: options() };
  const verbose = rand() < 0.1;
  const baseEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/u',
    FOO: 'base',
    NX_PREFIX_OUTPUT: '1',
  };
  if (rand() < 0.3) baseEnv.NX_LOAD_DOT_ENV_FILES = pick(['false', 'true']);
  if (rand() < 0.1) delete baseEnv.PATH;
  if (rand() < 0.1) baseEnv.Path = '/win';
  let plan = null;
  let reason = null;
  try {
    const combined = combineOptionsForExecutor(
      JSON.parse(JSON.stringify(overrides)),
      undefined,
      { options: JSON.parse(JSON.stringify(input.options)) },
      schema,
      'proj',
      '',
      verbose
    );
    const warnings = [];
    const p = planPlainCommands(
      { ...combined, usePty: false, streamOutput: false },
      'proj:t',
      '/ws/root',
      { ...baseEnv },
      (m) => warnings.push(m)
    );
    if (!p) reason = 'undefined';
    else if (warnings.length) reason = 'warns';
    else {
      plan = p;
      planned++;
    }
  } catch (e) {
    reason = 'throws: ' + e.message.split('\n')[0].slice(0, 60);
  }
  cases.push({ input: JSON.stringify(input), verbose, baseEnv, plan, reason });
}
process.stdout.write(
  JSON.stringify({ execPath: process.execPath, colorSupported, cases })
);
process.stderr.write(`${cases.length} cases, ${planned} planned\n`);
