import type { TargetConfiguration } from '@nx/devkit/workspace';
import type { Tree } from '@nx/devkit/generators';
import { joinPathFragments, offsetFromRoot } from '@nx/devkit/utils';
import { updateJson, updateProjectConfiguration } from '@nx/devkit/generators';
import { getRootTsConfigPathInTree } from '@nx/js';
import { basename } from 'path';
import type { GeneratorOptions } from '../../schema';
import type {
  Logger,
  MigrationProjectConfiguration,
  Target,
  ValidationResult,
} from '../../utilities';
import { convertToNxProject } from '../../utilities';
import type { BuilderMigratorClassType } from '../builders';
import {
  AngularBuildUnitTestMigrator,
  AngularDevkitKarmaMigrator,
  AngularEslintLintMigrator,
} from '../builders';
import { E2eMigrator } from './e2e.migrator';
import { ProjectMigrator } from './project.migrator';

type SupportedTargets =
  | 'build'
  | 'e2e'
  | 'i18n'
  | 'prerender'
  | 'serve'
  | 'server'
  | 'serveSsr';
const supportedTargets: Record<SupportedTargets, Target> = {
  build: {
    builders: [
      '@angular/build:application',
      '@angular-devkit/build-angular:application',
      '@angular-devkit/build-angular:browser',
      '@angular-devkit/build-angular:browser-esbuild',
    ],
  },
  e2e: {
    acceptMultipleDefinitions: true,
    builders: [
      '@angular-devkit/build-angular:protractor',
      '@cypress/schematic:cypress',
    ],
  },
  i18n: {
    builders: [
      '@angular/build:extract-i18n',
      '@angular-devkit/build-angular:extract-i18n',
    ],
  },
  prerender: {
    builders: [
      '@nguniversal/builders:prerender',
      '@angular-devkit/build-angular:prerender',
    ],
  },
  serve: {
    builders: [
      '@angular/build:dev-server',
      '@angular-devkit/build-angular:dev-server',
    ],
  },
  server: { builders: ['@angular-devkit/build-angular:server'] },
  serveSsr: {
    builders: [
      '@nguniversal/builders:ssr-dev-server',
      '@angular-devkit/build-angular:ssr-dev-server',
    ],
  },
};

const readySignalingServeBuilders = new Set([
  '@angular/build:dev-server',
  '@angular-devkit/build-angular:dev-server',
  '@angular-devkit/build-angular:ssr-dev-server',
]);

// TODO(leo): this will replace `supportedTargets` once the full refactor is done.
const supportedBuilderMigrators: BuilderMigratorClassType[] = [
  AngularBuildUnitTestMigrator,
  AngularDevkitKarmaMigrator,
  AngularEslintLintMigrator,
];

export class AppMigrator extends ProjectMigrator<SupportedTargets> {
  private e2eMigrator: E2eMigrator;

  constructor(
    tree: Tree,
    options: GeneratorOptions,
    project: MigrationProjectConfiguration,
    logger?: Logger
  ) {
    super(
      tree,
      options,
      supportedTargets,
      project,
      'apps',
      logger,
      supportedBuilderMigrators
    );

    const eslintBuilderMigrator =
      this.builderMigrators[
        supportedBuilderMigrators.indexOf(AngularEslintLintMigrator)
      ];
    this.e2eMigrator = new E2eMigrator(
      tree,
      options,
      project,
      eslintBuilderMigrator.targets.size
        ? Object.keys(eslintBuilderMigrator.targets)[0]
        : undefined
    );
  }

  override async migrate(): Promise<void> {
    await super.migrate();

    if (this.skipMigration === true) {
      return;
    }

    this.updateProjectConfiguration();

    await this.e2eMigrator.migrate();

    this.moveProjectFiles();
    this.updateProjectConfigurationTargets();

    for (const builderMigrator of this.builderMigrators ?? []) {
      await builderMigrator.migrate();
    }

    this.updateTsConfigs();
    this.setCacheableOperations();
  }

  override validate(): ValidationResult {
    const errors: ValidationResult = [
      ...(super.validate() ?? []),
      ...(this.e2eMigrator.validate() ?? []),
    ];

    for (const builderMigrator of this.builderMigrators) {
      errors.push(...(builderMigrator.validate() ?? []));
    }

    return errors.length ? errors : null;
  }

  private moveProjectFiles(): void {
    // project is self-contained and can be safely moved
    if (this.project.oldRoot !== '') {
      this.moveDir(this.project.oldRoot, this.project.newRoot);
      return;
    }

    // we need to pick what to move because the project is in the workspace root

    // it is not required to have a browserslist
    this.moveProjectRootFile('browserslist', false);
    this.moveProjectRootFile('.browserslistrc', false);

    if (this.targetNames.build) {
      this.moveFilePathsFromTargetToProjectRoot(
        this.getTarget(this.targetNames.build),
        ['tsConfig', 'webWorkerTsConfig', 'ngswConfigPath']
      );
    }

    if (this.targetNames.server) {
      this.moveFilePathsFromTargetToProjectRoot(
        this.getTarget(this.targetNames.server),
        ['tsConfig']
      );
    }

    this.moveDir(this.project.oldSourceRoot, this.project.newSourceRoot);
  }

  private setCacheableOperations(): void {
    const toCache = [];
    if (
      this.targetNames.build &&
      !this.shouldSkipTargetTypeMigration('build')
    ) {
      toCache.push(this.targetNames.build);
    }
    if (this.targetNames.e2e && !this.shouldSkipTargetTypeMigration('e2e')) {
      toCache.push(this.targetNames.e2e);
    }

    if (toCache.length) {
      this.updateCacheableOperations(toCache);
    }
  }

  private updateProjectConfiguration(): void {
    convertToNxProject(this.tree, this.project.name);
    this.moveFile(
      joinPathFragments(this.project.oldRoot, 'project.json'),
      joinPathFragments(this.project.newRoot, 'project.json')
    );

    this.projectConfig.root = this.project.newRoot;
    this.projectConfig.sourceRoot = this.project.newSourceRoot;

    updateProjectConfiguration(this.tree, this.project.name, {
      ...this.projectConfig,
    });
  }

  private updateProjectConfigurationTargets(): void {
    if (
      !this.projectConfig.targets ||
      !Object.keys(this.projectConfig.targets).length
    ) {
      this.logger.warn(
        'The project does not have any targets configured. Skipping updating targets.'
      );
      return;
    }

    this.updateBuildTargetConfiguration();
    this.updateServerTargetConfiguration();
    this.updatePrerenderTargetConfiguration();
    this.updateServeSsrTargetConfiguration();
    this.updateDevServerTargets();

    updateProjectConfiguration(this.tree, this.project.name, {
      ...this.projectConfig,
    });
  }

  private updateTsConfigs(): void {
    const rootTsConfigFile = getRootTsConfigPathInTree(this.tree);
    const projectOffsetFromRoot = offsetFromRoot(this.projectConfig.root);

    this.updateTsConfigFileUsedByBuildTarget(
      rootTsConfigFile,
      projectOffsetFromRoot
    );
    this.updateTsConfigFileUsedByServerTarget(projectOffsetFromRoot);
  }

  private convertBuildOptions(
    buildOptions: any,
    target: TargetConfiguration,
    updateOutputs: boolean = true
  ): void {
    const { executor } = target;
    const isApplicationBuilder =
      executor === '@angular/build:application' ||
      executor === '@angular-devkit/build-angular:application';

    if (updateOutputs) {
      if (buildOptions.outputPath) {
        if (isApplicationBuilder) {
          if (typeof buildOptions.outputPath === 'string') {
            buildOptions.outputPath = joinPathFragments(
              'dist',
              this.project.newRoot
            );
          } else if (buildOptions.outputPath.base) {
            buildOptions.outputPath.base = joinPathFragments(
              'dist',
              this.project.newRoot
            );
          }
        } else {
          buildOptions.outputPath = joinPathFragments(
            'dist',
            this.project.newRoot,
            this.targetNames.server ? 'browser' : ''
          );
        }
      } else if (isApplicationBuilder) {
        buildOptions.outputPath = joinPathFragments('dist', this.projectName);
      }

      if (typeof buildOptions.outputPath === 'string') {
        target.outputs = ['{options.outputPath}'];
      } else if (buildOptions.outputPath?.base) {
        target.outputs = ['{options.outputPath.base}'];
      }
    }

    if (buildOptions.index) {
      if (typeof buildOptions.index === 'string') {
        buildOptions.index = this.convertAsset(buildOptions.index);
      } else {
        buildOptions.index.input =
          buildOptions.index.input &&
          this.convertAsset(buildOptions.index.input);
      }
    }
    buildOptions.main =
      buildOptions.main && this.convertAsset(buildOptions.main);
    buildOptions.browser =
      buildOptions.browser && this.convertAsset(buildOptions.browser);
    buildOptions.server =
      buildOptions.server && this.convertAsset(buildOptions.server);
    buildOptions.polyfills =
      buildOptions.polyfills &&
      (Array.isArray(buildOptions.polyfills)
        ? buildOptions.polyfills.map((asset: string) =>
            this.convertSourceRootPath(asset)
          )
        : this.convertSourceRootPath(buildOptions.polyfills));
    buildOptions.tsConfig =
      buildOptions.tsConfig &&
      joinPathFragments(this.project.newRoot, basename(buildOptions.tsConfig));
    buildOptions.assets =
      buildOptions.assets &&
      buildOptions.assets.map((asset: string | object) =>
        this.convertAsset(asset)
      );
    buildOptions.styles =
      buildOptions.styles &&
      buildOptions.styles.map((style: string | object) =>
        this.convertAsset(style)
      );
    buildOptions.scripts =
      buildOptions.scripts &&
      buildOptions.scripts.map((script: string | object) =>
        this.convertAsset(script)
      );
    buildOptions.fileReplacements =
      buildOptions.fileReplacements &&
      buildOptions.fileReplacements.map((replacement: any) => ({
        replace: this.convertAsset(replacement.replace),
        with: this.convertAsset(replacement.with),
      }));
    buildOptions.serviceWorker =
      buildOptions.serviceWorker &&
      typeof buildOptions.serviceWorker === 'string' &&
      this.convertAsset(buildOptions.serviceWorker);
    buildOptions.ngswConfigPath =
      buildOptions.ngswConfigPath &&
      this.convertAsset(buildOptions.ngswConfigPath);
    if (buildOptions.prerender?.routesFile) {
      buildOptions.prerender.routesFile = this.convertAsset(
        buildOptions.prerender.routesFile
      );
    }
    buildOptions.ssr =
      buildOptions.ssr &&
      typeof buildOptions.ssr === 'string' &&
      this.convertAsset(buildOptions.ssr);
  }

  private convertServerOptions(serverOptions: any): void {
    serverOptions.outputPath =
      serverOptions.outputPath &&
      joinPathFragments('dist', this.project.newRoot, 'server');
    serverOptions.main =
      serverOptions.main && this.convertPath(serverOptions.main);
    serverOptions.tsConfig =
      serverOptions.tsConfig &&
      joinPathFragments(this.project.newRoot, basename(serverOptions.tsConfig));
    serverOptions.fileReplacements =
      serverOptions.fileReplacements &&
      serverOptions.fileReplacements.map(
        (replacement: { replace: string; with: string }) => ({
          replace: this.convertAsset(replacement.replace),
          with: this.convertAsset(replacement.with),
        })
      );
  }

  private updateBuildTargetConfiguration(): void {
    if (!this.targetNames.build) {
      this.logger.warn(
        'There is no build target in the project configuration. Skipping updating the build target configuration.'
      );
      return;
    }

    if (this.shouldSkipTargetTypeMigration('build')) {
      return;
    }

    const buildTarget = this.getTarget(this.targetNames.build);

    if (
      !buildTarget.options &&
      (!buildTarget.configurations ||
        !Object.keys(buildTarget.configurations).length)
    ) {
      this.logger.warn(
        `The target "${this.targetNames.build}" is not specifying any options or configurations. Skipping updating the target configuration.`
      );
      return;
    }

    const buildDevTsConfig =
      buildTarget.options?.tsConfig ??
      buildTarget.configurations?.development?.tsConfig;
    if (!buildDevTsConfig) {
      this.logger.warn(
        `The "${this.targetNames.build}" target does not have the "tsConfig" option configured. Skipping updating the tsConfig file.`
      );
    } else {
      const newBuildDevTsConfig = this.convertPath(buildDevTsConfig);
      if (!this.tree.exists(newBuildDevTsConfig)) {
        this.logger.warn(
          `The tsConfig file "${buildDevTsConfig}" specified in the "${this.targetNames.build}" target could not be found. Skipping updating the tsConfig file.`
        );
      }
    }

    this.convertBuildOptions(buildTarget.options ?? {}, buildTarget);
    Object.values(buildTarget.configurations ?? {}).forEach((config) =>
      this.convertBuildOptions(config, buildTarget, false)
    );
  }

  private updatePrerenderTargetConfiguration(): void {
    if (
      !this.targetNames.prerender ||
      this.shouldSkipTargetTypeMigration('prerender')
    ) {
      return;
    }

    const prerenderTarget = this.getTarget(this.targetNames.prerender);
    if (!prerenderTarget.options) {
      this.logger.warn(
        `The target "${this.targetNames.prerender}" is not specifying any options. Skipping updating the target configuration.`
      );
      return;
    }

    prerenderTarget.options.routesFile =
      prerenderTarget.options.routesFile &&
      this.convertPath(prerenderTarget.options.routesFile);
  }

  private updateServerTargetConfiguration(): void {
    if (
      !this.targetNames.server ||
      this.shouldSkipTargetTypeMigration('server')
    ) {
      return;
    }

    const serverTarget = this.getTarget(this.targetNames.server);

    if (
      !serverTarget.options &&
      (!serverTarget.configurations ||
        !Object.keys(serverTarget.configurations).length)
    ) {
      this.logger.warn(
        `The target "${this.targetNames.server}" is not specifying any options or configurations. Skipping updating the target configuration.`
      );
      return;
    }

    const serverDevTsConfig =
      serverTarget.options?.tsConfig ??
      serverTarget.configurations?.development?.tsConfig;
    if (!serverDevTsConfig) {
      this.logger.warn(
        `The "${this.targetNames.server}" target does not have the "tsConfig" option configured. Skipping updating the tsConfig file.`
      );
    } else {
      const newServerDevTsConfig = this.convertPath(serverDevTsConfig);
      if (!this.tree.exists(newServerDevTsConfig)) {
        this.logger.warn(
          `The tsConfig file "${serverDevTsConfig}" specified in the "${this.targetNames.server}" target could not be found. Skipping updating the tsConfig file.`
        );
      }
    }

    this.convertServerOptions(serverTarget.options ?? {});
    Object.values(serverTarget.configurations ?? {}).forEach((config) =>
      this.convertServerOptions(config)
    );
  }

  private updateServeSsrTargetConfiguration(): void {
    if (
      !this.targetNames.serveSsr ||
      this.shouldSkipTargetTypeMigration('serveSsr')
    ) {
      return;
    }

    const ssrTarget = this.targetNames.serveSsr;
    const serveSsrTarget = this.getTarget(ssrTarget);
    if (
      !serveSsrTarget.options &&
      (!serveSsrTarget.configurations ||
        !Object.keys(serveSsrTarget.configurations).length)
    ) {
      this.logger.warn(
        `The target "${ssrTarget}" is not specifying any options or configurations. Skipping updating the target configuration.`
      );
      return;
    }

    ['sslKey', 'sslCert', 'proxyConfig'].forEach((option) => {
      if (serveSsrTarget.options) {
        serveSsrTarget.options[option] =
          serveSsrTarget.options[option] &&
          this.convertPath(serveSsrTarget.options[option]);
      }

      const configurations = serveSsrTarget.configurations ?? {};
      for (const configuration of Object.values(configurations)) {
        configurations[configuration][option] =
          configurations[configuration][option] &&
          this.convertPath(configurations[configuration][option]);
      }
    });
  }

  private updateDevServerTargets(): void {
    for (const targetType of ['serve', 'serveSsr'] as const) {
      const targetName = this.targetNames[targetType];
      if (!targetName || this.shouldSkipTargetTypeMigration(targetType)) {
        continue;
      }

      const target = this.getTarget(targetName);
      if (!readySignalingServeBuilders.has(target.executor ?? '')) {
        continue;
      }
      target.continuous ??= true;
      if (target.readyWhen === undefined) {
        target.readyWhen = { signal: true };
      }
    }
  }

  private updateTsConfigFileUsedByBuildTarget(
    rootTsConfigFile: string | null,
    projectOffsetFromRoot: string
  ): void {
    if (
      !this.targetNames.build ||
      this.shouldSkipTargetTypeMigration('build')
    ) {
      return;
    }

    const tsConfigPath =
      this.getTarget(this.targetNames.build).options?.tsConfig ??
      this.getTarget(this.targetNames.build).configurations?.development
        ?.tsConfig;

    if (!tsConfigPath || !this.tree.exists(tsConfigPath)) {
      // we already logged a warning for these cases, so just return
      return;
    }

    this.updateTsConfigFile(
      tsConfigPath,
      rootTsConfigFile,
      projectOffsetFromRoot
    );
  }

  private updateTsConfigFileUsedByServerTarget(
    projectOffsetFromRoot: string
  ): void {
    if (
      !this.targetNames.server ||
      this.shouldSkipTargetTypeMigration('server')
    ) {
      return;
    }

    const tsConfigPath =
      this.getTarget(this.targetNames.server).options?.tsConfig ??
      this.getTarget(this.targetNames.server).configurations?.development
        ?.tsConfig;

    if (!tsConfigPath || !this.tree.exists(tsConfigPath)) {
      // we already logged a warning for these cases, so just return
      return;
    }

    updateJson(this.tree, tsConfigPath, (json) => {
      json.compilerOptions = json.compilerOptions ?? {};
      json.compilerOptions.outDir = `${projectOffsetFromRoot}dist/out-tsc`;
      return json;
    });
  }
}
