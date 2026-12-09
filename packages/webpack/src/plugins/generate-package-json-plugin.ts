import type { Compiler, WebpackPluginInstance } from 'webpack';
import {
  createPackageJson,
  generatePrunedDeployOutput,
  getHelperDependenciesFromProjectGraph,
  HelperDependency,
  readTsConfig,
} from '@nx/js';
import { detectPackageManager } from '@nx/devkit/workspace';
import { type ProjectGraph } from '@nx/devkit/project-graph';
import { serializeJson } from '@nx/devkit/utils';
import { readRuntimeDependencies } from '@nx/js/internal';
import { resolve } from 'path';

const pluginName = 'GeneratePackageJsonPlugin';

export class GeneratePackageJsonPlugin implements WebpackPluginInstance {
  constructor(
    private readonly options: {
      skipPackageManager?: boolean;
      tsConfig: string | null;
      outputFileName: string;
      root: string;
      projectName: string;
      targetName: string;
      projectGraph: ProjectGraph;
      runtimeDependencies?: string[];
    }
  ) {}

  apply(compiler: Compiler): void {
    const { sources } = require('webpack') as typeof import('webpack');

    compiler.hooks.thisCompilation.tap(pluginName, (compilation) => {
      compilation.hooks.processAssets.tap(
        {
          name: pluginName,
          stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL,
        },
        () => {
          const helperDependencies = getHelperDependenciesFromProjectGraph(
            this.options.root,
            this.options.projectName,
            this.options.projectGraph
          );

          const importHelpers =
            this.options.tsConfig !== null &&
            !!readTsConfig(resolve(this.options.root, this.options.tsConfig))
              .options.importHelpers;
          const shouldAddHelperDependency =
            importHelpers &&
            helperDependencies.every(
              (dep) => dep.target !== HelperDependency.tsc
            );

          if (shouldAddHelperDependency) {
            helperDependencies.push({
              type: 'static',
              source: this.options.projectName,
              target: HelperDependency.tsc,
            });
          }
          const runtimeDependencies = readRuntimeDependencies(
            this.options.runtimeDependencies ?? [],
            [__dirname, this.options.root]
          );

          const packageJson = createPackageJson(
            this.options.projectName,
            this.options.projectGraph,
            {
              target: this.options.targetName,
              root: this.options.root,
              isProduction: true,
              helperDependencies: helperDependencies.map((dep) => dep.target),
              skipPackageManager: this.options.skipPackageManager,
            }
          );
          packageJson.main = packageJson.main ?? this.options.outputFileName;

          packageJson.dependencies = {
            ...packageJson.dependencies,
            ...runtimeDependencies,
          };

          const packageManager = detectPackageManager(this.options.root);

          generatePrunedDeployOutput(
            packageJson,
            this.options.projectGraph,
            this.options.projectGraph.nodes[this.options.projectName].data.root,
            {
              emit: (assetPath, content) =>
                compilation.emitAsset(
                  assetPath,
                  new sources.RawSource(content)
                ),
              packageManager,
              workspaceRoot: this.options.root,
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
