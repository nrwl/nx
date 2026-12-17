import { UnitTestRunner } from '../../../utils/test-runners';
import type { Schema } from '../schema';

export function validateOptions(options: Schema) {
  if (options.unitTestRunner === UnitTestRunner.VitestAngular) {
    // Only fail if bundler is explicitly set to a non-esbuild value.
    // If bundler is undefined, it will default to 'esbuild'.
    if (options.bundler && options.bundler !== 'esbuild') {
      throw new Error(
        `The "vitest-angular" unit test runner requires the "esbuild" bundler ` +
          `which uses the "@angular/build:application" executor. ` +
          `Use "vitest-analog" or "jest" instead. Or use the "esbuild" bundler.`
      );
    }
  }
}
