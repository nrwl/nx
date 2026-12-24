// combineOptionsForExecutor's results for random input to nx's executor
// schemas, less annotations combineOptionsForExecutor never reads, and to a
// few made up to reach what those leave out, plus a case each just inside and
// outside the keywords TARGETED holds. schemas-corpus.json holds the
// schemas as normalizeExecutorSchema returns them, and generate(js, schemas)
// with the defaults; parity-corpora.spec.ts checks JS still gives those cases.
// After `nx build nx`: node gen-schemas-corpus.js > schemas-corpus.json. For a
// larger one: node gen-schemas-corpus.js COUNT SEED > big.json, then
// EXECUTOR_OPTIONS_CORPUS=$PWD/big.json cargo test -p nx --lib executor_options
const COUNT = 400;
const SEED = 1;

const SYNTHETIC = {
  'synthetic/positional': {
    properties: {
      name: {
        type: 'string',
        $default: { $source: 'argv', index: 0 },
        alias: 'n',
      },
      count: {
        type: 'number',
        $default: { $source: 'argv', index: 1 },
        minimum: 0,
        maximum: 10,
      },
      flag: {
        type: 'boolean',
        $default: { $source: 'argv', index: '2' },
        aliases: ['f', 'fl'],
      },
      project: { type: 'string', $default: { $source: 'projectName' } },
      directory: { type: 'string', format: 'path', visible: false },
      cwd: { type: 'string', $default: { $source: 'workingDirectory' } },
      args: { type: 'array', $default: { $source: 'unparsed' } },
      old: { type: 'string', 'x-deprecated': 'Use name instead.' },
      older: { type: 'boolean', 'x-deprecated': true },
      level: {
        type: 'integer',
        exclusiveMinimum: 0,
        exclusiveMaximum: 5,
        default: 3,
      },
      ratio: { type: 'number', multipleOf: 0.5, default: 1 },
      tag: {
        type: 'string',
        pattern: '^[a-z][-a-z0-9]*$',
        minLength: 2,
        maxLength: 8,
      },
      mode: { const: 'fast' },
      size: { type: ['string', 'number'] },
      maybe: { type: ['null', 'string'] },
      kind: { enum: ['a', 'b', 1, null] },
      ports: { type: 'array', items: { type: 'number' }, default: [4200] },
    },
    required: ['name'],
    additionalProperties: false,
  },
  'synthetic/composition': {
    definitions: {
      asset: {
        oneOf: [
          { type: 'string' },
          {
            type: 'object',
            properties: {
              glob: { type: 'string' },
              input: { type: 'string', default: '.' },
            },
            required: ['glob'],
            additionalProperties: false,
          },
        ],
      },
      replacement: {
        type: 'object',
        properties: { replace: { type: 'string' }, with: { type: 'string' } },
        required: ['replace', 'with'],
      },
    },
    properties: {
      assets: {
        type: 'array',
        items: { $ref: '#/definitions/asset' },
        minItems: 1,
        maxItems: 3,
      },
      replacements: {
        type: 'array',
        items: { $ref: '#/definitions/replacement' },
      },
      server: {
        type: 'object',
        properties: {
          port: { type: 'number', default: 4200 },
          host: { type: 'string', default: 'localhost' },
          tls: {
            type: 'object',
            properties: {
              cert: { type: 'string' },
              enabled: { type: 'boolean', default: false },
            },
          },
        },
        additionalProperties: { type: 'string' },
      },
      targets: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            weight: { type: 'number', default: 1 },
          },
        },
      },
      tuple: {
        type: 'array',
        items: [{ type: 'string' }, { type: 'number' }],
        additionalItems: false,
      },
      tupleMore: {
        type: 'array',
        items: [{ type: 'string' }],
        additionalItems: { type: 'boolean' },
      },
      watch: {
        anyOf: [
          { type: 'boolean' },
          { type: 'string', enum: ['poll', 'native'] },
        ],
      },
      label: {
        type: 'string',
        allOf: [{ minLength: 2 }, { pattern: '^\\w+$' }],
      },
      level: {
        type: 'number',
        oneOf: [{ minimum: 0 }, { maximum: 10 }],
      },
      missing: { type: 'array', items: { $ref: '#/definitions/missing' } },
      elsewhere: {
        type: 'array',
        items: { $ref: 'other.json#/definitions/asset' },
      },
      env: {
        type: 'object',
        patternProperties: { '^[A-Z_]+$': { type: 'string' } },
        additionalProperties: false,
      },
    },
    anyOf: [{ required: ['assets'] }, { required: ['replacements'] }],
  },
  'synthetic/open': {
    properties: {
      verbose: { type: 'boolean' },
      list: {
        type: 'array',
        items: { type: 'string', enum: ['x', 'y'] },
        default: ['x'],
      },
      options: { type: 'object', default: { a: 1 } },
      invalidDefault: { type: 'number', default: 'nope' },
      nested: {
        type: 'object',
        properties: {
          deeper: {
            type: 'object',
            properties: { leaf: { type: 'string', default: 'leaf' } },
            default: {},
          },
        },
      },
      a: { type: 'string' },
      b: { type: 'string' },
    },
    additionalProperties: true,
    oneOf: [{ required: ['a'] }, { required: ['b'] }],
  },
};

// A keyword a property, for the cases just inside and outside each in
// TARGETED_CASES, which the random ones rarely reach
const TARGETED = {
  properties: {
    atLeast: { type: 'number', minimum: 2, maximum: 5 },
    between: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 5 },
    tag: { type: 'string', minLength: 2, maxLength: 8 },
    mode: { const: 'fast' },
    watch: { anyOf: [{ type: 'boolean' }, { type: 'string', enum: ['poll'] }] },
    level: { type: 'number', oneOf: [{ minimum: 0 }, { maximum: 10 }] },
    pair: {
      type: 'array',
      items: [{ type: 'string' }],
      additionalItems: false,
    },
    space: { type: 'string', pattern: '^\\s$' },
    end: { type: 'string', pattern: 'a$' },
    numberFirst: { type: ['number', 'array'] },
    arrayFirst: { type: ['array', 'number'] },
    targets: {
      type: 'array',
      items: {
        type: 'object',
        properties: { weight: { type: 'number', default: 1 } },
      },
    },
  },
  patternProperties: { '^x-': { type: 'number' } },
  additionalProperties: false,
};

const SPACES = [
  '\uFEFF',
  '\u1680',
  '\u2000',
  '\u200A',
  '\u202F',
  '\u205F',
  '\u3000',
  '\r',
  '\u2029',
  '\u0085',
  'a',
];

// JSON has no Infinity, NaN or -0, which a result may hold
const tagNumbers = (_, v) =>
  typeof v === 'number' && (!Number.isFinite(v) || Object.is(v, -0))
    ? { $number: Object.is(v, -0) ? '-0' : String(v) }
    : v;

const TARGETED_CASES = [
  ...[1.9, 2, 5, 5.1].map((atLeast) => ({ options: { atLeast } })),
  ...[0, 0.1, 4.9, 5].map((between) => ({ options: { between } })),
  ...['a', 'ab', 'abcdefgh', 'abcdefghi'].map((tag) => ({ options: { tag } })),
  ...['fast', 'slow'].map((mode) => ({ options: { mode } })),
  ...[true, 'poll', 'nope', 1].map((watch) => ({ options: { watch } })),
  ...[5, 11, -1].map((level) => ({ options: { level } })),
  ...[['a'], ['a', 'b']].map((pair) => ({ options: { pair } })),
  ...SPACES.map((space) => ({ options: { space } })),
  ...['a', 'a\n', 'ba'].map((end) => ({ options: { end } })),
  ...['3', 'Infinity', '-Infinity', '-0', 'x'].map((numberFirst) => ({
    overrides: { numberFirst },
  })),
  { overrides: { arrayFirst: '3' } },
  { options: { targets: [{}, { weight: 2 }] } },
  ...[{ 'x-a': 1 }, { 'x-a': 'one' }, { 'y-a': 1 }].map((options) => ({
    options,
  })),
];

const ANNOTATIONS = new Set([
  'description',
  'title',
  'x-priority',
  'x-completion-type',
  'x-completion-glob',
  'x-prompt',
  'examples',
  'examplesFile',
  'presets',
  'hidden',
  'cli',
  '$schema',
  '$id',
]);

function strip(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return schema;
  }
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (ANNOTATIONS.has(k)) continue;
    const named = ['properties', 'definitions', 'patternProperties'];
    if (named.includes(k) && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = Object.fromEntries(
        Object.entries(v).map(([name, s]) => [name, strip(s)])
      );
    } else if (
      ['items', 'additionalProperties', 'additionalItems'].includes(k)
    ) {
      out[k] = Array.isArray(v) ? v.map(strip) : strip(v);
    } else if (['oneOf', 'anyOf', 'allOf'].includes(k) && Array.isArray(v)) {
      out[k] = v.map(strip);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** The schemas of the executors in the repo's executors.json files */
function readSchemas(root, normalizeExecutorSchema) {
  const fs = require('fs');
  const path = require('path');
  const schemas = {};
  const packages = fs.readdirSync(path.join(root, 'packages')).sort();
  for (const pkg of packages) {
    const file = path.join(root, 'packages', pkg, 'executors.json');
    if (!fs.existsSync(file)) continue;
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const e of Object.values({ ...json.executors, ...json.builders })) {
      if (!e.schema) continue;
      // Built packages point into dist; read the source it is copied from
      const at = path.join(path.dirname(file), e.schema);
      const source = [
        at.replace(/\/dist\/src\//, '/src/'),
        at.replace(/\/dist\//, '/src/'),
        at,
      ].find((p) => fs.existsSync(p));
      const name = path.relative(root, source).split(path.sep).join('/');
      schemas[name] ??= normalizeExecutorSchema(
        strip(JSON.parse(fs.readFileSync(source, 'utf8')))
      );
    }
  }
  for (const [name, schema] of Object.entries(SYNTHETIC)) {
    schemas[name] = normalizeExecutorSchema(structuredClone(schema));
  }
  schemas['targeted/keywords'] = normalizeExecutorSchema(
    structuredClone(TARGETED)
  );
  return schemas;
}

function generate(
  { combineOptionsForExecutor, logger },
  schemas,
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
  const clone = (v) =>
    v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  const strings = [
    '',
    'true',
    'false',
    'nottrue',
    'a,b',
    'x',
    'en-US',
    'src/main.ts',
    'style.scss',
    'a.mjs',
    'a:b',
    'a:b:c',
    '100x200',
    'a b',
    '.env',
    'ab-c1',
    'UPPER_CASE',
    'poll',
    'fast',
    'é',
    '"q"',
    'a\nb',
    '😀',
  ];
  const cliStrings = {
    boolean: ['true', 'false', 'nottrue', ''],
    number: [
      '3',
      ' 7 ',
      '0x1A',
      '1e3',
      'Infinity',
      'x',
      '',
      '2.5',
      '-4',
      '0b11',
    ],
    array: ['a,b', 'x', '', '1,2', 'true,x'],
  };
  const numbers = [
    0, 1, 2, -1, 0.5, 3.5, 4200, 1e21, 0.1, 5e-7, 10, 11, 123.456,
  ];
  const unknownKeys = [
    'foo',
    'verbose',
    'a-b',
    'Some-Thing',
    '1',
    'x-y-z',
    'watch',
    'FOO',
  ];

  function junk(depth) {
    const r = rand();
    if (r < 0.35) return pick(strings);
    if (r < 0.5) return pick(numbers);
    if (r < 0.65) return pick([true, false]);
    if (r < 0.72) return null;
    if (depth > 2) return pick(strings);
    if (r < 0.86)
      return Array.from({ length: Math.floor(rand() * 3) }, () =>
        junk(depth + 1)
      );
    const o = {};
    for (let i = Math.floor(rand() * 3); i > 0; i--) {
      o[pick(['a', 'b', 'FOO', '_', '1', 'glob'])] = junk(depth + 1);
    }
    return o;
  }

  function resolve(s, defs) {
    if (s && typeof s.$ref === 'string') {
      return defs?.[s.$ref.split('#/definitions/')[1]] ?? s;
    }
    return s;
  }

  function valueFor(s, defs, depth, cli) {
    s = resolve(s, defs);
    if (
      !s ||
      typeof s !== 'object' ||
      Array.isArray(s) ||
      depth > 3 ||
      rand() < 0.07
    ) {
      return junk(depth);
    }
    const type = Array.isArray(s.type) ? pick(s.type) : s.type;
    if (cli && rand() < 0.5) {
      return pick(cliStrings[type === 'integer' ? 'number' : type] ?? strings);
    }
    if (s.const !== undefined && rand() < 0.7) return s.const;
    if (Array.isArray(s.enum) && rand() < 0.75) return pick(s.enum);
    const rules = s.oneOf ?? s.anyOf ?? s.allOf;
    if (Array.isArray(rules) && rules.length) {
      return valueFor(
        { type: s.type, ...resolve(pick(rules), defs) },
        defs,
        depth,
        cli
      );
    }
    switch (type) {
      case 'boolean':
        return pick([true, false]);
      case 'string':
        return pick(strings);
      case 'number':
      case 'integer':
        return pick(numbers);
      case 'null':
        return null;
      case 'array':
        return Array.from({ length: Math.floor(rand() * 4) }, (_, i) =>
          valueFor(
            Array.isArray(s.items) ? s.items[i] : s.items,
            defs,
            depth + 1,
            false
          )
        );
      case 'object':
        return objectFor(s, defs, depth + 1);
      default:
        return junk(depth);
    }
  }

  function objectFor(s, defs, depth) {
    const o = {};
    const props =
      s.properties && typeof s.properties === 'object' ? s.properties : {};
    const names = Object.keys(props);
    for (const r of Array.isArray(s.required) ? s.required : []) {
      if (rand() < 0.85) o[r] = valueFor(props[r], defs, depth, false);
    }
    for (
      let i = Math.floor(rand() * Math.min(4, names.length + 1));
      i > 0;
      i--
    ) {
      const k = pick(names);
      o[k] = valueFor(props[k], defs, depth, false);
    }
    if (rand() < 0.12) o[pick(unknownKeys)] = junk(depth);
    return o;
  }

  function topKeys(schema) {
    const keys = { props: [], aliases: [], kebab: [] };
    for (const [name, s] of Object.entries(schema.properties)) {
      keys.props.push([name, s]);
      for (const alias of [
        s?.alias,
        ...(Array.isArray(s?.aliases) ? s.aliases : []),
      ]) {
        if (typeof alias === 'string') keys.aliases.push([alias, s]);
      }
      const kebab = name.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
      if (kebab !== name) keys.kebab.push([kebab, s]);
    }
    return keys;
  }

  function options(schema, keys, n, cli) {
    const o = {};
    for (let i = 0; i < n; i++) {
      const r = rand();
      const [key, s] =
        r < 0.07 || !keys.props.length
          ? [pick(unknownKeys), undefined]
          : r < 0.2 && keys.aliases.length
            ? pick(keys.aliases)
            : r < 0.33 && cli && keys.kebab.length
              ? pick(keys.kebab)
              : pick(keys.props);
      o[key] =
        s === undefined ? junk(0) : valueFor(s, schema.definitions, 0, cli);
    }
    return o;
  }

  // The schema's required keys, and those of one of its alternatives
  function required(schema) {
    const keys = Array.isArray(schema.required) ? [...schema.required] : [];
    const alternatives = schema.anyOf ?? schema.oneOf;
    if (Array.isArray(alternatives) && alternatives.length && rand() < 0.85) {
      const chosen = pick(alternatives);
      if (Array.isArray(chosen?.required)) keys.push(...chosen.required);
    }
    return keys;
  }

  function run(name, input, projectName, relativeCwd, verbose) {
    const schema = schemas[name];
    const seen = clone(input);
    const warnings = [];
    const warn = logger.warn;
    logger.warn = (...v) => warnings.push(v.join(' '));
    let expected;
    try {
      const r = combineOptionsForExecutor(
        clone(seen.overrides),
        clone(seen.configuration),
        {
          options: clone(seen.options),
          configurations: clone(seen.configurations),
        },
        clone(schema),
        projectName,
        relativeCwd,
        verbose
      );
      expected = { ok: JSON.stringify(r, tagNumbers) };
    } catch (e) {
      expected = { error: e.message };
    } finally {
      logger.warn = warn;
    }
    return {
      schema: name,
      input: seen,
      projectName,
      relativeCwd,
      verbose,
      ...expected,
      warnings,
    };
  }

  const names = Object.keys(schemas);
  const synthetic = names.filter((n) => n.startsWith('synthetic/'));
  const real = names.filter(
    (n) => !n.startsWith('synthetic/') && !n.startsWith('targeted/')
  );
  const cases = [];
  for (let i = 0; i < count; i++) {
    const name = rand() < 0.35 ? pick(synthetic) : pick(real);
    const schema = schemas[name];
    const keys = topKeys(schema);
    const input = {
      overrides: options(schema, keys, Math.floor(rand() * 4), true),
    };
    if (rand() < 0.3)
      input.overrides._ = pick([[], ['a'], ['a', 'b'], ['1', '2', 'true']]);
    if (rand() < 0.3) {
      input.overrides.__overrides_unparsed__ = pick([
        [],
        ['--x=1'],
        ['a', '--b'],
      ]);
    }
    if (rand() < 0.85) {
      input.options = options(schema, keys, Math.floor(rand() * 4), false);
      for (const r of required(schema)) {
        if (rand() < 0.9) {
          input.options[r] = valueFor(
            schema.properties[r],
            schema.definitions,
            0,
            false
          );
        }
      }
    }
    if (rand() < 0.5) {
      input.configuration = pick(['prod', 'dev', 'missing', '']);
    }
    if (rand() < 0.5) {
      input.configurations = {
        prod: options(schema, keys, Math.floor(rand() * 3), false),
        dev: rand() < 0.3 ? null : options(schema, keys, 1, false),
        '': options(schema, keys, 1, false),
      };
    }
    const projectName = pick(['proj', 'proj', null]);
    const relativeCwd = pick(['', 'apps/a', 'libs\\b\\c', null]);
    const verbose = rand() < 0.2;
    cases.push(run(name, input, projectName, relativeCwd, verbose));
  }
  for (const { overrides = {}, options } of TARGETED_CASES) {
    const input = options ? { overrides, options } : { overrides };
    cases.push(run('targeted/keywords', input, 'proj', '', false));
  }
  return cases;
}

module.exports = { generate };

if (require.main === module) {
  const path = require('path');
  const nx = path.resolve(__dirname, '../../../../..');
  const { combineOptionsForExecutor } = require(
    `${nx}/dist/src/utils/params.js`
  );
  const { normalizeExecutorSchema } = require(
    `${nx}/dist/src/command-line/run/executor-utils.js`
  );
  const { logger } = require(`${nx}/dist/src/utils/logger.js`);
  const schemas = readSchemas(
    path.resolve(nx, '../..'),
    normalizeExecutorSchema
  );
  const [count, seed] = process.argv.slice(2).map(Number);
  const cases = generate(
    { combineOptionsForExecutor, logger },
    schemas,
    count,
    seed
  );
  // A schema or case a line, so a regenerated corpus diffs case by case
  const entries = Object.entries(schemas).map(
    ([name, schema]) => `${JSON.stringify(name)}:${JSON.stringify(schema)}`
  );
  process.stdout.write(
    `{"schemas":{\n${entries.join(',\n')}\n},"cases":[\n${cases
      .map((c) => JSON.stringify(c))
      .join(',\n')}\n]}\n`
  );
  const ok = cases.filter((c) => c.ok).length;
  const warned = cases.filter((c) => c.warnings.length).length;
  process.stderr.write(
    `${cases.length} cases, ${ok} ok, ${cases.length - ok} errors, ${warned} warn\n`
  );
}
