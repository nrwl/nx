import { ExecutorContext } from '@nx/devkit/executors';
import { detectPackageManager } from '@nx/devkit/workspace';
import { serializeJson } from '@nx/devkit/utils';
import { type ProjectGraph } from '@nx/devkit/project-graph';
import {
  HelperDependency,
  createPackageJson,
  generatePrunedDeployOutput,
  getHelperDependenciesFromProjectGraph,
  readTsConfig,
} from '@nx/js';
import type { Compiler, RspackPluginInstance } from '@rspack/core';

const pluginName = 'GeneratePackageJsonPlugin';

export class GeneratePackageJsonPlugin implements RspackPluginInstance {
  private readonly projectGraph: ProjectGraph;

  constructor(
    private readonly options: { tsConfig: string; outputFileName: string },
    private readonly context: ExecutorContext
  ) {
    this.projectGraph = context.projectGraph;
  }

  apply(compiler: Compiler): void {
    compiler.hooks.thisCompilation.tap(pluginName, (compilation) => {
      compilation.hooks.processAssets.tapPromise(
        {
          name: pluginName,
          stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL,
        },
        async () => {
          const { projectName } = this.context;
          if (!projectName) {
            throw new Error(`${pluginName} requires a project name.`);
          }
          const sources = compiler.webpack.sources;
          const helperDependencies = getHelperDependenciesFromProjectGraph(
            this.context.root,
            projectName,
            this.projectGraph
          );

          const importHelpers = !!readTsConfig(this.options.tsConfig).options
            .importHelpers;
          const shouldAddHelperDependency =
            importHelpers &&
            helperDependencies.every(
              (dep) => dep.target !== HelperDependency.tsc
            );

          if (shouldAddHelperDependency) {
            helperDependencies.push({
              type: 'static',
              source: projectName,
              target: HelperDependency.tsc,
            });
          }

          const packageJson = createPackageJson(
            projectName,
            this.projectGraph,
            {
              target: this.context.targetName,
              root: this.context.root,
              isProduction: true,
              helperDependencies: helperDependencies.map((dep) => dep.target),
            }
          );
          packageJson.main = packageJson.main ?? this.options.outputFileName;

          const packageManager = detectPackageManager(this.context.root);

          generatePrunedDeployOutput(
            packageJson,
            this.projectGraph,
            this.projectGraph.nodes[projectName].data.root,
            {
              emit: (assetPath, content) =>
                compilation.emitAsset(
                  assetPath,
                  new sources.RawSource(content)
                ),
              packageManager,
              workspaceRoot: this.context.root,
            }
          );

          compilation.emitAsset(
            'package.json',
            new sources.RawSource(serializeJson(packageJson))
          );
        }
      );
    });
  }
}
