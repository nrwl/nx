import { fileExists, readJsonFile } from '../../../utils/fileutils';
import { resolveFromWorkspace } from '../../../utils/installation-directory';
import { workspaceRoot } from '../../../utils/workspace-root';
import { existsSync } from 'fs';
import { dirname, isAbsolute, join, relative, resolve } from 'path';
import type * as ts from 'typescript';
import type { Node, SyntaxKind } from 'typescript';
import {
  getTypescriptBackend,
  unhandledTypescriptBackend,
  withHostedTypescriptApi,
  withTypescriptApi,
  type ApiCompilerOptions,
  type ApiTypescriptBackend,
  type TypescriptApi,
  type TypescriptApiFileSystem,
} from './typescript-backend';
import { resolveModuleNames } from './typescript-async-resolution';

const normalizedAppRoot = workspaceRoot.replace(/\\/g, '/');

/** @ts-ignore resolves only when `typescript` is >= 7.1 */
type ApiParsedCommandLine = import('typescript/sync').ParsedCommandLine;
/** @ts-ignore resolves only when `typescript` is >= 7.1 */
type ApiDiagnostic = import('typescript/sync').Diagnostic;
/** @ts-ignore resolves only when `typescript` is >= 7.1 */
type ApiModuleResolver = import('typescript/sync').ModuleResolver;

/**
 * Where a tsconfig read finds files instead of the disk, such as a generator's
 * `Tree`. A member left out uses the disk. Paths reach the members absolute or
 * relative to `getCurrentDirectory()`.
 */
export interface TsConfigHost extends TypescriptApiFileSystem {
  /**
   * Resolves relative paths, `tsConfigPath` included, and the paths read from
   * a relative `tsConfigPath` stay relative to it. Defaults to `process.cwd()`.
   */
  getCurrentDirectory?(): string;
}

export function isTypeScriptResolvable(): boolean {
  try {
    resolveFromWorkspace('typescript');
    return true;
  } catch {
    return false;
  }
}

/**
 * @param extendedConfigCache Shared across reads so each extended tsconfig is
 * parsed once. TypeScript 7.1 doesn't use it.
 */
export function readTsConfig(
  tsConfigPath: string,
  host?: TsConfigHost,
  extendedConfigCache?: Map<string, ts.ExtendedConfigCacheEntry>
): ts.ParsedCommandLine {
  return parseTsConfig(tsConfigPath, host, true, extendedConfigCache);
}

/**
 * Reads a tsconfig without scanning for its source files, for callers that
 * only need its options. `fileNames` can come back empty.
 *
 * @param extendedConfigCache Shared across reads so each extended tsconfig is
 * parsed once. TypeScript 7.1 doesn't use it.
 */
export function readTsConfigWithoutFiles(
  tsConfigPath: string,
  host?: TsConfigHost,
  extendedConfigCache?: Map<string, ts.ExtendedConfigCacheEntry>
): ts.ParsedCommandLine {
  return parseTsConfig(tsConfigPath, host, false, extendedConfigCache);
}

function parseTsConfig(
  tsConfigPath: string,
  host: TsConfigHost | undefined,
  scanFiles: boolean,
  extendedConfigCache: Map<string, ts.ExtendedConfigCacheEntry> | undefined
): ts.ParsedCommandLine {
  const backend = getTypescriptBackend();
  switch (backend.kind) {
    case 'classic': {
      const tsModule = backend.ts;
      const parseHost = toParseConfigHost(tsModule.sys, host, scanFiles);
      const readResult = tsModule.readConfigFile(
        tsConfigPath,
        parseHost.readFile
      );
      return tsModule.parseJsonConfigFileContent(
        readResult.config,
        parseHost,
        dirname(tsConfigPath),
        undefined,
        undefined,
        undefined,
        undefined,
        extendedConfigCache
      );
    }
    case 'api':
      return readTsConfigWithApi(backend, tsConfigPath, host, scanFiles);
    default:
      return unhandledTypescriptBackend(backend);
  }
}

function toParseConfigHost(
  sys: ts.System,
  host: TsConfigHost | undefined,
  scanFiles: boolean
): ts.ParseConfigHost & ts.System {
  if (!host) {
    return scanFiles ? sys : { ...sys, readDirectory: () => [] };
  }
  const cwd = host.getCurrentDirectory?.() ?? sys.getCurrentDirectory();
  // `sys` resolves a relative path against `process.cwd()`, so the disk reads
  // resolve it against `cwd` first.
  return {
    ...sys,
    getCurrentDirectory: () => cwd,
    readFile: (path) =>
      host.readFile ? host.readFile(path) : sys.readFile(resolve(cwd, path)),
    fileExists: (path) =>
      host.fileExists
        ? host.fileExists(path)
        : sys.fileExists(resolve(cwd, path)),
    directoryExists: (path) =>
      host.directoryExists
        ? host.directoryExists(path)
        : sys.directoryExists(resolve(cwd, path)),
    realpath: (path) => {
      const absolutePath = resolve(cwd, path);
      return sys.realpath?.(absolutePath) ?? absolutePath;
    },
    readDirectory: scanFiles
      ? (path, ...rest) =>
          isAbsolute(path)
            ? sys.readDirectory(path, ...rest)
            : // TypeScript keeps the files of a relative path relative.
              sys
                .readDirectory(resolve(cwd, path), ...rest)
                .map((file) => relative(cwd, file).replace(/\\/g, '/'))
      : () => [],
  };
}

export function readTsConfigOptions(tsConfigPath: string): ts.CompilerOptions {
  const { options } = readTsConfigWithoutFiles(tsConfigPath);

  return options;
}

let moduleResolver:
  | {
      resolve: TsModuleResolver;
      classic: boolean;
      options: ts.CompilerOptions;
    }
  | undefined;

function getModuleResolver(tsConfigPath: string) {
  if (!moduleResolver) {
    const options = readTsConfigOptions(tsConfigPath);
    moduleResolver = {
      resolve: createTsModuleResolver(options),
      classic: isClassicModuleResolution(options),
      options,
    };
  }
  return moduleResolver;
}

/**
 * Find a module based on its import
 *
 * @param importExpr Import used to resolve to a module
 * @param filePath
 * @param tsConfigPath
 */
export function resolveModuleByImport(
  importExpr: string,
  filePath: string,
  tsConfigPath: string
) {
  return toResolvedModule(
    getModuleResolver(tsConfigPath).resolve(importExpr, filePath)
  );
}

/**
 * Resolves each import as {@link resolveModuleByImport} does, on a TypeScript
 * 7.1 API server that answers them in parallel, and passes each result to
 * `onResolved` as it arrives. An import can get no result, such as when there
 * are too few to pay for starting the server or when it stops answering.
 * `filePath` must be absolute.
 */
export function resolveModulesByImport(
  backend: ApiTypescriptBackend,
  imports: readonly { importExpr: string; filePath: string }[],
  tsConfigPath: string,
  onResolved: (index: number, resolvedModule: string | undefined) => void
): Promise<void> {
  return resolveModuleNames(
    backend,
    toApiCompilerOptions(getModuleResolver(tsConfigPath).options),
    imports.map(({ importExpr, filePath }) => ({
      moduleName: importExpr,
      containingDirectory: dirname(filePath),
    })),
    (index, resolvedFileName) =>
      onResolved(index, toResolvedModule(resolvedFileName))
  );
}

function toResolvedModule(
  resolvedFileName: string | undefined
): string | undefined {
  return resolvedFileName
    ? resolvedFileName.replace(`${normalizedAppRoot}/`, '')
    : undefined;
}

/**
 * Whether {@link resolveModuleByImport} uses classic module resolution, which
 * looks for a non-relative import in every directory above the importing file.
 */
export function usesClassicModuleResolution(tsConfigPath: string): boolean {
  return getModuleResolver(tsConfigPath).classic;
}

function isClassicModuleResolution(options: ts.CompilerOptions): boolean {
  const backend = getTypescriptBackend();
  switch (backend.kind) {
    case 'classic': {
      // resolveModuleName picks the kind with this function, which TypeScript
      // leaves out of its types
      const { getEmitModuleResolutionKind } =
        backend.ts as typeof backend.ts & {
          getEmitModuleResolutionKind?: (
            options: ts.CompilerOptions
          ) => ts.ModuleResolutionKind;
        };
      const kind =
        options.moduleResolution ?? getEmitModuleResolutionKind?.(options);
      // Assume classic when TypeScript lacks the function, so callers share the
      // fewest results
      return (
        kind === undefined || kind === backend.ts.ModuleResolutionKind.Classic
      );
    }
    case 'api':
      // TypeScript 7.1 has no classic resolution
      return false;
    default:
      return unhandledTypescriptBackend(backend);
  }
}

type TsModuleResolver = (
  moduleName: string,
  containingFile: string
) => string | undefined;

/**
 * Creates a function that resolves module names the way TypeScript does with
 * `compilerOptions` and returns the resolved file name. TypeScript 7.1 removed
 * `baseUrl` and ignores it.
 */
export function createTsModuleResolver(
  compilerOptions: ts.CompilerOptions
): TsModuleResolver {
  const backend = getTypescriptBackend();
  switch (backend.kind) {
    case 'classic': {
      const tsModule = backend.ts;
      const host = tsModule.createCompilerHost(compilerOptions, true);
      const moduleResolutionCache = tsModule.createModuleResolutionCache(
        workspaceRoot,
        host.getCanonicalFileName
      );
      return (moduleName, containingFile) =>
        tsModule.resolveModuleName(
          moduleName,
          containingFile,
          compilerOptions,
          host,
          moduleResolutionCache
        ).resolvedModule?.resolvedFileName;
    }
    case 'api': {
      const options = toApiCompilerOptions(compilerOptions);
      let api: TypescriptApi | undefined;
      let resolver: ApiModuleResolver | undefined;
      return (moduleName, containingFile) =>
        withTypescriptApi(backend, (current) => {
          // The resolver lives in the API's server process, so a replaced
          // instance needs a new one.
          if (!resolver || current !== api) {
            api = current;
            resolver = current.createModuleResolver(options);
          }
          // The 7.1 resolver takes the containing directory, not a file.
          return resolver.resolveModuleName(moduleName, dirname(containingFile))
            .resolvedModule?.resolvedFileName;
        });
    }
    default:
      return unhandledTypescriptBackend(backend);
  }
}

// TypeScript 6 resolves a relative `pathsBasePath` against the working
// directory, the 7.1 server against the workspace root.
function toApiCompilerOptions(
  compilerOptions: ts.CompilerOptions
): ApiCompilerOptions {
  const { pathsBasePath } = compilerOptions;
  return {
    ...compilerOptions,
    pathsBasePath:
      typeof pathsBasePath === 'string'
        ? resolve(pathsBasePath)
        : pathsBasePath,
  } as unknown as ApiCompilerOptions;
}

/**
 * Parses tsconfig JSON as if read from a file in `configDirectory`, with its
 * `extends` chain applied. Enum-valued options come back as the workspace's
 * TypeScript numbers them.
 */
export function parseTsConfigContent(
  json: object,
  configDirectory: string,
  host?: TsConfigHost
): ts.ParsedCommandLine {
  const backend = getTypescriptBackend();
  switch (backend.kind) {
    case 'classic': {
      const tsModule = backend.ts;
      return tsModule.parseJsonConfigFileContent(
        json,
        toParseConfigHost(tsModule.sys, host, true),
        configDirectory
      );
    }
    case 'api': {
      const cwd = host?.getCurrentDirectory?.() ?? process.cwd();
      const parse = (api: TypescriptApi) =>
        api.parseJsonConfigFileContent(json, {
          configDirectory: resolve(cwd, configDirectory),
        });
      const parsed = host
        ? withHostedTypescriptApi(backend, host, true, parse)
        : withTypescriptApi(backend, parse);
      return toClassicParsedCommandLine(
        parsed,
        cwd,
        isAbsolute(configDirectory)
      );
    }
    default:
      return unhandledTypescriptBackend(backend);
  }
}

/**
 * Transpiles one module to JavaScript without type checking, as `ts.transpile`
 * does.
 */
export function transpileTypescript(
  input: string,
  compilerOptions: ts.CompilerOptions
): string {
  const backend = getTypescriptBackend();
  switch (backend.kind) {
    case 'classic':
      return backend.ts.transpile(input, compilerOptions);
    case 'api':
      return withTypescriptApi(
        backend,
        (api) =>
          api.transpileModule(input, {
            compilerOptions: compilerOptions as unknown as ApiCompilerOptions,
          }).outputText
      );
    default:
      return unhandledTypescriptBackend(backend);
  }
}

function readTsConfigWithApi(
  backend: ApiTypescriptBackend,
  tsConfigPath: string,
  host: TsConfigHost | undefined,
  scanFiles: boolean
): ts.ParsedCommandLine {
  const cwd = host?.getCurrentDirectory?.() ?? process.cwd();
  const absolutePath = resolve(cwd, tsConfigPath);
  // TypeScript 6 reads a tsconfig `readFile` can't read as an empty one; 7.1
  // throws.
  const readable = host?.readFile
    ? typeof host.readFile(absolutePath) === 'string'
    : fileExists(absolutePath);
  const parse = readable
    ? (api: TypescriptApi) => api.parseConfigFile(absolutePath)
    : (api: TypescriptApi) =>
        api.parseJsonConfigFileContent(
          {},
          { configDirectory: dirname(absolutePath) }
        );
  // Only the hosted instance can skip the source-file scan.
  const parsed =
    host || !scanFiles
      ? withHostedTypescriptApi(backend, host ?? {}, scanFiles, parse)
      : withTypescriptApi(backend, parse);
  return toClassicParsedCommandLine(parsed, cwd, isAbsolute(tsConfigPath));
}

function toClassicParsedCommandLine(
  parsed: ApiParsedCommandLine,
  cwd: string,
  keepAbsolutePaths: boolean
): ts.ParsedCommandLine {
  // TypeScript 6 keeps the paths read from a relative tsconfig path relative;
  // the 7.1 API makes them absolute.
  const toResultPath = keepAbsolutePaths
    ? (path: string) => path
    : (path: string) => relative(cwd, path).replace(/\\/g, '/') || '.';
  const options = { ...parsed.options } as unknown as ts.CompilerOptions;
  for (const key of PATH_OPTIONS) {
    if (typeof options[key] === 'string') {
      options[key] = toResultPath(options[key] as string);
    }
  }
  for (const key of PATH_LIST_OPTIONS) {
    options[key] = options[key]?.map(toResultPath);
  }

  // `module`, `moduleResolution`, `target` and `jsx` values match TypeScript
  // 6's where both have the member; `newLine` and `moduleDetection` differ.
  return {
    options,
    fileNames: parsed.fileNames.map(toResultPath),
    projectReferences: parsed.projectReferences?.map((reference) => ({
      ...reference,
      path: toResultPath(reference.path),
    })),
    typeAcquisition: parsed.typeAcquisition as ts.TypeAcquisition,
    compileOnSave: parsed.compileOnSave,
    raw: parsed.raw,
    errors: parsed.errors.map(toClassicDiagnostic),
  };
}

// The path-valued options the 7.1 API resolves to absolute paths.
const PATH_OPTIONS = [
  'baseUrl',
  'configFilePath',
  'declarationDir',
  'generateCpuProfile',
  'generateTrace',
  'outDir',
  'outFile',
  'pathsBasePath',
  'pprofDir',
  'project',
  'rootDir',
  'tsBuildInfoFile',
] as const;
const PATH_LIST_OPTIONS = ['rootDirs', 'typeRoots'] as const;

function toClassicDiagnostic(diagnostic: ApiDiagnostic): ts.Diagnostic {
  return {
    category: diagnostic.category as ts.DiagnosticCategory,
    code: diagnostic.code,
    file: undefined,
    start: diagnostic.pos,
    length: diagnostic.end - diagnostic.pos,
    messageText: diagnostic.messageChain?.length
      ? toClassicMessageChain(diagnostic)
      : diagnostic.text,
  };
}

function toClassicMessageChain(
  diagnostic: ApiDiagnostic
): ts.DiagnosticMessageChain {
  return {
    messageText: diagnostic.text,
    category: diagnostic.category as ts.DiagnosticCategory,
    code: diagnostic.code,
    next: diagnostic.messageChain?.map(toClassicMessageChain),
  };
}

export function getRootTsConfigFileName(): string | null {
  for (const tsConfigName of ['tsconfig.base.json', 'tsconfig.json']) {
    const tsConfigPath = join(workspaceRoot, tsConfigName);
    if (existsSync(tsConfigPath)) {
      return tsConfigName;
    }
  }

  return null;
}

export function getRootTsConfigPath(): string | null {
  const tsConfigFileName = getRootTsConfigFileName();

  return tsConfigFileName ? join(workspaceRoot, tsConfigFileName) : null;
}

const customConditionsCache = new Map<string, string[]>();

/**
 * The `customConditions` a tsconfig sets itself, or `null` when it extends
 * another config and only TypeScript can say what it inherits. Every nx
 * process that starts plugin workers asks for the root config's conditions, so
 * the common case must not load the TypeScript compiler.
 */
function readOwnCustomConditions(tsConfigPath: string): unknown[] | null {
  let tsConfig: { extends?: unknown; compilerOptions?: Record<string, any> };
  try {
    tsConfig = readJsonFile(tsConfigPath);
  } catch {
    return null;
  }
  if (!tsConfig || typeof tsConfig !== 'object' || 'extends' in tsConfig) {
    return null;
  }
  return tsConfig.compilerOptions?.customConditions ?? [];
}

export function getRootTsConfigCustomConditions(
  root: string = workspaceRoot
): string[] {
  if (customConditionsCache.has(root)) {
    return customConditionsCache.get(root)!;
  }

  let conditions: string[] = [];
  for (const name of ['tsconfig.base.json', 'tsconfig.json']) {
    const tsConfigPath = join(root, name);
    if (!existsSync(tsConfigPath)) {
      continue;
    }
    try {
      const customConditions =
        readOwnCustomConditions(tsConfigPath) ??
        readTsConfigOptions(tsConfigPath).customConditions;
      if (Array.isArray(customConditions)) {
        conditions = customConditions.filter(
          (c): c is string => typeof c === 'string'
        );
      }
    } catch {}
    break;
  }

  customConditionsCache.set(root, conditions);
  return conditions;
}

/**
 * Conditions list for `resolve.exports`: workspace `customConditions` plus
 * `development` as backward-compat for workspaces not yet migrated by
 * `migrate-development-custom-condition` (21.5).
 */
export function getRootTsConfigResolveExportsConditions(
  root: string = workspaceRoot
): string[] {
  const conditions = getRootTsConfigCustomConditions(root);
  return conditions.includes('development')
    ? conditions
    : [...conditions, 'development'];
}

/**
 * Node `--conditions <name>` CLI args for spawning a plugin worker or the daemon
 * with the plugin-resolution conditions active at startup. Mirrors the set Nx
 * uses to resolve the plugin entry (`getRootTsConfigResolveExportsConditions`)
 * so the entry and the plugin's transitive workspace imports resolve the same
 * way; Node's own resolver otherwise ignores TypeScript `customConditions` and a
 * source-loaded plugin's imports land on their unbuilt `dist`.
 */
export function getPluginResolveConditionNodeArgs(
  root: string = workspaceRoot
): string[] {
  return getRootTsConfigResolveExportsConditions(root).flatMap((c) => [
    '--conditions',
    c,
  ]);
}

export function findNodes(
  node: Node,
  kind: SyntaxKind | SyntaxKind[],
  max = Infinity
): Node[] {
  if (!node || max == 0) {
    return [];
  }

  const arr: Node[] = [];
  const hasMatch = Array.isArray(kind)
    ? kind.includes(node.kind)
    : node.kind === kind;
  if (hasMatch) {
    arr.push(node);
    max--;
  }
  if (max > 0) {
    for (const child of node.getChildren()) {
      findNodes(child, kind, max).forEach((node) => {
        if (max > 0) {
          arr.push(node);
        }
        max--;
      });

      if (max <= 0) {
        break;
      }
    }
  }

  return arr;
}
