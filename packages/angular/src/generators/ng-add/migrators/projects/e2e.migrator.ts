import type {
  ProjectConfiguration,
  TargetConfiguration,
} from '@nx/devkit/workspace';
import type { Tree } from '@nx/devkit/generators';
import {
  addProjectConfiguration,
  ensurePackage,
  readProjectConfiguration,
  updateJson,
  updateProjectConfiguration,
} from '@nx/devkit/generators';
import {
  joinPathFragments,
  offsetFromRoot,
  stripIndents,
} from '@nx/devkit/utils';
import { lintProjectGenerator } from '@nx/eslint';
import { getRootTsConfigPathInTree, insertImport } from '@nx/js';
import { ensureTypescript } from '@nx/js/internal';
import { basename, dirname, relative } from 'path';
import type {
  Node,
  ObjectLiteralExpression,
  PropertyAssignment,
} from 'typescript';
import { FileChangeRecorder } from '../../../../utils/file-change-recorder';
import { nxVersion } from '../../../../utils/versions';
import type { GeneratorOptions } from '../../schema';
import type {
  Logger,
  MigrationProjectConfiguration,
  Target,
  ValidationResult,
} from '../../utilities';
import { ProjectMigrator } from './project.migrator';

type SupportedTargets = 'e2e';
const supportedTargets: Record<SupportedTargets, Target> = {
  e2e: {
    acceptMultipleDefinitions: true,
    builders: [
      '@angular-devkit/build-angular:protractor',
      '@cypress/schematic:cypress',
    ],
  },
};

type CypressCommonConfig = {
  fixturesFolder?: string;
  screenshotsFolder?: string;
  specPattern?: string;
  videosFolder?: string;
  [key: string]: string | undefined;
};

const cypressConfig = {
  srcPaths: ['supportFile', 'supportFolder', 'fixturesFolder'],
  distPaths: ['videosFolder', 'screenshotsFolder', 'downloadsFolder'],
  globPatterns: ['excludeSpecPattern', 'specPattern'],
};

export class E2eMigrator extends ProjectMigrator<SupportedTargets> {
  private appConfig: ProjectConfiguration;
  private appName: string;
  private isProjectUsingEsLint = false;

  constructor(
    tree: Tree,
    options: GeneratorOptions,
    project: MigrationProjectConfiguration,
    private lintTargetName: string | undefined,
    logger?: Logger
  ) {
    super(tree, options, supportedTargets, project, 'apps', logger);

    this.appConfig = project.config;
    this.appName = this.project.name;

    // TODO(leo): temporary keep restriction to support projects with an "e2e" target,
    // will be lifted soon when the migration is split per-builder and proper support
    // for multiple targets for the same builder is added
    this.targetNames.e2e = this.appConfig.targets?.e2e ? 'e2e' : undefined;

    this.initialize();
  }

  private get e2eTargetName(): string {
    const { e2e } = this.targetNames;
    if (!e2e) {
      throw new Error(`The "${this.appName}" project has no e2e target.`);
    }
    return e2e;
  }

  private get appTargets(): Record<string, TargetConfiguration> {
    const { targets } = this.appConfig;
    if (!targets) {
      throw new Error(`The "${this.appName}" project has no targets.`);
    }
    return targets;
  }

  private get projectTargets(): Record<string, TargetConfiguration> {
    const { targets } = this.projectConfig;
    if (!targets) {
      throw new Error(`The "${this.project.name}" project has no targets.`);
    }
    return targets;
  }

  override async migrate(): Promise<void> {
    if (!this.targetNames.e2e) {
      this.logger.info(
        'No e2e project was migrated because there was no "e2e" target declared in the "angular.json".'
      );
      return;
    }

    if (this.shouldSkipTargetTypeMigration('e2e')) {
      return;
    }

    if (this.isProtractorE2eProject()) {
      await this.migrateProtractorE2eProject();
    } else if (this.isCypressE2eProject()) {
      await this.migrateCypressE2eProject();
    }

    const tsConfig = joinPathFragments(
      this.projectConfig.root,
      'tsconfig.json'
    );
    if (!this.tree.exists(tsConfig)) {
      this.logger.warn(
        'A "tsconfig.json" file could not be found for the e2e project. Skipping updating the tsConfig file.'
      );
      return;
    }

    const rootOffset = offsetFromRoot(this.project.newRoot);
    updateJson(this.tree, tsConfig, (json) => {
      json.extends = `${rootOffset}${getRootTsConfigPathInTree(this.tree)}`;
      json.compilerOptions = {
        ...json.compilerOptions,
        outDir: `${rootOffset}dist/out-tsc`,
      };
      return json;
    });
  }

  override validate(): ValidationResult {
    if (!this.targetNames.e2e) {
      return null;
    }

    const e2eTarget = this.getTarget(this.e2eTargetName);
    if (!e2eTarget.options) {
      return [
        {
          message: `The "${this.targetNames.e2e}" target is not specifying any options. The target will be skipped.`,
          hint:
            `Make sure to manually migrate the target configuration and any possible associated files. Alternatively, you could ` +
            `revert the migration, ensure the "${this.appName}.architect.e2e.options" is correctly set or remove the target if ` +
            `it is not valid, and run the migration again.`,
        },
      ];
    }

    if (this.isProtractorE2eProject()) {
      if (!e2eTarget.options.protractorConfig) {
        return [
          {
            message:
              'The "e2e" target is using the "@angular-devkit/build-angular:protractor" builder but the Protractor config file is not specified. The target will be skipped.',
            hint:
              `Make sure to manually migrate the target configuration and any possible associated files. Alternatively, you could ` +
              `revert the migration, ensure the "${this.appName}.architect.e2e.options.protractorConfig" is correctly set ` +
              `or remove the "${this.appName}.architect.e2e" target if it is not valid, and run the migration again.`,
          },
        ];
      }

      if (!this.tree.exists(e2eTarget.options.protractorConfig)) {
        return [
          {
            message: `The specified Protractor config file "${e2eTarget.options.protractorConfig}" in the "e2e" target could not be found. The target will be skipped.`,
            hint:
              `Make sure to manually migrate the target configuration and any possible associated files. Alternatively, you could ` +
              `revert the migration, ensure the "${this.appName}.architect.e2e.options.protractorConfig" is set to a valid path ` +
              `or remove the "${this.appName}.architect.e2e" target if it is not valid, and run the migration again.`,
          },
        ];
      }

      return null;
    }

    if (this.isCypressE2eProject()) {
      const configFile = this.getTarget(this.e2eTargetName).options?.configFile;
      if (configFile === undefined && !this.getOldCypressConfigFilePath()) {
        const expectedConfigFile = 'cypress.config.{ts,js,mjs,cjs}';

        return [
          {
            message:
              `The "e2e" target is using the "@cypress/schematic:cypress" builder but the "configFile" option is not specified ` +
              `and a "${expectedConfigFile}" file could not be found at the project root. The target will be skipped.`,
            hint:
              `Make sure to manually migrate the target configuration and any possible associated files. Alternatively, you could ` +
              `revert the migration, ensure the "${this.appName}.architect.e2e.options.configFile" option is set to a valid path ` +
              `or that a "${expectedConfigFile}" file exists at the project root or remove the "${this.appName}.architect.e2e" target ` +
              `if it is not valid, and run the migration again.`,
          },
        ];
      } else if (configFile && !this.tree.exists(configFile)) {
        return [
          {
            message: `The specified Cypress config file "${configFile}" in the "e2e" target could not be found. The target will be skipped.`,
            hint:
              `Make sure to manually migrate the target configuration and any possible associated files. Alternatively, you could ` +
              `revert the migration, ensure the "${this.appName}.architect.e2e.options.configFile" option is set to a valid path ` +
              `or remove the "${this.appName}.architect.e2e" target if it is not valid, and run the migration again.`,
          },
        ];
      }

      if (
        !this.tree.exists(joinPathFragments(this.project.oldRoot, 'cypress'))
      ) {
        return [
          {
            message: `The "e2e" target is using the "@cypress/schematic:cypress" builder but the "cypress" directory could not be found at the project root. The target will be skipped.`,
            hint:
              `Make sure to manually migrate the target configuration and any possible associated files. Alternatively, you could ` +
              `revert the migration, ensure the "cypress" directory exists in the project root or remove the "e2e" target if it is not ` +
              `valid, and run the migration again.`,
          },
        ];
      }

      return null;
    }

    return null;
  }

  private initialize(): void {
    if (!this.targetNames.e2e) {
      return;
    }

    this.isProjectUsingEsLint =
      Boolean(this.lintTargetName) ||
      this.tree.exists(
        joinPathFragments(this.appConfig.root, '.eslintrc.json')
      );

    const name = this.project.name.endsWith('-e2e')
      ? this.project.name
      : `${this.project.name}-e2e`;
    const newRoot = joinPathFragments('apps', name);
    const newSourceRoot = joinPathFragments('apps', name, 'src');

    if (this.isProtractorE2eProject()) {
      this.project = {
        ...this.project,
        name,
        oldRoot: joinPathFragments(this.project.oldRoot, 'e2e'),
        newRoot,
        newSourceRoot,
      };
    } else if (this.isCypressE2eProject()) {
      ensurePackage('@nx/cypress', nxVersion);
      this.project = {
        ...this.project,
        name,
        oldSourceRoot: joinPathFragments(this.project.oldRoot, 'cypress'),
        newRoot,
        newSourceRoot,
      };
    }
  }

  private async migrateProtractorE2eProject(): Promise<void> {
    this.moveDir(this.project.oldRoot, this.project.newRoot);

    this.projectConfig = {
      root: this.project.newRoot,
      sourceRoot: this.project.newSourceRoot,
      projectType: 'application',
      targets: {
        e2e: {
          ...this.getTarget(this.e2eTargetName),
          options: {
            ...this.getTarget(this.e2eTargetName).options,
            protractorConfig: this.convertRootPath(
              this.getTarget(this.e2eTargetName).options.protractorConfig
            ),
          },
        },
      },
      implicitDependencies: [this.appName],
      tags: [],
    };

    // remove e2e target from the app config
    delete this.appTargets[this.e2eTargetName];
    updateProjectConfiguration(this.tree, this.appName, {
      ...this.appConfig,
    });

    // add e2e project config
    addProjectConfiguration(this.tree, this.project.name, {
      ...this.projectConfig,
    });

    if (this.isProjectUsingEsLint) {
      await lintProjectGenerator(this.tree, {
        project: this.project.name,
        linter: 'eslint',
        unitTestRunner: this.options.unitTestRunner,
        tsConfigPaths: [
          joinPathFragments(this.project.newRoot, 'tsconfig.json'),
        ],
        skipFormat: true,
      });
    }
  }

  private async migrateCypressE2eProject(): Promise<void> {
    const oldCypressConfigFilePath = this.getOldCypressConfigFilePath();

    addProjectConfiguration(this.tree, this.project.name, {
      projectType: 'application',
      root: this.project.newRoot,
      sourceRoot: this.project.newSourceRoot,
      targets: {},
      tags: [],
      implicitDependencies: [this.appName],
    });
    const { configurationGenerator } = <typeof import('@nx/cypress')>(
      require('@nx/cypress')
    );
    await configurationGenerator(this.tree, {
      project: this.project.name,
      linter: this.isProjectUsingEsLint ? 'eslint' : 'none',
      skipFormat: true,
      // any target would do, we replace it later with the target existing in the project being migrated
      devServerTarget: `${this.appName}:serve`,
      baseUrl: 'http://localhost:4200',
    });

    const cypressConfigFilePath = this.updateOrCreateCypressConfigFile(
      oldCypressConfigFilePath
    );
    this.updateCypressProjectConfiguration(cypressConfigFilePath);

    // replace the generated tsconfig.json with the project one
    const newTsConfigPath = joinPathFragments(
      this.project.newRoot,
      'tsconfig.json'
    );
    this.tree.delete(newTsConfigPath);
    this.moveFile(
      joinPathFragments(this.project.oldSourceRoot, 'tsconfig.json'),
      newTsConfigPath
    );

    // replace the generated source with the project source
    this.visitFiles(this.project.newSourceRoot, (filePath) => {
      this.tree.delete(filePath);
    });
    this.moveDir(
      this.project.oldSourceRoot,
      joinPathFragments(this.project.newSourceRoot)
    );
  }

  private updateOrCreateCypressConfigFile(configFile: string | null): string {
    if (!configFile) {
      return this.getDefaultCypressConfigFilePath();
    }

    const cypressConfigFilePath = joinPathFragments(
      this.project.newRoot,
      basename(configFile)
    );
    this.updateCypressConfigFile(configFile);
    this.tree.delete(cypressConfigFilePath);
    this.moveFile(configFile, cypressConfigFilePath);

    return cypressConfigFilePath;
  }

  private updateCypressProjectConfiguration(cypressConfigPath: string): void {
    this.projectConfig = readProjectConfiguration(this.tree, this.project.name);

    if (this.isProjectUsingEsLint) {
      // the generated cypress project always generates a "lint" target,
      // in case the app was using a different name for it, we use it
      if (this.lintTargetName && this.lintTargetName !== 'lint') {
        this.projectTargets[this.lintTargetName] = this.projectTargets.lint;
      }
    }

    [this.e2eTargetName, 'cypress-run', 'cypress-open'].forEach((target) => {
      if (this.appTargets[target]) {
        this.projectTargets[target] = this.updateE2eCypressTarget(
          this.appTargets[target],
          cypressConfigPath
        );
      }
    });

    updateProjectConfiguration(this.tree, this.project.name, {
      ...this.projectConfig,
    });

    delete this.appTargets['cypress-run'];
    delete this.appTargets['cypress-open'];
    delete this.appTargets[this.e2eTargetName];
    updateProjectConfiguration(this.tree, this.appName, {
      ...this.appConfig,
    });
  }

  private updateE2eCypressTarget(
    existingTarget: TargetConfiguration,
    cypressConfig: string
  ): TargetConfiguration {
    // `@nx/cypress:cypress` is gone in v24, so the migrated target runs the
    // Cypress CLI directly against the rebased config. `watch` selected the
    // interactive runner, which is `cypress open`.
    const isInteractive = existingTarget.options?.watch === true;
    if (existingTarget.options?.devServerTarget) {
      this.logger.warn(
        `The "devServerTarget" option is not supported by the Cypress CLI. Start "${existingTarget.options.devServerTarget}" separately, or set "baseUrl" in "${cypressConfig}".`
      );
    }

    const updatedTarget: TargetConfiguration = {
      ...existingTarget,
      command: `cypress ${
        isInteractive ? 'open' : 'run'
      } --e2e --config-file ${basename(cypressConfig)}`,
      options: { cwd: dirname(cypressConfig) },
    };
    delete updatedTarget.executor;
    delete updatedTarget.configurations;
    delete updatedTarget.defaultConfiguration;

    return updatedTarget;
  }

  private cypressConfigGlobToNewGlob(
    globPattern: string | undefined
  ): string | undefined {
    return globPattern
      ? globPattern.replace(
          new RegExp(
            `^(\\.\\/|\\/)?${relative(
              this.project.oldRoot,
              this.project.oldSourceRoot
            )}\\/`
          ),
          'src/'
        )
      : undefined;
  }

  private cypressConfigSrcPathToNewPath(
    path: string | undefined
  ): string | undefined {
    return path
      ? joinPathFragments(
          'src',
          relative(
            this.project.oldSourceRoot,
            joinPathFragments(this.project.oldRoot, path)
          )
        )
      : undefined;
  }

  private cypressConfigDistPathToNewPath(
    path: string | undefined
  ): string | undefined {
    return path
      ? joinPathFragments(
          '../../dist/cypress/',
          this.project.newRoot,
          relative(
            this.project.oldSourceRoot,
            joinPathFragments(this.project.oldRoot, path)
          )
        )
      : undefined;
  }

  private updateCypressConfigFile(configFilePath: string): void {
    const { isPropertyAssignment } = ensureTypescript();
    const { tsquery } = require('@nx/devkit/internals/utils');
    const { nxE2EPreset } = require('@nx/cypress/plugins/cypress-preset');
    const cypressPreset: Record<string, unknown> = nxE2EPreset(configFilePath);

    const fileContent = this.tree.read(configFilePath, 'utf-8');
    let sourceFile = tsquery.ast(fileContent);
    const recorder = new FileChangeRecorder(this.tree, configFilePath);

    const defineConfigExpression = tsquery.query(
      sourceFile,
      'CallExpression:has(Identifier[name=defineConfig]) > ObjectLiteralExpression'
    )[0] as ObjectLiteralExpression;

    if (!defineConfigExpression) {
      this.logger.warn(
        `Could not find a "defineConfig" expression in "${configFilePath}". Skipping updating the Cypress configuration.`
      );
      return;
    }

    let e2eNode: PropertyAssignment | undefined;
    let componentNode: PropertyAssignment | undefined;
    const globalConfig: CypressCommonConfig = {};
    defineConfigExpression.forEachChild((node: Node) => {
      if (isPropertyAssignment(node) && node.name.getText() === 'component') {
        componentNode = node;
        return;
      }
      if (isPropertyAssignment(node) && node.name.getText() === 'e2e') {
        e2eNode = node;
        return;
      }

      if (isPropertyAssignment(node)) {
        this.updateCypressConfigNodeValue(recorder, node, globalConfig);
      }
    });

    this.updateCypressComponentConfig(componentNode, recorder);
    this.updateCypressE2EConfig(
      configFilePath,
      defineConfigExpression,
      e2eNode,
      recorder,
      globalConfig,
      cypressPreset
    );

    recorder.applyChanges();
  }

  private updateCypressComponentConfig(
    componentNode: PropertyAssignment | undefined,
    recorder: FileChangeRecorder
  ): void {
    if (!componentNode) {
      return;
    }

    const { isObjectLiteralExpression, isPropertyAssignment } =
      ensureTypescript();
    if (!isObjectLiteralExpression(componentNode.initializer)) {
      this.logger.warn(
        'The automatic migration only supports having an object literal in the "component" option of the Cypress configuration. ' +
          `The configuration won't be updated. Please make sure to update any paths you may have in the "component" option ` +
          'manually to point to the new location.'
      );
      return;
    }

    componentNode.initializer.properties.forEach((node: Node) => {
      if (isPropertyAssignment(node)) {
        this.updateCypressConfigNodeValue(recorder, node);
      }
    });
  }

  private updateCypressE2EConfig(
    configFilePath: string,
    defineConfigNode: ObjectLiteralExpression,
    e2eNode: PropertyAssignment | undefined,
    recorder: FileChangeRecorder,
    { ...globalConfig }: CypressCommonConfig,
    cypressPreset: Record<string, unknown>
  ): void {
    ensureTypescript();
    const { tsquery } = require('@nx/devkit/internals/utils');
    const e2eConfig: Record<string, string | undefined> = {};
    const presetSpreadAssignment = `...nxE2EPreset(__dirname),`;
    if (!e2eNode) {
      // add the e2e node with the preset and properties that need to overwrite
      // the preset
      const e2eAssignment = stripIndents`e2e: {
        ${presetSpreadAssignment}
        ${Object.entries(globalConfig)
          .filter(
            ([key, value]) => !e2eConfig[key] && value !== cypressPreset[key]
          )
          .map(([key, value]) => `${key}: '${value}'`)
          .join(',\n')}
      },`;
      recorder.insertRight(defineConfigNode.getStart() + 1, e2eAssignment);
    } else {
      const { isObjectLiteralExpression, isPropertyAssignment } =
        ensureTypescript();
      if (!isObjectLiteralExpression(e2eNode.initializer)) {
        this.logger.warn(
          'The automatic migration only supports having an object literal in the "e2e" option of the Cypress configuration. ' +
            `The configuration won't be updated. Please make sure to update any paths you might have in the "e2e" option ` +
            'manually to point to the new location.'
        );
        return;
      }

      recorder.insertRight(
        e2eNode.initializer.getStart() + 1,
        presetSpreadAssignment
      );

      e2eNode.initializer.properties.forEach((node: Node) => {
        if (!isPropertyAssignment(node)) {
          return;
        }

        let change: {
          type: 'replace' | 'remove' | 'ignore';
          value?: string;
        } = { type: 'ignore' };
        const property = this.normalizeNodeText(node.name.getText());
        const oldValue = this.normalizeNodeText(node.initializer.getText());
        e2eConfig[property] = oldValue;

        const createChange = (newValue: string | undefined): typeof change => {
          if (newValue === cypressPreset[property]) {
            return { type: 'remove' };
          }

          return { type: 'replace', value: newValue };
        };

        if (
          this.isValidPathLikePropertyWithStringLiteralValue(
            node,
            cypressConfig.srcPaths
          )
        ) {
          const newValue = this.cypressConfigSrcPathToNewPath(oldValue);
          change = createChange(newValue);
        } else if (
          this.isValidPathLikePropertyWithStringLiteralValue(
            node,
            cypressConfig.distPaths
          )
        ) {
          const newValue = this.cypressConfigDistPathToNewPath(oldValue);
          change = createChange(newValue);
        } else if (
          this.isValidPathLikePropertyWithStringLiteralValue(
            node,
            cypressConfig.globPatterns
          )
        ) {
          const newValue = this.cypressConfigGlobToNewGlob(oldValue);
          change = createChange(newValue);
        }

        if (change.type === 'replace') {
          recorder.replace(node.initializer, `'${change.value}'`);
          e2eConfig[property] = change.value;
        } else if (change.type === 'remove') {
          const trailingCommaMatch = recorder.originalContent
            .slice(node.getEnd())
            .match(/^\s*,/);
          if (trailingCommaMatch) {
            recorder.remove(
              node.getFullStart(),
              node.getEnd() + trailingCommaMatch[0].length
            );
          } else {
            recorder.remove(node.getFullStart(), node.getEnd());
          }

          delete e2eConfig[property];
          delete globalConfig[property];
        }
      });

      // add any global config that was present and that would be overwritten
      // by the preset
      Object.entries(globalConfig).forEach(([key, value]) => {
        if (e2eConfig[key] || value === cypressPreset[key]) {
          return;
        }

        recorder.insertRight(
          e2eNode.initializer.getStart() + 1,
          `${key}: '${value}',`
        );
      });
    }

    // apply changes so we can apply AST transformations
    recorder.applyChanges();
    const sourceFile = tsquery.ast(recorder.content);
    insertImport(
      this.tree,
      sourceFile,
      configFilePath,
      'nxE2EPreset',
      '@nx/cypress/plugins/cypress-preset'
    );
    // update recorder with the new content from the file
    recorder.setContentToFileContent();
  }

  private updateCypressConfigNodeValue(
    recorder: FileChangeRecorder,
    node: PropertyAssignment,
    configCollected?: CypressCommonConfig
  ): void {
    let newValue: string | undefined;
    const oldValue = this.normalizeNodeText(node.initializer.getText());

    if (
      this.isValidPathLikePropertyWithStringLiteralValue(
        node,
        cypressConfig.srcPaths
      )
    ) {
      newValue = this.cypressConfigSrcPathToNewPath(oldValue);
    } else if (
      this.isValidPathLikePropertyWithStringLiteralValue(
        node,
        cypressConfig.distPaths
      )
    ) {
      newValue = this.cypressConfigDistPathToNewPath(oldValue);
    } else if (
      this.isValidPathLikePropertyWithStringLiteralValue(
        node,
        cypressConfig.globPatterns
      )
    ) {
      newValue = this.cypressConfigGlobToNewGlob(oldValue);
    }

    if (newValue) {
      recorder.replace(node.initializer, `'${newValue}'`);

      if (configCollected) {
        configCollected[node.name.getText()] = newValue;
      }
    }
  }

  private isValidPathLikePropertyWithStringLiteralValue(
    node: Node,
    properties: string[]
  ): boolean {
    const {
      isPropertyAssignment,
      isStringLiteralLike,
      isTemplateExpression,
      SyntaxKind,
    } = ensureTypescript();
    if (!isPropertyAssignment(node)) {
      // TODO(leo): handle more scenarios (spread assignments, etc)
      return false;
    }

    const property = properties.find((p) => p === node.name.getText());
    if (!property) {
      return false;
    }

    if (
      node.initializer.kind === SyntaxKind.UndefinedKeyword ||
      node.initializer.kind === SyntaxKind.NullKeyword ||
      node.initializer.kind === SyntaxKind.FalseKeyword
    ) {
      return false;
    }

    if (!isStringLiteralLike(node.initializer)) {
      if (isTemplateExpression(node.initializer)) {
        this.logger.warn(
          `The "${node.name.getText()}" in the Cypress configuration file is set to a template expression ("${node.initializer.getText()}"). ` +
            `This is not supported by the automatic migration and its value won't be automatically migrated. ` +
            `Please make sure to update its value to match the new location if needed.`
        );
      } else {
        this.logger.warn(
          `The "${node.name.getText()}" in the Cypress configuration file is not set to a string literal ("${node.initializer.getText()}"). ` +
            `This is not supported by the automatic migration and its value won't be automatically migrated. ` +
            `Please make sure to update its value to match the new location if needed.`
        );
      }

      return false;
    }

    return true;
  }

  private normalizeNodeText(value: string): string {
    return value.replace(/['"`]/g, '');
  }

  private getOldCypressConfigFilePath(): string | null {
    let cypressConfig: string | null;
    const configFileOption = this.getTarget('e2e').options.configFile;
    if (configFileOption === false) {
      cypressConfig = null;
    } else if (typeof configFileOption === 'string') {
      cypressConfig = basename(configFileOption);
    } else {
      cypressConfig = this.findCypressConfigFilePath(this.project.oldRoot);
    }

    return cypressConfig;
  }

  private getDefaultCypressConfigFilePath(): string {
    return joinPathFragments(this.project.newRoot, 'cypress.config.ts');
  }

  private findCypressConfigFilePath(dir: string): string | null {
    // https://docs.cypress.io/guides/references/configuration#Configuration-File
    const possibleFiles = [
      joinPathFragments(dir, 'cypress.config.ts'),
      joinPathFragments(dir, 'cypress.config.js'),
      joinPathFragments(dir, 'cypress.config.mjs'),
      joinPathFragments(dir, 'cypress.config.cjs'),
    ];
    for (const file of possibleFiles) {
      if (this.tree.exists(file)) {
        return file;
      }
    }

    return null;
  }

  private isCypressE2eProject(): boolean {
    return (
      this.getTarget(this.e2eTargetName).executor ===
      '@cypress/schematic:cypress'
    );
  }

  private isProtractorE2eProject(): boolean {
    return (
      this.getTarget(this.e2eTargetName).executor ===
      '@angular-devkit/build-angular:protractor'
    );
  }
}
