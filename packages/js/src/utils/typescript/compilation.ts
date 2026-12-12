import { joinPathFragments, logger } from '@nx/devkit';
import {
  getTypescriptBackend,
  killChildOnHostExit,
  killProcessTreeGraceful,
  requireClassicTypescript,
  unhandledTypescriptBackend,
  type ApiTypes,
  type ApiTypescriptBackend,
  type IfClassicTypescript,
  type tsTypes,
} from '@nx/devkit/internal';
import { spawn, spawnSync } from 'child_process';
import { rmSync } from 'fs';
import { EOL } from 'os';
import type * as ts from 'typescript';
import {
  getTscCliPath,
  parseTscWatchStatus,
  stripTscErrorSummary,
} from './tsc-cli';
import { readTsConfig } from './ts-config';
import type { ClassicTypescriptOnly } from './types';

export interface TypeScriptCompilationOptions {
  outputPath: string;
  projectName: string;
  projectRoot: string;
  tsConfig: string;
  deleteOutputPath?: boolean;
  rootDir?: string;
  watch?: boolean;
  getCustomTransformers?: IfClassicTypescript<
    (program: tsTypes.Program) => tsTypes.CustomTransformers,
    ClassicTypescriptOnly<'getCustomTransformers needs TypeScript 6 installed as typescript'>
  >;
}

interface NormalizedTypeScriptCompilationOptions extends TypeScriptCompilationOptions {
  rootDir: string;
}

export interface TypescriptWatchChangeEvent {
  diagnostic: tsTypes.Diagnostic;
  newLine: string;
  options: tsTypes.CompilerOptions;
  errorCount: number;
}

export function compileTypeScript(options: TypeScriptCompilationOptions): {
  success: boolean;
} {
  const normalizedOptions = normalizeOptions(options);
  const tsConfig = getNormalizedTsConfig(normalizedOptions);
  const backend = getCompilationBackend(normalizedOptions);

  if (normalizedOptions.deleteOutputPath) {
    rmSync(normalizedOptions.outputPath, { recursive: true, force: true });
  }

  switch (backend.kind) {
    case 'classic':
      return createProgram(backend.ts, tsConfig, normalizedOptions);
    case 'api':
      return compileWithTscCli(backend, tsConfig, normalizedOptions);
    default:
      return unhandledTypescriptBackend(backend);
  }
}

export function compileTypeScriptWatcher(
  options: TypeScriptCompilationOptions,
  callback: (
    diagnostic: tsTypes.Diagnostic,
    newLine: string,
    options: tsTypes.CompilerOptions,
    errorCount?: number
  ) => void | Promise<void>,
  onError: (error: Error) => void
): { close(): void } {
  const normalizedOptions = normalizeOptions(options);
  const tsConfig = getNormalizedTsConfig(normalizedOptions);
  const backend = getCompilationBackend(normalizedOptions);

  if (normalizedOptions.deleteOutputPath) {
    rmSync(normalizedOptions.outputPath, { recursive: true, force: true });
  }

  switch (backend.kind) {
    case 'classic':
      return watchWithClassicProgram(backend.ts, tsConfig, options, callback);
    case 'api':
      return watchWithTscCli(
        backend,
        tsConfig,
        normalizedOptions,
        callback,
        onError
      );
    default:
      return unhandledTypescriptBackend(backend);
  }
}

function watchWithClassicProgram(
  tsModule: typeof ts,
  tsConfig: ts.ParsedCommandLine,
  options: TypeScriptCompilationOptions,
  callback: Parameters<typeof compileTypeScriptWatcher>[1]
) {
  const host = tsModule.createWatchCompilerHost(
    tsConfig.fileNames,
    tsConfig.options,
    tsModule.sys
  );

  const originalAfterProgramCreate = host.afterProgramCreate;
  host.afterProgramCreate = (builderProgram) => {
    const originalProgramEmit = builderProgram.emit;
    builderProgram.emit = (
      targetSourceFile,
      writeFile,
      cancellationToken,
      emitOnlyDtsFiles,
      customTransformers
    ) => {
      const consumerCustomTransformers = options.getCustomTransformers?.(
        builderProgram.getProgram()
      );

      const mergedCustomTransformers = mergeCustomTransformers(
        customTransformers,
        consumerCustomTransformers
      );

      return originalProgramEmit(
        targetSourceFile,
        writeFile,
        cancellationToken,
        emitOnlyDtsFiles,
        mergedCustomTransformers
      );
    };

    if (originalAfterProgramCreate) originalAfterProgramCreate(builderProgram);
  };

  const originalOnWatchStatusChange = host.onWatchStatusChange;
  host.onWatchStatusChange = async (a, b, c, d) => {
    originalOnWatchStatusChange?.(a, b, c, d);
    await callback?.(a, b, c, d);
  };

  return tsModule.createWatchProgram(host);
}

function mergeCustomTransformers(
  originalCustomTransformers: tsTypes.CustomTransformers | undefined,
  consumerCustomTransformers: tsTypes.CustomTransformers | undefined
): tsTypes.CustomTransformers | undefined {
  if (!consumerCustomTransformers) return originalCustomTransformers;

  const mergedCustomTransformers: tsTypes.CustomTransformers = {};
  if (consumerCustomTransformers.before) {
    mergedCustomTransformers.before = originalCustomTransformers?.before
      ? [
          ...originalCustomTransformers.before,
          ...consumerCustomTransformers.before,
        ]
      : consumerCustomTransformers.before;
  }

  if (consumerCustomTransformers.after) {
    mergedCustomTransformers.after = originalCustomTransformers?.after
      ? [
          ...originalCustomTransformers.after,
          ...consumerCustomTransformers.after,
        ]
      : consumerCustomTransformers.after;
  }

  if (consumerCustomTransformers.afterDeclarations) {
    mergedCustomTransformers.afterDeclarations =
      originalCustomTransformers?.afterDeclarations
        ? [
            ...originalCustomTransformers.afterDeclarations,
            ...consumerCustomTransformers.afterDeclarations,
          ]
        : consumerCustomTransformers.afterDeclarations;
  }

  return mergedCustomTransformers;
}

function getNormalizedTsConfig(options: TypeScriptCompilationOptions) {
  const tsConfig = readTsConfig(options.tsConfig);
  tsConfig.options.outDir = options.outputPath;
  tsConfig.options.noEmitOnError = true;
  tsConfig.options.rootDir = options.rootDir;
  if (tsConfig.options.incremental && !tsConfig.options.tsBuildInfoFile) {
    tsConfig.options.tsBuildInfoFile = joinPathFragments(
      options.outputPath,
      'tsconfig.tsbuildinfo'
    );
  }
  return tsConfig;
}

function createProgram(
  tsModule: typeof ts,
  tsconfig: ts.ParsedCommandLine,
  { projectName, getCustomTransformers }: TypeScriptCompilationOptions
): { success: boolean } {
  const host = tsModule.createCompilerHost(tsconfig.options);
  const program = tsModule.createProgram({
    rootNames: tsconfig.fileNames,
    options: tsconfig.options,
    host,
  });
  logger.info(`Compiling TypeScript files for project "${projectName}"...`);
  const results = program.emit(
    undefined,
    undefined,
    undefined,
    undefined,
    getCustomTransformers?.(program)
  );
  if (results.emitSkipped) {
    const diagnostics = tsModule.formatDiagnosticsWithColorAndContext(
      results.diagnostics,
      {
        getCurrentDirectory: () => tsModule.sys.getCurrentDirectory(),
        getNewLine: () => tsModule.sys.newLine,
        getCanonicalFileName: (name) => name,
      }
    );
    logger.error(diagnostics);
    return { success: false };
  } else {
    logger.info(
      `Done compiling TypeScript files for project "${projectName}".`
    );
    return { success: true };
  }
}

// TypeScript 7.1 has no compiler API for custom transformers.
function getCompilationBackend({
  projectName,
  getCustomTransformers,
}: TypeScriptCompilationOptions) {
  if (getCustomTransformers) {
    requireClassicTypescript(
      `Compiling project "${projectName}" with custom TypeScript transformers`
    );
  }
  return getTypescriptBackend();
}

function compileWithTscCli(
  backend: ApiTypescriptBackend,
  tsConfig: ts.ParsedCommandLine,
  options: NormalizedTypeScriptCompilationOptions
): { success: boolean } {
  const { projectName } = options;
  logger.info(`Compiling TypeScript files for project "${projectName}"...`);
  const result = spawnSync(
    process.execPath,
    [
      getTscCliPath(backend),
      ...getTscCliArgs(options, tsConfig.options),
      '--pretty',
    ],
    {
      encoding: 'utf8',
      maxBuffer: Infinity,
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
    }
  );
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    logger.error(stripTscErrorSummary(result.stdout));
    return { success: false };
  }
  logger.info(`Done compiling TypeScript files for project "${projectName}".`);
  return { success: true };
}

function watchWithTscCli(
  backend: ApiTypescriptBackend,
  tsConfig: ts.ParsedCommandLine,
  options: NormalizedTypeScriptCompilationOptions,
  callback: Parameters<typeof compileTypeScriptWatcher>[1],
  onError: (error: Error) => void
): { close(): void } {
  const args = [
    getTscCliPath(backend),
    ...getTscCliArgs(options, tsConfig.options),
    '--watch',
    // TypeScript 6's watch host prints plain text whatever `pretty` is set to.
    '--pretty',
    'false',
  ];
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  killChildOnHostExit(child);
  let closed = false;
  child.on('error', onError);
  child.on('exit', (code, signal) => {
    // `tsc` exits with 0 on SIGINT and SIGTERM, as when the task is stopped.
    if (!closed && code !== 0) {
      onError(
        new Error(
          `The TypeScript compiler stopped watching (${signal ?? `exit code ${code}`}).`
        )
      );
    }
    closed = true;
  });

  let partialLine = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    process.stdout.write(chunk);
    const lines = (partialLine + chunk).split('\n');
    partialLine = lines.pop() ?? '';
    for (const line of lines) {
      const status = parseTscWatchStatus(line);
      if (status) {
        const diagnostic: ApiTypes['Diagnostic'] = {
          category: backend.sync.DiagnosticCategory.Message,
          code: status.code,
          file: undefined,
          start: undefined,
          length: undefined,
          messageText: status.text,
        };
        void callback(
          diagnostic as tsTypes.Diagnostic,
          EOL,
          tsConfig.options,
          status.errorCount
        );
      }
    }
  });

  return {
    close() {
      if (closed || !child.pid) return;
      closed = true;
      // On Windows and where Node lacks `process.execve`, `tsc` runs the compiler
      // as its own child.
      killProcessTreeGraceful(child.pid).catch(() => {});
    },
  };
}

// `getNormalizedTsConfig`'s overrides as `tsc` flags. The status lines and
// summary parsed from the output are English only.
function getTscCliArgs(
  { tsConfig, outputPath, rootDir }: NormalizedTypeScriptCompilationOptions,
  { tsBuildInfoFile }: ts.CompilerOptions
): string[] {
  return [
    '-p',
    tsConfig,
    '--outDir',
    outputPath,
    '--rootDir',
    rootDir,
    '--noEmitOnError',
    ...(tsBuildInfoFile ? ['--tsBuildInfoFile', tsBuildInfoFile] : []),
    '--locale',
    'en',
  ];
}

function normalizeOptions(
  options: TypeScriptCompilationOptions
): NormalizedTypeScriptCompilationOptions {
  return {
    ...options,
    deleteOutputPath: options.deleteOutputPath ?? true,
    rootDir: options.rootDir ?? options.projectRoot,
  };
}
