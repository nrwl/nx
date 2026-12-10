import { UnitTestRunner } from '../../../utils/test-runners';
import type { Schema } from '../schema';

export function validateOptions(options: Schema): void {
  if (!options.routing && options.lazy) {
    throw new Error(`To use "--lazy" option, "--routing" must also be set.`);
  }

  if (options.publishable === true && !options.importPath) {
    throw new Error(
      `For publishable libs you have to provide a proper "--importPath" which needs to be a valid npm package name (e.g. my-awesome-lib or @myorg/my-lib)`
    );
  }

  if (options.unitTestRunner === UnitTestRunner.VitestAngular) {
    if (!options.buildable && !options.publishable) {
      throw new Error(
        `The "vitest-angular" unit test runner requires the library to be buildable or publishable. ` +
          `Use "vitest-analog" or "jest" instead.`
      );
    }
  }
}
