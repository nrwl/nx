import type { ProjectGraph } from '../config/project-graph';
import { output } from '../utils/output';
import { createTaskGraphWithDependencyOverrides } from './create-task-graph';

const SEEDS = 300;
const PATTERN_SEEDS = 2000;

/** mulberry32 */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)];
  const chance = (p: number) => next() < p;
  const some = <T>(items: readonly T[], max: number): T[] => {
    const pool = [...items];
    const picked: T[] = [];
    for (let n = int(max + 1); n > 0 && pool.length; n--) {
      picked.push(...pool.splice(int(pool.length), 1));
    }
    return picked;
  };
  return { int, pick, chance, some };
}

const PROJECTS = [
  'app',
  'lib-a',
  'lib-b',
  'lib:c',
  ':colon',
  'self',
  '@scope/pkg',
  'App',
  'build',
  'é-lib',
];
const TARGETS = [
  'build',
  'test',
  'lint',
  'serve',
  'build:prod',
  'prod',
  'e2e-ci',
  'e2e-ci--src/a.spec.ts',
  'e2e-ci--src/deep/b.spec.ts',
  'test-[id]',
  'pre build',
  '.hidden',
];
const CONFIGURATIONS = ['prod', 'dev', 'ci:fast', ''];
const OUTPUTS = [
  '{projectRoot}/dist',
  '{workspaceRoot}/dist/{projectRoot}',
  '{workspaceRoot}/dist/{projectName}',
  '{options.outputPath}',
  '{options.outputPath}/{options.sub.dir}',
  '{options.missing}',
  '{options.missing ?? dist/{projectRoot}}',
  '!{projectRoot}/dist/cache',
  '{projectRoot}/a/../b//c',
  '{projectRoot}/{options.list.0}',
  '{projectRoot}/{project.name}',
  '{projectRoot}/{project.sourceRoot}',
  '{projectRoot}/{env.HOME}',
  '{projectRoot}/é',
];
/** Each makes the builder throw */
const INVALID_OUTPUTS = [
  '{projectRoot}/dist/{workspaceRoot}',
  'dist/no-prefix',
  '{workspaceRoot}/**/*.js',
  '{workspaceRoot}/{options.list.0}',
];
const OVERRIDES: Record<string, unknown>[] = [
  {},
  { __overrides_unparsed__: [] },
  { __overrides_unparsed__: ['--a=1'], a: 1 },
  { outputPath: 'dist/override' },
  { outputPath: ['dist/one', 'dist/two'] },
  { path: '{projectRoot}/out', other: '{workspaceRoot}/x/{projectName}' },
  { legacy: '--root={project.root}', name: '{project.name}' },
  { legacy: '{project.sourceRoot}/x' },
  { href: '/{projectRoot}/x', 2: 'two', 1: 'one', nested: { a: [1, null] } },
  { number: 1.5e21, bool: false, nothing: null, text: 'é"\n' },
];

function dependsOnEntry(
  r: ReturnType<typeof random>,
  invalid: boolean
): unknown {
  const target = () =>
    r.pick([
      ...TARGETS,
      'e2e-ci--*',
      'e2e-ci--**/*',
      '*',
      'build*',
      '{build,test}',
      '!(build)',
      'missing',
      'missing:target',
      '**',
      't?st',
    ]);
  const projects = () =>
    r.pick<unknown>([
      r.pick(PROJECTS),
      r.some(PROJECTS, 3),
      ['*', `!${r.pick(PROJECTS)}`],
      ['lib-*'],
      [`!${r.pick(PROJECTS)}`],
      ['tag:a'],
      ['libs/*'],
      'nope',
      [],
      '',
      // Throws unless a project has this name
      invalid ? 'dependencies' : 'self',
    ]);
  switch (r.int(8)) {
    case 0:
      return target();
    case 1:
      return `^${target()}`;
    case 2:
      return `${r.pick([...PROJECTS, 'nope'])}:${target()}`;
    case 3:
      return `${r.pick(PROJECTS)}:${target()}:${r.pick(CONFIGURATIONS)}`;
    case 4:
      return { target: target(), projects: projects() };
    case 5:
      return { target: target(), dependencies: true };
    default: {
      const entry: Record<string, unknown> = { target: target() };
      if (r.chance(0.4)) entry.projects = projects();
      if (r.chance(0.4)) entry.dependencies = r.chance(0.8);
      if (r.chance(0.4)) entry.params = r.pick(['forward', 'ignore']);
      if (r.chance(0.4)) entry.options = r.pick(['forward', 'ignore']);
      if (r.chance(0.3)) entry.waitFor = r.pick(['ready', 'exit']);
      if (r.chance(0.3)) entry.inputs = r.chance(0.7) ? false : true;
      return entry;
    }
  }
}

function generate(seed: number) {
  const r = random(seed);
  // Most graphs build, so the comparison reaches deep into the walk
  const invalid = r.chance(0.15);
  const names = r.some(PROJECTS, 7);
  for (let extra = r.pick([0, 0, 2, 6, 14]); extra > 0; extra--) {
    names.push(`p${extra}`);
  }
  if (!names.length) names.push('app');
  const density = r.pick([0.3, 0.6, 0.9]);
  const graph: ProjectGraph = {
    nodes: {},
    dependencies: {},
    externalNodes: {},
  };
  for (const name of names) {
    const targets: Record<string, any> = {};
    for (const target of TARGETS.filter(() => r.chance(density))) {
      const config: Record<string, any> = {};
      if (!invalid || r.chance(0.95)) config.executor = 'nx:run-commands';
      if (r.chance(0.5)) {
        config.options = r.pick<Record<string, unknown>>([
          {},
          { outputPath: 'dist/out', sub: { dir: 'inner' }, list: ['l0'] },
          { outputPath: '', command: 'echo {projectRoot}' },
          { outputPath: ['dist/a', 'dist/b'], flag: true },
          { outputPath: 7 },
          { outputPath: ['dist/a', 3, null, { deep: true }] },
          { outputPath: { dir: 'dist' } },
        ]);
      }
      if (r.chance(0.4)) {
        config.configurations = {};
        for (const configuration of r.some(CONFIGURATIONS, 3)) {
          config.configurations[configuration] = r.pick<unknown>([
            {},
            { outputPath: `dist/${configuration}` },
            { sub: { dir: configuration } },
          ]);
        }
      }
      if (r.chance(0.3)) {
        config.defaultConfiguration = r.pick([...CONFIGURATIONS, 'missing']);
      }
      if (r.chance(0.5)) {
        config.outputs = r.some(OUTPUTS, 3);
        if (invalid && r.chance(0.1))
          config.outputs.push(r.pick(INVALID_OUTPUTS));
      }
      if (r.chance(0.3)) config.cache = r.chance(0.5);
      if (r.chance(0.2)) config.parallelism = r.chance(0.5);
      if (r.chance(0.2)) config.continuous = r.chance(0.7);
      if (r.chance(0.1))
        config.ultracache = { mode: 'warn', ignoreReads: ['a/**'] };
      if (r.chance(0.7)) {
        config.dependsOn = Array.from({ length: r.int(4) }, () =>
          dependsOnEntry(r, invalid)
        );
      }
      targets[target] = config;
    }
    const root = r.pick(['.', `libs/${name.replace(/[^a-z]/gi, '')}`, name]);
    const data: Record<string, any> = { root, targets };
    if (r.chance(0.9)) data.name = name;
    if (r.chance(0.3)) data.sourceRoot = `${root}/src`;
    if (r.chance(0.3)) data.tags = r.some(['a', 'b'], 2);
    graph.nodes[name] = { name, type: 'lib', data } as any;
    if (r.chance(0.8)) {
      graph.dependencies[name] = r
        .some([...names, 'npm:external', ...names], 4)
        .map((target) => ({ source: name, target, type: 'static' }));
    }
  }
  const extraTargetDependencies: Record<string, any> = {};
  for (const target of r.some(TARGETS, 2)) {
    extraTargetDependencies[target] = Array.from({ length: r.int(3) }, () =>
      dependsOnEntry(r, invalid)
    );
  }
  const has = (name: string, target: string) =>
    target in graph.nodes[name].data.targets;
  const existing = TARGETS.filter((target) =>
    names.some((name) => has(name, target))
  );
  const targets = r.some(existing, 3);
  if (!targets.length)
    targets.push(r.pick(existing.length ? existing : TARGETS));
  let projectNames = r.chance(0.5) ? names : r.some(names, names.length);
  if (!invalid && targets.length === 1) {
    // A project without the only target asked for throws
    projectNames = projectNames.filter((name) => has(name, targets[0]));
  }
  const overrides =
    invalid && r.chance(0.2) ? { bad: 'x/{workspaceRoot}' } : r.pick(OVERRIDES);
  return {
    graph,
    extraTargetDependencies,
    projectNames,
    targets,
    configuration: r.pick([undefined, undefined, ...CONFIGURATIONS, 'missing']),
    overrides,
    excludeTaskDependencies: r.chance(0.15),
  };
}

type Outcome =
  | { result: string; warnings: unknown[] }
  | { error: string; typeError: boolean; warnings: unknown[] };

function run(input: ReturnType<typeof generate>, native: boolean): Outcome {
  const warnings: unknown[] = [];
  const warn = vi.spyOn(output, 'warn').mockImplementation((warning) => {
    warnings.push(warning);
  });
  if (native) {
    vi.stubEnv('NX_NATIVE_EXPERIMENT', 'true');
  }
  try {
    const built = createTaskGraphWithDependencyOverrides(
      input.graph,
      input.extraTargetDependencies,
      input.projectNames,
      input.targets,
      input.configuration,
      input.overrides,
      input.excludeTaskDependencies
    );
    return { result: JSON.stringify(built), warnings };
  } catch (e) {
    return { error: e.message, typeError: e instanceof TypeError, warnings };
  } finally {
    vi.unstubAllEnvs();
    warn.mockRestore();
  }
}

/** Where the two builders differ for an input, if they do */
function difference(input: ReturnType<typeof generate>): string | undefined {
  const js = run(input, false);
  const rust = run(input, true);
  // Rust reports a malformed graph in its own words, where JS throws a TypeError
  const [a, b] =
    'error' in js && js.typeError
      ? ['an error', 'error' in rust ? 'an error' : JSON.stringify(rust)]
      : [JSON.stringify(js), JSON.stringify(rust)];
  if (a === b) {
    return undefined;
  }
  let at = 0;
  while (a[at] === b[at]) at++;
  const from = Math.max(0, at - 150);
  return `at ${at}\nJS:   ${a.slice(from, at + 250)}\nRust: ${b.slice(from, at + 250)}`;
}

const NAME_CHARS = ['a', 'b', 'c', '.', '.', '-', '/', '+', '@', '!', ' '];
const PATTERN_CHARS = ['*', '*', 'a', 'b', '.', '-', '+', '@', '!', ' '];
// Rust leaves a pattern with any of these to minimatch
const MINIMATCH_ONLY_CHARS = ['?', '[', ']', '{', '}', '(', ')', '|', '/', '#'];

/** One project whose `root` target depends on the targets a pattern matches */
function generatePattern(seed: number): ReturnType<typeof generate> {
  const r = random(seed);
  const word = (chars: readonly string[], max: number) =>
    Array.from({ length: r.int(max + 1) }, () => r.pick(chars)).join('');
  const patternChars = r.chance(0.2)
    ? [...PATTERN_CHARS, ...MINIMATCH_ONLY_CHARS]
    : PATTERN_CHARS;
  const pattern = r.pick(patternChars) + word(patternChars, 4);
  const nameChars = r.chance(0.1) ? [...NAME_CHARS, '\\', '*'] : NAME_CHARS;
  const names = new Set([pattern.replace(/\*/g, () => word(nameChars, 2))]);
  for (let n = r.int(8); n > 0; n--) {
    names.add(
      r.chance(0.5)
        ? pattern.replace(/\*/g, () => word(nameChars, 2))
        : word(nameChars, 4)
    );
  }
  names.delete('');
  names.delete('root');
  const targets: Record<string, unknown> = {
    root: { executor: 'nx:noop', dependsOn: [{ target: pattern }] },
  };
  for (const name of names) {
    targets[name] = { executor: 'nx:noop' };
  }
  return {
    graph: {
      nodes: {
        app: { name: 'app', type: 'lib', data: { root: 'app', targets } },
      },
      dependencies: { app: [] },
    } as ProjectGraph,
    extraTargetDependencies: {},
    projectNames: ['app'],
    targets: ['root'],
    configuration: undefined,
    overrides: {},
    excludeTaskDependencies: false,
  };
}

describe('createTaskGraph in Rust', () => {
  it('builds what the JS builder builds for generated project graphs', () => {
    const different: string[] = [];
    for (let seed = 1; seed <= SEEDS && different.length < 5; seed++) {
      const found = difference(generate(seed));
      if (found) {
        different.push(`seed ${seed} ${found}`);
      }
    }
    expect(different).toEqual([]);
  });

  it('expands a target pattern as minimatch does', () => {
    const different: string[] = [];
    for (let seed = 1; seed <= PATTERN_SEEDS && different.length < 5; seed++) {
      const input = generatePattern(seed);
      const found = difference(input);
      if (found) {
        const targets = Object.keys(input.graph.nodes.app.data.targets);
        different.push(`seed ${seed} ${JSON.stringify(targets)} ${found}`);
      }
    }
    expect(different).toEqual([]);
  });
});
