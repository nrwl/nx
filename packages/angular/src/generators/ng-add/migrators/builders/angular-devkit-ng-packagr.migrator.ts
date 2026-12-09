import type {
  ProjectConfiguration,
  TargetConfiguration,
} from '@nx/devkit/workspace';
import type { Tree } from '@nx/devkit/generators';
import { joinPathFragments, offsetFromRoot } from '@nx/devkit/utils';
import { updateJson, updateProjectConfiguration } from '@nx/devkit/generators';
import { getRootTsConfigPathInTree } from '@nx/js';
import { basename, dirname } from 'path';
import { addBuildableLibrariesPostCssDependencies } from '../../../utils/dependencies';
import type { Logger, ProjectMigrationInfo } from '../../utilities';
import { BuilderMigrator } from './builder.migrator';

export class AngularDevkitNgPackagrMigrator extends BuilderMigrator {
  constructor(
    tree: Tree,
    project: ProjectMigrationInfo,
    projectConfig: ProjectConfiguration,
    logger: Logger
  ) {
    super(
      tree,
      [
        '@angular-devkit/build-angular:ng-packagr',
        '@angular/build:ng-packagr',
        '@angular/build:library',
      ],
      undefined,
      project,
      projectConfig,
      logger
    );
  }

  override migrate(): void {
    if (this.skipMigration) {
      return;
    }

    if (!this.targets.size) {
      this.logger.warn(
        `There is no target in the project configuration using the ${this.possibleBuilderNames
          .map((b) => `"${b}"`)
          .join(', ')} builder${
          this.possibleBuilderNames.length > 1 ? 's' : ''
        }. This might not be an issue. Skipping updating the build configuration.`
      );
      return;
    }

    for (const [name, target] of this.targets) {
      const isLibraryBuilder = target.executor === '@angular/build:library';
      if (isLibraryBuilder) {
        this.updateLibraryBuilderTargetConfiguration(target);
      } else {
        this.updateTargetConfiguration(name, target);
        this.updateNgPackageJson(name, target);
      }
      this.updateTsConfigs(name, target);
      this.updateOtherTsConfigs(name, target);
      this.updateCacheableOperations([name]);
      if (!isLibraryBuilder) {
        addBuildableLibrariesPostCssDependencies(this.tree);
      }
    }
  }

  private updateLibraryBuilderTargetConfiguration(
    target: TargetConfiguration
  ): void {
    target.options ??= {};
    target.options.outputPath ??= joinPathFragments('dist', this.project.name);
    target.outputs = ['{options.outputPath}'];

    for (const options of [
      target.options,
      ...Object.values(target.configurations ?? {}),
    ]) {
      if (options.tsConfig) {
        options.tsConfig = this.convertRootPath(options.tsConfig);
      }
      if (options.outputPath) {
        options.outputPath = this.convertRootPath(options.outputPath);
      }
      if (Array.isArray(options.assets)) {
        options.assets = options.assets.map((asset: unknown) =>
          this.convertAsset(asset)
        );
      }
      if (Array.isArray(options.stylePreprocessorOptions?.includePaths)) {
        options.stylePreprocessorOptions.includePaths =
          options.stylePreprocessorOptions.includePaths.map(
            (includePath: string) => this.convertRootPath(includePath)
          );
      }
    }

    updateProjectConfiguration(this.tree, this.project.name, {
      ...this.projectConfig,
    });
  }

  private updateTargetConfiguration(
    targetName: string,
    target: TargetConfiguration
  ): void {
    target.executor = '@nx/angular:package';

    if (
      !target.options &&
      (!target.configurations || !Object.keys(target.configurations).length)
    ) {
      this.logger.warn(
        `The target "${targetName}" is not specifying any options or configurations. Skipping updating the target configuration.`
      );
      return;
    }

    ['project', 'tsConfig'].forEach((option) => {
      if (target.options?.[option]) {
        target.options[option] = joinPathFragments(
          this.project.newRoot,
          basename(target.options[option])
        );
      }

      for (const configuration of Object.values(target.configurations ?? {})) {
        configuration[option] =
          configuration[option] &&
          joinPathFragments(
            this.project.newRoot,
            basename(configuration[option])
          );
      }
    });

    updateProjectConfiguration(this.tree, this.project.name, {
      ...this.projectConfig,
    });
  }

  private updateNgPackageJson(
    targetName: string,
    target: TargetConfiguration
  ): void {
    if (!target.options?.project) {
      this.logger.warn(
        `The "${targetName}" target does not have the "project" option configured. Skipping updating the ng-packagr project file ("ng-package.json").`
      );
      return;
    } else if (!this.tree.exists(target.options.project)) {
      this.logger.warn(
        `The ng-packagr project file "${this.getOriginalTarget(targetName).options.project}" specified in the "${targetName}" ` +
          `target could not be found. Skipping updating the ng-packagr project file.`
      );
      return;
    }

    updateJson(this.tree, target.options.project, (ngPackageJson) => {
      const offset = offsetFromRoot(this.project.newRoot);
      ngPackageJson.$schema =
        ngPackageJson.$schema &&
        `${offset}node_modules/ng-packagr/ng-package.schema.json`;
      ngPackageJson.dest = `${offset}dist/${this.project.name}`;

      return ngPackageJson;
    });
  }

  private updateTsConfigs(
    targetName: string,
    target: TargetConfiguration
  ): void {
    const tsConfigPath = this.getBuildTsConfigPath(target);
    if (!tsConfigPath) {
      this.logger.warn(
        `The "${targetName}" target does not have the "tsConfig" option configured. Skipping updating the tsConfig file.`
      );
      return;
    } else if (!this.tree.exists(tsConfigPath)) {
      const originalTsConfigPath = target.options?.tsConfig
        ? this.getOriginalTarget(targetName).options.tsConfig
        : this.getOriginalTarget(targetName).configurations?.development
            ?.tsConfig;
      this.logger.warn(
        `The tsConfig file "${originalTsConfigPath}" specified in the "${targetName}" target could not be found. Skipping updating the tsConfig file.`
      );
      return;
    }

    const rootTsConfigFile = getRootTsConfigPathInTree(this.tree);
    this.updateTsConfigFile(
      tsConfigPath,
      rootTsConfigFile,
      offsetFromRoot(dirname(tsConfigPath))
    );

    updateJson(this.tree, tsConfigPath, (json) => {
      if (!json.include?.length && !json.files?.length) {
        json.include = ['**/*.ts'];
      }

      return json;
    });
  }

  // Other tsconfig files usually extend the build one, so only an `extends`
  // pointing at the root tsconfig, which ng-add renames, is updated.
  private updateOtherTsConfigs(
    targetName: string,
    target: TargetConfiguration
  ): void {
    const originalTarget = this.originalProjectConfig.targets?.[targetName];
    const tsConfigPaths: [originalPath: string, path: string][] = [
      [originalTarget?.options?.tsConfig, target.options?.tsConfig],
      ...Object.entries(target.configurations ?? {}).map(
        ([name, configuration]): [string, string] => [
          originalTarget?.configurations?.[name]?.tsConfig,
          configuration.tsConfig,
        ]
      ),
    ];
    const rootTsConfigFile = getRootTsConfigPathInTree(this.tree);
    const visited = new Set([this.getBuildTsConfigPath(target)]);

    for (const [originalPath, path] of tsConfigPaths) {
      if (!path || !originalPath || visited.has(path)) {
        continue;
      }
      visited.add(path);

      if (!this.tree.exists(path)) {
        this.logger.warn(
          `The tsConfig file "${originalPath}" specified in the "${targetName}" target could not be found. Skipping updating the tsConfig file.`
        );
        continue;
      }

      const newExtends = `${offsetFromRoot(dirname(path))}${rootTsConfigFile}`;
      const updateExtends = (extendsPath: unknown) =>
        this.extendsRootTsConfig(
          extendsPath,
          dirname(originalPath),
          rootTsConfigFile
        )
          ? newExtends
          : extendsPath;

      updateJson(this.tree, path, (json) => {
        if (Array.isArray(json.extends)) {
          json.extends = json.extends.map(updateExtends);
        } else if (json.extends !== undefined) {
          json.extends = updateExtends(json.extends);
        }

        return json;
      });
    }
  }

  // Resolves a relative `extends` like TypeScript does, which appends `.json`
  // when the path as written doesn't exist.
  private extendsRootTsConfig(
    extendsPath: unknown,
    tsConfigDir: string,
    rootTsConfigFile: string | null
  ): boolean {
    if (typeof extendsPath !== 'string') {
      return false;
    }
    const normalizedExtendsPath = extendsPath.replace(/\\/g, '/');
    if (
      !normalizedExtendsPath.startsWith('./') &&
      !normalizedExtendsPath.startsWith('../')
    ) {
      return false;
    }

    let resolvedPath = joinPathFragments(tsConfigDir, normalizedExtendsPath);
    if (!resolvedPath.endsWith('.json') && !this.tree.exists(resolvedPath)) {
      resolvedPath = `${resolvedPath}.json`;
    }

    return (
      resolvedPath === 'tsconfig.json' || resolvedPath === rootTsConfigFile
    );
  }

  private getBuildTsConfigPath(
    target: TargetConfiguration
  ): string | undefined {
    return (
      target.options?.tsConfig ?? target.configurations?.development?.tsConfig
    );
  }
}
