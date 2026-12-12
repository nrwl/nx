// Type-checks the built declarations of the public packages in three
// workspaces: `typescript` at 6, at 7.1, and at 6 with 7.1 under an alias,
// checked with 7.1's compiler. Fails on errors TypeScript 6 doesn't report, on
// errors in the probe files, on errors without a file, and on other references
// to the `typescript` root.

import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const workspaceRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(join(workspaceRoot, 'package.json'));
const typescript6Dir = dirname(require.resolve('typescript/package.json'));
const typescript71Dir = dirname(
  require.resolve('@typescript/native/package.json')
);
const typesNodeDir = dirname(require.resolve('@types/node/package.json'));
const ts = require('typescript');

// The modules whose declarations may reference the `typescript` root: by what
// that root resolves to, they pick its own types before 7 and 7.1's from 7.1 on.
const typescriptTypesModule =
  'nx/dist/src/plugins/js/utils/typescript-types.d.ts';
const typescriptRootModules = new Set([
  typescriptTypesModule,
  'nx/dist/src/plugins/js/utils/classic-typescript.d.ts',
]);
// Packages built on TypeScript 6 by design, which install TypeScript 6 as
// their own dependency.
const classicTypescriptPackages = new Set(['@nx/angular-rspack-compiler']);
const anyProbeFile = 'any-probe.ts';
const callProbeFile = 'call-probe.ts';
// Calls consumers make with TypeScript 6's types. Declarations can type-check
// on 7.1 and still reject them.
const callProbe = `import type { Tree } from '@nx/devkit';
import {
  createTsModuleResolver,
  getTypescriptAst,
  type tsTypes,
} from '@nx/devkit/internal';
import { getNeededCompilerOptionOverrides } from '@nx/js/internal';

declare const tree: Tree;
getNeededCompilerOptionOverrides(tree, { target: 'esnext' }, 'tsconfig.json');
createTsModuleResolver({ paths: { '@a/*': ['a/*'] }, pathsBasePath: '..' });
const {
  canHaveModifiers,
  createSourceFile,
  factory,
  getModifiers,
  ScriptTarget,
  SyntaxKind,
} = getTypescriptAst();
factory.createPropertyAccessExpression(factory.createToken(SyntaxKind.ThisKeyword), 'field');
factory.createParameterDeclaration(undefined, undefined, 'value', undefined, factory.createToken(SyntaxKind.StringKeyword));
createSourceFile('a.ts', '', { languageVersion: ScriptTarget.Latest });
declare const node: tsTypes.Node;
if (canHaveModifiers(node)) {
  getModifiers(node);
  if (node.kind === SyntaxKind.ClassDeclaration) node.name;
}
`;
const isProbeError = (key) =>
  [anyProbeFile, callProbeFile].some((file) => key.startsWith(`${file}(`));

const packages = readPublicPackages();
const work = realpathSync(
  mkdtempSync(join(tmpdir(), 'typescript-consumer-check-'))
);
try {
  const classic = createConsumer('typescript-6', typescript6Dir);
  const api = createConsumer('typescript-7.1', typescript71Dir);
  const aliased = createConsumer(
    'typescript-6-with-7.1-alias',
    typescript6Dir,
    {
      '@typescript/native': typescript71Dir,
    }
  );

  const failures = [];
  const baseline = new Set();
  for (const [key, message] of typeCheck(classic, typescript6Dir, failures)) {
    if (isProbeError(key)) {
      failures.push(`${classic.name}: ${message}`);
    } else {
      baseline.add(key);
    }
  }
  for (const [consumer, tsDir] of [
    [api, typescript71Dir],
    // A workspace with both runs 7.1's compiler over TypeScript 6's API.
    [aliased, typescript71Dir],
  ]) {
    for (const [key, message] of typeCheck(consumer, tsDir, failures)) {
      if (!baseline.has(key)) {
        failures.push(`${consumer.name}: ${message}`);
      }
    }
  }
  failures.push(...findTypescriptRootReferences(classic));

  if (failures.length) {
    console.error(failures.join('\n'));
    console.error(
      `\n${failures.length} problem(s). Published declarations must type-check the same with TypeScript 6 and 7.1 as \`typescript\`. Take TypeScript types from nx's typescript-types module, and keep its types from resolving to \`any\`.`
    );
    process.exitCode = 1;
  } else {
    console.log(
      `Declarations of ${packages.length} packages type-check the same with TypeScript 6 and 7.1.`
    );
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

function readPublicPackages() {
  const result = [];
  const packagesDir = join(workspaceRoot, 'packages');
  for (const dir of readdirSync(packagesDir)) {
    const root = join(packagesDir, dir);
    const packageJsonPath = join(root, 'package.json');
    if (!existsSync(packageJsonPath)) continue;
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    if (packageJson.private) continue;
    if (!existsSync(join(root, 'dist'))) {
      throw new Error(
        `${packageJson.name} has no build output in ${root}/dist.`
      );
    }
    const declarations = listDeclarations(root, packageJson);
    const rootDeclaration = namedDeclaration(
      packageJson.exports?.['.'] ?? packageJson.types
    );
    if (
      rootDeclaration &&
      !declarations.some(
        (file) => file.split(sep).join('/') === rootDeclaration
      )
    ) {
      throw new Error(
        `${packageJson.name} has no ${rootDeclaration} in ${root}/dist.`
      );
    }
    result.push({ root, packageJson, declarations });
  }
  return result;
}

// The .d.ts files of `dist` that the current sources produce or the package's
// entry points name, such as ng-packagr's root declaration. A file left from an
// older build has no source and is skipped.
function listDeclarations(root, packageJson) {
  const named = new Set(
    [...Object.values(packageJson.exports ?? {}), packageJson.types]
      .map(namedDeclaration)
      .filter(Boolean)
  );
  const tsconfigPath = join(root, 'tsconfig.lib.json');
  const rootDir =
    (existsSync(tsconfigPath) &&
      ts.readConfigFile(tsconfigPath, ts.sys.readFile).config?.compilerOptions
        ?.rootDir) ||
    '.';
  const dist = join(root, 'dist');
  return readdirSync(dist, { recursive: true })
    .filter((file) => /\.d\.[cm]?ts$/.test(file))
    .filter((file) => {
      if (named.has(file.split(sep).join('/'))) return true;
      const [, base, kind] = /^(.*)\.d\.([cm]?)ts$/.exec(file);
      const source = join(root, rootDir, base);
      return [`.${kind}ts`, `.d.${kind}ts`, `.${kind}js`, '.tsx'].some(
        (extension) => existsSync(source + extension)
      );
    });
}

function createConsumer(name, tsDir, aliases = {}) {
  const dir = join(work, name);
  const nodeModules = join(dir, 'node_modules');
  mkdirSync(join(nodeModules, '@types'), { recursive: true });
  symlinkSync(tsDir, join(nodeModules, 'typescript'));
  symlinkSync(typesNodeDir, join(nodeModules, '@types/node'));
  for (const [alias, target] of Object.entries(aliases)) {
    mkdirSync(dirname(join(nodeModules, alias)), { recursive: true });
    symlinkSync(target, join(nodeModules, alias));
  }

  const imports = [];
  const files = ['index.ts', anyProbeFile, callProbeFile];
  for (const { root, packageJson, declarations } of packages) {
    // Copied, not linked, so `typescript` resolves from the consumer.
    const installDir = join(nodeModules, packageJson.name);
    mkdirSync(installDir, { recursive: true });
    cpSync(join(root, 'package.json'), join(installDir, 'package.json'));
    for (const file of declarations) {
      cpSync(join(root, 'dist', file), join(installDir, 'dist', file));
    }
    if (packageJson.dependencies?.typescript) {
      mkdirSync(join(installDir, 'node_modules'));
      symlinkSync(typescript6Dir, join(installDir, 'node_modules/typescript'));
    }
    for (const entry of listEntries(packageJson, declarations)) {
      if (entry.endsWith('.d.ts')) {
        files.push(join('node_modules', packageJson.name, entry));
      } else {
        imports.push(join(packageJson.name, entry).split(sep).join('/'));
      }
    }
  }

  writeFileSync(
    join(dir, 'index.ts'),
    imports
      .map((specifier, i) => `export * as m${i} from '${specifier}';\n`)
      .join('')
  );
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        module: 'nodenext',
        moduleResolution: 'nodenext',
        target: 'es2022',
        types: ['node'],
      },
      files,
    })
  );
  writeFileSync(join(dir, 'package.json'), '{ "private": true }\n');
  writeAnyProbe(dir);
  writeFileSync(join(dir, callProbeFile), callProbe);
  return { name, dir };
}

// Fails to compile when a type of the typescript-types module is `any`. Its
// `@ts-ignore` comments turn a type that doesn't resolve into `any`, which
// type-checks everywhere.
function writeAnyProbe(dir) {
  const declarations = readFileSync(
    join(dir, 'node_modules', typescriptTypesModule),
    'utf8'
  );
  // Unlike `0 extends 1 & T`, this also flags a type that doesn't resolve. It
  // passes `never`, which an alias uses for a TypeScript 6 node 7.1 lacks.
  const lines = [
    "import type * as t from 'nx/src/plugins/js/utils/typescript-types';",
    'type IsAny<T> = boolean extends (T extends never ? true : false) ? true : false;',
  ];
  for (const [, name, parameters] of declarations.matchAll(
    /^export (?:type|interface) (\w+)(?:<([^>]*)>)?/gm
  )) {
    const typeArguments = parameters
      ? `<${parameters
          .split(',')
          .map(() => 't.Node')
          .join(', ')}>`
      : '';
    lines.push(
      `export const ${name}: false = null as unknown as IsAny<t.${name}${typeArguments}>;`
    );
  }
  writeFileSync(join(dir, anyProbeFile), lines.join('\n') + '\n');
}

// Every `exports` subpath of the package, with each wildcard expanded to the
// declarations it matches. Ambient `.d.ts` subpaths come back as file paths.
function listEntries(packageJson, declarations) {
  const entries = new Set();
  const covered = new Set();
  for (const [subpath, target] of Object.entries(
    packageJson.exports ?? { '.': packageJson.types }
  )) {
    const path = resolveTarget(target);
    if (subpath === './package.json' || !path || /\.json$/.test(path)) continue;
    if (!subpath.includes('*')) {
      entries.add(subpath);
      continue;
    }
    const pattern = new RegExp(
      `^${escapeRegExp(path.replace(/^\.\//, ''))
        .replace(/\\\*/g, '(.+)')
        .replace(/\\\.([cm]?)js$/, '\\.d\\.$1ts')}$`
    );
    for (const file of declarations) {
      const match = pattern.exec(join('dist', file).split(sep).join('/'));
      if (!match || covered.has(file)) continue;
      covered.add(file);
      entries.add(
        subpath.endsWith('.d.ts')
          ? join('dist', file)
          : subpath.replace('*', match[1])
      );
    }
  }
  return [...entries].map((entry) => entry.replace(/^\.\/?/, ''));
}

// The path a consumer's types resolve to, following nested conditions.
function resolveTarget(target) {
  if (typeof target === 'string' || !target) return target;
  for (const condition of ['types', 'require', 'import', 'default']) {
    const path = resolveTarget(target[condition]);
    if (path) return path;
  }
  return undefined;
}

// The declaration in `dist` an entry point's types resolve to, relative to
// `dist`.
function namedDeclaration(target) {
  const path = resolveTarget(target);
  return /\.d\.[cm]?ts$/.test(path ?? '')
    ? path.replace(/^(\.\/)?dist\//, '')
    : undefined;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The errors tsc reports, keyed by file, position and code. An error without a
// file can stop tsc before it checks any file, so it fails the run, as does a
// failed run that reports no error this parses.
function typeCheck({ name, dir }, tsDir, failures) {
  const { output, status } = runTsc(tsDir, dir, ['--pretty', 'false']);
  const errors = new Map();
  let fileless = 0;
  for (const line of output.split('\n')) {
    const match = /^(?:(.+?\(\d+,\d+\)): )?error (TS\d+): /.exec(line);
    if (!match) continue;
    if (match[1]) {
      errors.set(`${match[1]} ${match[2]}`, line);
    } else {
      fileless++;
      failures.push(`${name}: ${line}`);
    }
  }
  if (status !== 0 && !errors.size && !fileless) {
    failures.push(
      `${name}: tsc exited with ${status} and no error this check parses:\n${output.trim()}`
    );
  }
  return errors;
}

// A failed run still prints what it found.
function runTsc(tsDir, dir, args) {
  try {
    const output = execFileSync(
      process.execPath,
      [join(tsDir, 'bin/tsc'), '-p', dir, ...args],
      { cwd: dir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }
    );
    return { output, status: 0 };
  } catch (error) {
    if (typeof error.stdout !== 'string' || !error.stdout) throw error;
    return { output: error.stdout, status: error.status };
  }
}

function findTypescriptRootReferences({ name, dir }) {
  const { output: listed, status } = runTsc(typescript6Dir, dir, [
    '--listFilesOnly',
  ]);
  // tsc lists paths with `/` on every platform.
  const nodeModules = join(dir, 'node_modules').split(sep).join('/') + '/';
  const problems = [];
  if (status !== 0) {
    const diagnostic = listed
      .split('\n')
      .filter((line) => line.trim() && !isAbsolute(line.trim()));
    problems.push(
      `${name}: tsc --listFilesOnly exited with ${status}, so some declarations were not scanned:\n${diagnostic.join('\n')}`
    );
  }
  let scanned = 0;
  for (const file of listed.split('\n').map((line) => line.trim())) {
    if (
      !file.startsWith(nodeModules) ||
      file.includes('/node_modules/typescript/')
    )
      continue;
    const path = file.slice(nodeModules.length);
    const packageName = path.startsWith('@')
      ? path.split('/', 2).join('/')
      : path.split('/', 1)[0];
    if (
      typescriptRootModules.has(path) ||
      packageName === '@types/node' ||
      classicTypescriptPackages.has(packageName)
    ) {
      continue;
    }
    scanned++;
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (
          /(?:from\s+|import\(\s*|require\(\s*)['"]typescript['"]|<reference\s+types=['"]typescript['"]/.test(
            line
          )
        ) {
          problems.push(
            `node_modules/${path}(${i + 1}): references the \`typescript\` root, which 7.1 resolves to a module without the TypeScript 6 API`
          );
        }
      });
  }
  if (!scanned) {
    problems.push(
      `${name}: tsc --listFilesOnly listed no declaration of the public packages, so none was scanned`
    );
  }
  return problems;
}
