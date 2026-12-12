import { logger } from '@nx/devkit/utils';
import { getTypescriptBackend } from '@nx/devkit/internals/js';
import { killProcessTreeGraceful } from '@nx/devkit/internals/executors';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { spawn, type SpawnOptions } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { dirname, join, relative } from 'path';
import type { NormalizedExecutorOptions } from '../schema';
import { compileTypeScriptFiles } from './compile-typescript-files';
import { compileTypeScript, compileTypeScriptWatcher } from './compilation';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    // A process group per compiler lets `afterEach` kill one that outlived the
    // `tsc` launcher.
    spawn: vi.fn((command: string, args: string[], options: SpawnOptions) =>
      actual.spawn(command, args, { ...options, detached: true })
    ),
  };
});

// Real installs: the repo's `typescript` is TS 6, and 7.1 is aliased.
const typescriptInstalls = [
  ['classic', dirname(require.resolve('typescript/package.json'))],
  ['api', dirname(require.resolve('@typescript/native/package.json'))],
] as const;

describe.each(typescriptInstalls)(
  'compileTypeScript with the %s TypeScript backend',
  (backendKind, typescriptDir) => {
    let fs: TempFs;
    let workspaceRoot: string;
    let projectRoot: string;
    let outputPath: string;
    let tsConfig: string;

    beforeEach(async () => {
      fs = new TempFs('nx-compile-typescript-test');
      workspaceRoot = fs.tempDir;
      projectRoot = join(workspaceRoot, 'libs/a');
      outputPath = join(workspaceRoot, 'dist/libs/a');
      tsConfig = join(projectRoot, 'tsconfig.lib.json');
      fs.createDirSync('node_modules');
      symlinkSync(
        typescriptDir,
        join(workspaceRoot, 'node_modules/typescript'),
        'dir'
      );
      await fs.createFiles({
        'libs/a/tsconfig.lib.json': JSON.stringify({
          compilerOptions: {
            target: 'es2022',
            module: 'esnext',
            moduleResolution: 'bundler',
            declaration: true,
            skipLibCheck: true,
          },
          include: ['src/**/*.ts'],
        }),
        'libs/a/src/index.ts': `export const value: number = 1;`,
      });
      vi.spyOn(logger, 'info').mockImplementation(() => {});
      vi.spyOn(logger, 'error').mockImplementation(() => {});
      expect(getTypescriptBackend().kind).toBe(backendKind);
    });

    afterEach(() => {
      for (const { value: child } of vi.mocked(spawn).mock.results) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // The whole group already exited.
        }
      }
      vi.mocked(spawn).mockClear();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      fs.cleanup();
    });

    function compile(overrides = {}) {
      return compileTypeScript({
        outputPath,
        projectName: 'a',
        projectRoot,
        rootDir: projectRoot,
        tsConfig,
        ...overrides,
      });
    }

    function watch() {
      vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      return compileTypeScriptFiles(
        {
          watch: true,
          mainOutputPath: join(outputPath, 'src/index.js'),
        } as NormalizedExecutorOptions,
        {
          outputPath,
          projectName: 'a',
          projectRoot,
          rootDir: projectRoot,
          tsConfig,
        },
        () => {}
      );
    }

    it('should emit into the output path relative to the rootDir', () => {
      expect(compile()).toEqual({ success: true });

      expect(readFileSync(join(outputPath, 'src/index.js'), 'utf-8')).toMatch(
        'export const value = 1;'
      );
      expect(existsSync(join(outputPath, 'src/index.d.ts'))).toBe(true);
      expect(logger.info).toHaveBeenLastCalledWith(
        'Done compiling TypeScript files for project "a".'
      );
    });

    it('should log the errors and emit nothing when there are type errors', () => {
      writeFileSync(
        join(projectRoot, 'src/index.ts'),
        [
          `export const value: number = 'one';`,
          `export const other: string = 2;`,
        ].join('\n')
      );

      expect(compile()).toEqual({ success: false });

      expect(existsSync(outputPath)).toBe(false);
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(
        stripVTControlCharacters(
          String(vi.mocked(logger.error).mock.calls[0][0])
        )
          .replaceAll(
            relative(process.cwd(), join(projectRoot, 'src/index.ts')),
            '<index.ts>'
          )
          .replaceAll('\r\n', '\n')
          // `tsc` adds a blank line after each diagnostic.
          .replace(/\n\n+/g, '\n')
      ).toMatchInlineSnapshot(`
        "<index.ts>:1:14 - error TS2322: Type 'string' is not assignable to type 'number'.
        1 export const value: number = 'one';
                       ~~~~~
        <index.ts>:2:14 - error TS2322: Type 'number' is not assignable to type 'string'.
        2 export const other: string = 2;
                       ~~~~~
        "
      `);
    });

    it('should write the build info of an incremental build into the output path', () => {
      writeFileSync(
        tsConfig,
        JSON.stringify({
          compilerOptions: {
            target: 'es2022',
            module: 'esnext',
            moduleResolution: 'bundler',
            incremental: true,
          },
          include: ['src/**/*.ts'],
        })
      );

      expect(compile()).toEqual({ success: true });

      expect(existsSync(join(outputPath, 'tsconfig.tsbuildinfo'))).toBe(true);
    });

    it.runIf(backendKind === 'api')(
      'should fail before deleting the output path when custom transformers are given',
      () => {
        fs.createFileSync('dist/libs/a/previous.js', '');

        expect(() =>
          compile({ getCustomTransformers: () => ({ before: [] }) })
        ).toThrow(
          'Compiling project "a" with custom TypeScript transformers needs the TypeScript 6 API'
        );
        expect(existsSync(join(outputPath, 'previous.js'))).toBe(true);
      }
    );

    it('should report watch statuses in plain text and rebuild when a file changes', async () => {
      // TypeScript 6's watch output ignores `pretty`.
      const config = JSON.parse(readFileSync(tsConfig, 'utf-8'));
      config.compilerOptions.pretty = true;
      writeFileSync(tsConfig, JSON.stringify(config));
      writeFileSync(
        join(projectRoot, 'src/index.ts'),
        `export const value: number = 'one';`
      );
      const statuses: [number, unknown, number | undefined][] = [];
      const write = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);
      let watcher: { close(): void } | undefined;
      try {
        watcher = compileTypeScriptWatcher(
          {
            outputPath,
            projectName: 'a',
            projectRoot,
            rootDir: projectRoot,
            tsConfig,
          },
          (diagnostic, _newLine, _options, errorCount) => {
            statuses.push([
              diagnostic.code,
              diagnostic.messageText,
              errorCount,
            ]);
          },
          (error) => {
            throw error;
          }
        );
        await vi.waitFor(
          () => expect(statuses.length).toBeGreaterThanOrEqual(2),
          { timeout: 10_000, interval: 50 }
        );

        // On macOS, fs.watch misses a change made right after it starts.
        await new Promise((resolve) => setTimeout(resolve, 500));
        writeFileSync(
          join(projectRoot, 'src/index.ts'),
          `export const value = 1;`
        );
        await vi.waitFor(() => expect(statuses.at(-1)?.[0]).toBe(6194), {
          timeout: 10_000,
          interval: 50,
        });
      } finally {
        watcher?.close();
      }

      // Under load, `tsc` can rebuild once more before the change.
      expect(statuses.slice(0, 2)).toEqual([
        [6031, 'Starting compilation in watch mode...', undefined],
        [6193, 'Found 1 error. Watching for file changes.', 1],
      ]);
      expect(statuses.slice(-2)).toEqual([
        [
          6032,
          'File change detected. Starting incremental compilation...',
          undefined,
        ],
        [6194, 'Found 0 errors. Watching for file changes.', 0],
      ]);
      expect(
        write.mock.calls.map(([chunk]) => String(chunk)).join('')
      ).toContain(' - Starting compilation in watch mode...');
      expect(readFileSync(join(outputPath, 'src/index.js'), 'utf-8')).toMatch(
        'export const value = 1;'
      );
    });

    it('should report a build with one error as failed and the fixed build as successful in watch mode', async () => {
      writeFileSync(
        join(projectRoot, 'src/index.ts'),
        `export const value: number = 'one';`
      );
      const compilation = watch();
      const results: boolean[] = [];
      const consumed = (async () => {
        for await (const { success } of compilation.iterator) {
          results.push(success);
        }
      })();
      try {
        await vi.waitFor(() => expect(results).toHaveLength(1), {
          timeout: 10_000,
          interval: 50,
        });

        // On macOS, fs.watch misses a change made right after it starts.
        await new Promise((resolve) => setTimeout(resolve, 500));
        writeFileSync(
          join(projectRoot, 'src/index.ts'),
          `export const value = 1;`
        );
        await vi.waitFor(() => expect(results.at(-1)).toBe(true), {
          timeout: 10_000,
          interval: 50,
        });
      } finally {
        await compilation.close();
        await consumed;
      }

      expect(results[0]).toBe(false);
    });

    it.runIf(backendKind === 'api')(
      'should report a killed compiler as a failure of the watched compilation',
      async () => {
        const { iterator } = watch();

        await expect(
          (async () => {
            for await (const { success } of iterator) {
              expect(success).toBe(true);
              const child = vi.mocked(spawn).mock.results[0].value;
              await killProcessTreeGraceful(child.pid, 'SIGKILL');
            }
          })()
        ).rejects.toThrow('The TypeScript compiler stopped watching');
      }
    );

    // On Windows, `afterEach` can't kill a compiler that outlived its launcher.
    it.runIf(backendKind === 'api' && process.platform !== 'win32')(
      'should stop a compiler that runs as a child of the tsc launcher',
      async () => {
        // `tsc` does that on Windows and where Node lacks `process.execve`.
        fs.createFileSync('no-execve.cjs', 'process.execve = undefined;');
        const preload = JSON.stringify(join(workspaceRoot, 'no-execve.cjs'));
        vi.stubEnv(
          'NODE_OPTIONS',
          `${process.env.NODE_OPTIONS ?? ''} --require ${preload}`
        );
        const { iterator, close } = watch();

        for await (const { success } of iterator) {
          expect(success).toBe(true);
          // Fires once no process holds the compiler's output.
          const stopped = once(
            vi.mocked(spawn).mock.results[0].value,
            'close',
            { signal: AbortSignal.timeout(10_000) }
          );
          close();
          await stopped;
        }
      }
    );
  }
);
