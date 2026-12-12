import type { buildEsbuildBrowser as buildEsbuildBrowserFn } from '@angular-devkit/build-angular/src/builders/browser-esbuild';
import type { ExecutorContext } from '@nx/devkit/executors';
import { createTmpTsConfigForBuildableLibs } from '../utilities/buildable-libs';
import { loadPlugins } from '../utilities/esbuild-extensions';
import type { EsBuildSchema } from './schema';
import { createBuilderContext } from '@nx/devkit/ngcli-adapter';

export default async function* esbuildExecutor(
  options: EsBuildSchema,
  context: ExecutorContext
): ReturnType<typeof buildEsbuildBrowserFn> {
  options.buildLibsFromSource ??= true;

  const {
    buildLibsFromSource,
    plugins: pluginPaths,
    ...delegateExecutorOptions
  } = options;

  if (!buildLibsFromSource) {
    const { tsConfigPath } = createTmpTsConfigForBuildableLibs(
      delegateExecutorOptions.tsConfig,
      context
    );
    delegateExecutorOptions.tsConfig = tsConfigPath;
  }

  const plugins = await loadPlugins(pluginPaths, options.tsConfig);

  const { buildEsbuildBrowser } = <
    typeof import('@angular-devkit/build-angular/src/builders/browser-esbuild')
  >require('@angular-devkit/build-angular/src/builders/browser-esbuild');

  const builderContext = await createBuilderContext(
    {
      builderName: '@nx/angular:browser-esbuild',
      description: 'Build a browser application',
      optionSchema: require('@angular-devkit/build-angular/src/builders/browser-esbuild/schema.json'),
    },
    context
  );

  return yield* buildEsbuildBrowser(
    delegateExecutorOptions,
    builderContext,
    /* infrastructureSettings */ undefined,
    plugins
  );
}
