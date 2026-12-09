import { createAsyncIterable } from '@nx/devkit/internals/utils';
import {
  compileTypeScript,
  compileTypeScriptWatcher,
  TypeScriptCompilationOptions,
} from './compilation';
import { NormalizedExecutorOptions } from '../schema';

const TYPESCRIPT_FOUND_1_ERROR_WATCHING_FOR_FILE_CHANGES = 6193;
const TYPESCRIPT_FOUND_N_ERRORS_WATCHING_FOR_FILE_CHANGES = 6194;

export interface TypescriptCompilationResult {
  success: boolean;
  outfile: string;
}

export function compileTypeScriptFiles(
  normalizedOptions: NormalizedExecutorOptions,
  tscOptions: TypeScriptCompilationOptions,
  postCompilationCallback: () => void | Promise<void>
): {
  iterator: AsyncIterable<TypescriptCompilationResult>;
  close: () => void | Promise<void>;
} {
  const getResult = (success: boolean) => ({
    success,
    outfile: normalizedOptions.mainOutputPath,
  });

  let tearDown: (() => void) | undefined;

  return {
    iterator: createAsyncIterable<TypescriptCompilationResult>(
      async ({ next, done, error }) => {
        try {
          if (normalizedOptions.watch) {
            const host = compileTypeScriptWatcher(
              tscOptions,
              async (diagnostic, _newLine, _options, errorCount) => {
                if (
                  diagnostic.code ===
                    TYPESCRIPT_FOUND_1_ERROR_WATCHING_FOR_FILE_CHANGES ||
                  diagnostic.code ===
                    TYPESCRIPT_FOUND_N_ERRORS_WATCHING_FOR_FILE_CHANGES
                ) {
                  await postCompilationCallback();
                  next(getResult(errorCount === 0));
                }
              },
              error
            );

            tearDown = () => {
              host.close();
              done();
            };
          } else {
            const { success } = compileTypeScript(tscOptions);
            await postCompilationCallback();
            next(getResult(success));
            done();
          }
        } catch (e) {
          error(e);
        }
      }
    ),
    close: () => tearDown?.(),
  };
}
