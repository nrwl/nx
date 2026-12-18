// planPlainCommands' plans, after combineOptionsForExecutor, for random input,
// with colors off and node at EXEC_PATH. `$FIXTURES` in an input stands for
// this directory. corpus.json is generate(js) with the defaults;
// parity-corpora.spec.ts checks JS still gives it. After `nx build nx`:
// node gen-corpus.js > corpus.json. For a larger one: node gen-corpus.js
// COUNT SEED > big.json, then PLAN_COMMANDS_CORPUS=big.json cargo test -p nx
// --lib command_planning
//
// win32-corpus.json is node gen-corpus.js win32: the same with node's
// path.win32 and a Windows process.platform, which only a script can swap in
// under npm-run-path, so parity-corpora.spec.ts doesn't check it.
const COUNT = 150;
const SEED = 1;
const EXEC_PATH = '/node/bin/node';
const WIN32_EXEC_PATH = 'C:\\node\\node.exe';

/**
 * What `runCommands` would run without `usePty`, from its own helpers:
 * `runCommands` is not built to return a plan. Undefined with `usePty`, or
 * with neither `command` nor `commands` set.
 */
function planPlainCommands(rc, options, taskId, root, baseEnv, warn) {
  if (options.usePty) return undefined;
  const commands =
    options.command !== undefined ? [options.command] : options.commands;
  if (!commands) return undefined;
  const cwd = rc.calculateCwd(options.cwd, { root });
  let env;
  const childEnv = () =>
    (env ??= rc.processEnv(
      options.color,
      cwd,
      options.env ?? {},
      options.envFile,
      baseEnv
    ));
  const warnings = [];
  const normalized = rc.normalizeOptions(options, childEnv, taskId, (m) =>
    warnings.push(m)
  );
  rc.checkParallelOnlyOptions(normalized);
  const styles = normalized.commands.map(
    ({ prefix, prefixColor, color, bgColor }) => ({
      // Run-commands tests it for truth; the schema's enums reject empty colors
      prefix: prefix || undefined,
      prefixColor,
      color,
      bgColor,
    })
  );
  warnings.forEach((m) => warn(m));
  const plainEnv = {};
  // `runCommands` builds no env for no commands
  const builtEnv = normalized.commands.length > 0 ? childEnv() : {};
  for (const [key, value] of Object.entries(builtEnv)) {
    if (value !== undefined) plainEnv[key] = String(value);
  }
  return {
    commands: normalized.commands.map((c) => c.command),
    // Colors are off: `RunningNodeProcess` dims the `> `
    headers: normalized.commands.map((c) => '> ' + c.command + '\r\n\r\n'),
    cwd,
    env: plainEnv,
    // `normalizeOptions` sets it for a lone `command`
    parallel: !!normalized.parallel,
    tty: options.tty,
    styles,
    readyWhen: normalized.readyWhenStatus.map((s) => s.stringToMatch),
  };
}

/**
 * `runCommands` holds `normalizeOptions` and `checkParallelOnlyOptions` from
 * run-commands.impl, and `calculateCwd` and `processEnv` from running-tasks.
 */
function generate(
  { combineOptionsForExecutor, schema, runCommands },
  count = COUNT,
  seed0 = SEED,
  win32 = false
) {
  const fx = '$FIXTURES';
  const here = JSON.stringify(__dirname).slice(1, -1);
  let seed = seed0 >>> 0;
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
    // wrapInDoubleQuotes' backslashes
    ['--foo=C:\\my dir\\'],
    ['--j={"msg":"say \\"hi\\""}'],
    ['--x=a\\";touch /tmp/x;\\"'],
    ['dir x\\'],
    ['k=a b'],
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
    // `readEnv` reads another case on Windows
    ...(win32 ? ['echo {args.x ?? env.foo}', 'echo {args.x ?? env.path}'] : []),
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
      o.args = pick([
        '--watch',
        '',
        ['--a', '--b'],
        '$1 $& $$',
        '--x="1 2"',
        '--port=3000 --foo.bar 1',
        '--port 4000 --flag',
        '--obj.x=1 --a-b=0x10',
        '--name="a b" --json',
      ]);
    // Its fixtures are posix paths
    if (rand() < 0.25 && !win32)
      o.envFile = pick([
        `${fx}/.env.a`,
        `${fx}/.env.b`,
        `${fx}/.env.c`,
        `${fx}/.env.d`,
        `${fx}/missing`,
        fx,
      ]);
    if (rand() < 0.2) o.color = pick([true, false]);
    if (rand() < 0.3)
      o.cwd = pick(
        win32
          ? [
              'apps/a',
              'apps\\b\\',
              '..\\x',
              'C:\\abs\\dir\\',
              'd:/other/..',
              '\\\\server\\share\\dir',
              '\\\\server\\share',
              '/rooted',
              'C:rel',
              './',
              'a\\..\\..\\..\\..',
              'a//b/./c/',
            ]
          : [
              'apps/a',
              '../x',
              '/abs/dir/',
              './',
              'a/../../..',
              '/',
              'a//b/./c/',
            ]
      );
    if (rand() < 0.25)
      o.env = pick(
        win32
          ? [
              { FOO: 'opt', PATH: 'C:\\opt' },
              { ZED: 'z' },
              { Path: 'w' },
              { path: 'p' },
            ]
          : [{ FOO: 'opt', PATH: '/opt' }, { ZED: 'z' }, { Path: 'w' }]
      );
    if (rand() < 0.15) o.forwardAllArgs = pick([true, false]);
    if (rand() < 0.15) o.tty = pick([true, false]);
    for (const k of some(
      [
        'port',
        'flag',
        'name',
        'obj',
        'arr',
        'nil',
        'a-b',
        '1',
        '+1',
        'foo',
        'json',
        'ratio',
      ],
      2
    )) {
      o[k] = {
        // Up to 17 significant digits
        ratio: rand() * 10 ** Math.floor(rand() * 30 - 10),
        '+1': 'y',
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
  const defaultRoot = win32 ? 'C:\\ws\\root' : '/ws/root';
  function evaluate(input, verbose, baseEnv, undefinedKeys = [], root) {
    let plan = null;
    let reason = null;
    let thrown;
    try {
      const combined = combineOptionsForExecutor(
        JSON.parse(JSON.stringify(input.overrides)),
        undefined,
        {
          options: JSON.parse(
            JSON.stringify(input.options).replaceAll(fx, () => here)
          ),
        },
        schema,
        'proj',
        '',
        verbose
      );
      const warnings = [];
      const p = planPlainCommands(
        runCommands,
        { ...combined, usePty: false, streamOutput: false },
        'proj:t',
        root ?? defaultRoot,
        {
          ...baseEnv,
          ...Object.fromEntries(undefinedKeys.map((k) => [k, undefined])),
        },
        (m) => warnings.push(m)
      );
      if (!p) reason = 'undefined';
      else plan = warnings.length ? { ...p, warnings } : p;
    } catch (e) {
      reason = 'throws';
      // `e.stack ?? e.message` without the frames
      thrown = (
        e.stack === undefined ? e.message : `${e.name}: ${e.message}`
      ).replaceAll(here, fx);
    }
    return {
      input,
      ...(root === undefined ? {} : { root }),
      verbose,
      baseEnv,
      ...(undefinedKeys.length ? { undefinedKeys } : {}),
      plan,
      reason,
      ...(thrown === undefined ? {} : { thrown }),
    };
  }
  const base = win32
    ? { Path: 'C:\\Windows;C:\\bin', HOME: 'C:\\Users\\u', FOO: 'base' }
    : { PATH: '/usr/bin:/bin', HOME: '/home/u', FOO: 'base' };
  // `getEnvVariablesForTask` always holds these, undefined when unset, which
  // JSON drops
  const unset = ['NX_SKIP_NX_CACHE', 'NX_TASK_TARGET_CONFIGURATION'];
  const execPath = process.execPath;
  process.execPath = win32 ? WIN32_EXEC_PATH : EXEC_PATH;
  let cases;
  try {
    // What random input reaches too rarely
    cases = win32
      ? [
          [{ command: 'echo {env.foo}' }],
          [{ command: 'echo {env.Path}', cwd: '\\\\server\\share' }],
          [{ command: 'echo', cwd: 'C:\\' }],
          [{ command: 'echo', cwd: 'c:\\Mixed/Seps\\.\\' }],
          [{ command: 'echo', cwd: '\\\\?\\C:\\long' }],
          [{ command: 'echo', cwd: '..\\..\\..' }],
          [{ command: 'echo' }, { Path: undefined, PATH: 'C:\\up' }],
          [{ command: 'echo' }, { Path: undefined, path: 'C:\\low' }],
          [{ command: 'echo' }, { Path: undefined }],
          // path-key takes the last spelling, which Rust can't tell
          [{ command: 'echo' }, { PATH: 'C:\\second' }],
          [{ command: 'echo {args.x ?? env.Foo}' }, { foo: 'lower' }],
          [
            { command: 'echo', envFile: 'C:\\missing.env' },
            { nx_load_dot_env_files: 'false' },
          ],
          [{ command: 'echo', envFile: 'C:\\missing.env' }],
          // Node 26 joins it without normalizing
          [{ command: 'echo', cwd: 'apps\\CON:x\\..' }],
          [{ command: 'echo' }, {}, '\\\\srv\\share\\ws'],
          [{ command: 'echo', cwd: '..\\..' }, {}, '\\\\srv\\share\\ws'],
          [{ command: 'echo' }, {}, 'C:\\'],
          [{ command: 'echo', cwd: 'apps' }, {}, 'C:\\'],
        ].map(([options, set = {}, root]) =>
          evaluate(
            { overrides: { __overrides_unparsed__: [] }, options },
            false,
            JSON.parse(JSON.stringify({ ...base, ...set })),
            unset,
            root
          )
        )
      : [
          [{ command: 'echo', envFile: `${fx}/.env.d` }],
          [
            { command: 'echo', envFile: `${fx}/.env.d` },
            { NX_SKIP_NX_CACHE: 'true', NX_TASK_TARGET_CONFIGURATION: 'prod' },
          ],
          [
            { command: 'echo', envFile: `${fx}/.env.d` },
            { NX_SKIP_NX_CACHE: 'true' },
          ],
          [
            { command: 'echo', envFile: `${fx}/.env.d` },
            { NX_TASK_TARGET_CONFIGURATION: 'prod' },
          ],
          [{ command: 'echo', ratio: 9.290599270658301, b: 'x', '+1': 'y' }],
          // As a literal it trips oxlint, which reads it as ...881.3
          [{ command: 'echo', big: Number('824975079681881.2') }],
          // What JS throws
          [{ command: '' }],
          [{ command: 'a', commands: ['b'] }],
          [{ command: 'echo', parallel: 'yes' }],
          [{ commands: ['a', 'b'], readyWhen: 'up', parallel: false }],
          [
            {
              commands: [{ command: 'a', color: 'red' }, 'b'],
              readyWhen: 'up',
              parallel: false,
            },
          ],
          [{ commands: [{ command: 'a', color: 'red' }], parallel: false }],
          [{ command: 'echo {args} {args.x}' }],
          [{ command: 'echo {args.x ?? 1 ?? args.y}' }],
          [{ command: 'echo', args: '--_ 1 x' }],
          [{ command: 'echo {args.x ?? env.A}', envFile: `${fx}/missing.env` }],
          [{ command: 'echo {args.x ?? env.A}', envFile: `${fx}/.env.d/x` }],
          [{ command: 'echo', envFile: `${fx}/missing.env` }],
          // A directory loads nothing
          [{ command: 'echo {args.x ?? env.A}', envFile: fx }],
        ].map(([options, set = {}]) =>
          evaluate(
            { overrides: { __overrides_unparsed__: [] }, options },
            false,
            { ...base, ...set },
            unset.filter((key) => !(key in set))
          )
        );
    cases.push(
      evaluate(
        {
          overrides: {
            __overrides_unparsed__: ['--args=--cwd sub', '--', '--cwd', 'sub'],
            args: '--cwd sub',
          },
          options: { command: 'echo' },
        },
        false,
        base,
        unset
      )
    );
    for (let i = 0; i < count; i++) {
      const unparsed = some(argForms, 3).flat();
      const overrides = { __overrides_unparsed__: unparsed };
      if (rand() < 0.3) overrides.foo = pick(['ov', true]);
      if (rand() < 0.15) overrides._ = pick([['p1'], []]);
      const input = { overrides, options: options() };
      const verbose = rand() < 0.1;
      const baseEnv = { ...base, NX_PREFIX_OUTPUT: '1' };
      if (rand() < 0.3) baseEnv.NX_LOAD_DOT_ENV_FILES = pick(['false', 'true']);
      if (win32) {
        const spelling = rand();
        if (spelling < 0.1) delete baseEnv.Path;
        else if (spelling < 0.2) baseEnv.PATH = 'C:\\other';
        if (rand() < 0.1) baseEnv.nx_load_dot_env_files = 'false';
      } else {
        if (rand() < 0.1) delete baseEnv.PATH;
        if (rand() < 0.1) baseEnv.Path = '/win';
      }
      const set = {
        NX_SKIP_NX_CACHE: 'true',
        NX_TASK_TARGET_CONFIGURATION: 'prod',
      };
      const undefinedKeys = unset.filter((key) => {
        if (rand() < 0.4) return true;
        baseEnv[key] = set[key];
        return false;
      });
      cases.push(evaluate(input, verbose, baseEnv, undefinedKeys));
    }
  } finally {
    process.execPath = execPath;
  }
  return {
    // parity-corpora.spec.ts checks only the posix corpus, on any Node
    ...(win32 ? { node: process.version } : {}),
    execPath: win32 ? WIN32_EXEC_PATH : EXEC_PATH,
    colorSupported: false,
    cases,
  };
}

module.exports = { generate };

if (require.main === module) {
  process.env.NO_COLOR = '1';
  const nx = require('path').resolve(__dirname, '../../../../../..');
  const dist = `${nx}/dist/src`;
  const { combineOptionsForExecutor } = require(`${dist}/utils/params.js`);
  const { normalizeExecutorSchema } = require(
    `${dist}/command-line/run/executor-utils.js`
  );
  const dir = `${dist}/executors/run-commands`;
  const loadRunCommands = () => ({
    ...require(`${dir}/run-commands.impl.js`),
    ...require(`${dir}/running-tasks.js`),
  });
  let runCommands = loadRunCommands();
  const args = process.argv.slice(2);
  const win32 = args[0] === 'win32';
  if (win32) {
    args.shift();
    // Loaded again, with path.win32 under them; the platform is read per call
    const { win32: path } = require('path');
    const Module = require('module');
    const load = Module._load;
    Module._load = function (request, ...rest) {
      return request === 'path' || request === 'node:path'
        ? path
        : load.call(this, request, ...rest);
    };
    for (const key of Object.keys(require.cache)) {
      if (
        /run-commands[\\/](run-commands\.impl|running-tasks)\.js$|npm-run-path/.test(
          key
        )
      )
        delete require.cache[key];
    }
    runCommands = loadRunCommands();
    Object.defineProperty(process, 'platform', { value: 'win32' });
  }
  const schema = normalizeExecutorSchema(
    require(`${nx}/src/executors/run-commands/schema.json`)
  );
  const [count, seed] = args.map(Number);
  const { cases, ...rest } = generate(
    { combineOptionsForExecutor, schema, runCommands },
    count || undefined,
    seed || undefined,
    win32
  );
  // A case a line, so a regenerated corpus diffs case by case
  const lines = cases.map((c) => JSON.stringify(c)).join(',\n');
  process.stdout.write(
    `${JSON.stringify(rest).slice(0, -1)},"cases":[\n${lines}\n]}\n`
  );
  const planned = cases.filter((c) => c.plan).length;
  process.stderr.write(`${cases.length} cases, ${planned} planned\n`);
}
