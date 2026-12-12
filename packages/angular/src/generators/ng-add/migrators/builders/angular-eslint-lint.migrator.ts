import type {
  ProjectConfiguration,
  TargetConfiguration,
} from '@nx/devkit/workspace';
import type { Tree } from '@nx/devkit/generators';
import { joinPathFragments, offsetFromRoot } from '@nx/devkit/utils';
import { updateJson, updateProjectConfiguration } from '@nx/devkit/generators';
import { dirname } from 'path';
import type { Logger, ProjectMigrationInfo } from '../../utilities';
import { replacePathPrefix } from '../migrator';
import { BuilderMigrator } from './builder.migrator';

export class AngularEslintLintMigrator extends BuilderMigrator {
  constructor(
    tree: Tree,
    project: ProjectMigrationInfo,
    projectConfig: ProjectConfiguration,
    logger: Logger
  ) {
    super(
      tree,
      ['@angular-eslint/builder:lint'],
      'eslint',
      project,
      projectConfig,
      logger
    );
  }

  override migrate(): void {
    if (this.skipMigration) {
      return;
    }

    for (const [name, target] of this.targets) {
      const oldEsLintConfigPath: string =
        target.options?.eslintConfig ??
        joinPathFragments(this.project.oldRoot, '.eslintrc.json');
      const newEsLintConfigPath = this.convertRootPath(oldEsLintConfigPath);

      this.moveProjectRootFile(oldEsLintConfigPath);
      this.updateTargetConfiguration(
        name,
        target,
        oldEsLintConfigPath,
        newEsLintConfigPath
      );
      this.updateEsLintConfig(oldEsLintConfigPath, newEsLintConfigPath);
      this.updateCacheableOperations([name]);
    }

    if (!this.targets.size && this.projectConfig.root === '') {
      // there could still be a .eslintrc.json file in the root
      // so move to new location
      const eslintConfig = '.eslintrc.json';
      if (this.tree.exists(eslintConfig)) {
        this.logger.info(
          'No "lint" target was found, but an ESLint config file was found in the project root. The file will be moved to the new location.'
        );
        this.moveProjectRootFile(eslintConfig);
      }
    }
  }

  private async updateTargetConfiguration(
    targetName: string,
    target: TargetConfiguration,
    oldEsLintConfigPath: string,
    newEsLintConfigPath: string
  ): Promise<void> {
    if (!target.options) {
      this.logger.warn(
        `The target "${targetName}" is not specifying any options. Skipping updating the target configuration.`
      );
      return;
    }

    const existEsLintConfigPath = this.tree.exists(newEsLintConfigPath);
    if (!existEsLintConfigPath) {
      this.logger.warn(
        `The ESLint config file "${oldEsLintConfigPath}" could not be found. Skipping updating the file.`
      );
    }

    target.options.eslintConfig =
      target.options.eslintConfig && newEsLintConfigPath;
    target.options.lintFilePatterns =
      target.options.lintFilePatterns &&
      target.options.lintFilePatterns.map((pattern: string) => {
        // replace the old source root with the new root, we want to lint all
        // matching files in the project, not just the ones in the source root
        const newPattern =
          replacePathPrefix(
            pattern,
            this.project.oldSourceRoot,
            this.project.newRoot
          ) ??
          replacePathPrefix(
            pattern,
            this.project.oldRoot,
            this.project.newRoot
          );
        if (newPattern !== undefined) {
          return newPattern;
        }

        // do nothing, warn about the pattern
        this.logger.warn(
          `The lint file pattern "${pattern}" specified in the "${targetName}" target is not contained in the project root or source root. The pattern will not be updated.`
        );

        return pattern;
      });

    // `@nx/eslint:lint` is gone in v24, so the migrated target runs the ESLint
    // CLI directly. Patterns were rebased onto the new project root above.
    const eslintConfig = target.options.eslintConfig && newEsLintConfigPath;
    const patterns: string[] = target.options.lintFilePatterns ?? [];
    delete target.executor;
    delete target.options;
    target.command = [
      'eslint',
      ...(eslintConfig ? ['--config', eslintConfig] : []),
      // Quoted so ESLint, not the shell, expands the globs: sh has no globstar.
      ...patterns.map((pattern) => `"${pattern}"`),
    ].join(' ');

    updateProjectConfiguration(this.tree, this.project.name, {
      ...this.projectConfig,
    });
  }

  private updateEsLintConfig(
    oldEsLintConfigPath: string,
    newEsLintConfigPath: string
  ): void {
    if (!this.tree.exists(newEsLintConfigPath)) {
      return;
    }

    updateJson(this.tree, newEsLintConfigPath, (json) => {
      delete json.root;
      json.ignorePatterns = ['!**/*'];

      const rootEsLintConfigRelativePath = joinPathFragments(
        offsetFromRoot(this.projectConfig.root),
        '.eslintrc.json'
      );
      if (Array.isArray(json.extends)) {
        json.extends = json.extends.map((extend: string) =>
          this.convertEsLintConfigExtendToNewPath(oldEsLintConfigPath, extend)
        );

        // it might have not been extending from the root config, make sure it does
        if (!json.extends.includes(rootEsLintConfigRelativePath)) {
          json.extends.unshift(rootEsLintConfigRelativePath);
        }
      } else {
        json.extends = rootEsLintConfigRelativePath;
      }

      json.overrides?.forEach(
        (override: { parserOptions?: { project?: unknown } }) => {
          if (!override.parserOptions?.project) {
            return;
          }

          override.parserOptions.project = [
            `${this.projectConfig.root}/tsconfig.*?.json`,
          ];
        }
      );

      return json;
    });
  }

  private convertEsLintConfigExtendToNewPath(
    eslintConfigPath: string,
    extendPath: string
  ): string {
    if (!extendPath.startsWith('..')) {
      // we only need to adjust paths that are on a different directory, files
      // in the same directory are moved together so their relative paths are
      // not changed
      return extendPath;
    }

    return joinPathFragments(
      offsetFromRoot(this.project.newRoot),
      dirname(eslintConfigPath),
      extendPath
    );
  }
}
