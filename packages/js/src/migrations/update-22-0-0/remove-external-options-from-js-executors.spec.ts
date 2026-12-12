import {
  addProjectConfiguration,
  readJson,
  readProjectConfiguration,
  updateJson,
  type Tree,
} from '@nx/devkit/generators';
import {
  type NxJsonConfiguration,
  type TargetConfiguration,
} from '@nx/devkit/workspace';
import * as devkit from '@nx/devkit/generators';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import migration, {
  executors,
} from './remove-external-options-from-js-executors';

// Fixtures use the record-shaped targetDefaults (keyed by target name or
// executor) that this migration reads.
type LegacyNxJson = Omit<NxJsonConfiguration, 'targetDefaults'> & {
  targetDefaults?: Record<string, Partial<TargetConfiguration>>;
};

function readTargets(tree: Tree, projectName: string) {
  const { targets } = readProjectConfiguration(tree, projectName);
  if (!targets) {
    throw new Error(`Project "${projectName}" has no targets.`);
  }
  return targets;
}

function readConfigurations(target: Partial<TargetConfiguration>) {
  if (!target.configurations) {
    throw new Error('Target has no configurations.');
  }
  return target.configurations;
}

function readTargetDefaults(tree: Tree) {
  const { targetDefaults } = readJson<LegacyNxJson>(tree, 'nx.json');
  if (!targetDefaults) {
    throw new Error('nx.json has no targetDefaults.');
  }
  return targetDefaults;
}

function readTargetDefault(tree: Tree, key: string) {
  const targetDefault = readTargetDefaults(tree)[key];
  if (!targetDefault) {
    throw new Error(`nx.json has no targetDefaults entry for "${key}".`);
  }
  return targetDefault;
}

describe('remove-external-options-from-js-executors migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
    vi.spyOn(devkit, 'formatFiles').mockImplementation(() => Promise.resolve());
  });

  it.each(executors)(
    'should remove "external" and "externalBuildTargets" options from target using the "%s" executor',
    async (executor) => {
      addProjectConfiguration(tree, 'lib1', {
        root: 'libs/lib1',
        targets: {
          build: {
            executor,
            options: {
              main: 'libs/lib1/src/index.ts',
              outputPath: 'dist/libs/lib1',
              tsConfig: 'libs/lib1/tsconfig.lib.json',
              external: ['react', 'react-dom'],
              externalBuildTargets: ['build', 'build-base'],
            },
            configurations: {
              development: {
                tsConfig: 'libs/lib1/tsconfig.lib.json',
                external: 'all',
                externalBuildTargets: ['build'],
              },
              production: {
                tsConfig: 'libs/lib1/tsconfig.lib.prod.json',
                external: 'none',
                externalBuildTargets: ['build', 'build-prod'],
              },
            },
          },
        },
      });

      await migration(tree);

      const { build } = readTargets(tree, 'lib1');
      const { development, production } = readConfigurations(build);
      expect(build.options.external).toBeUndefined();
      expect(build.options.externalBuildTargets).toBeUndefined();
      expect(development.external).toBeUndefined();
      expect(development.externalBuildTargets).toBeUndefined();
      expect(production.external).toBeUndefined();
      expect(production.externalBuildTargets).toBeUndefined();
    }
  );

  it.each(executors)(
    'should remove empty options object but keep empty configurations from target using the "%s" executor',
    async (executor) => {
      addProjectConfiguration(tree, 'lib1', {
        root: 'libs/lib1',
        targets: {
          build: {
            executor,
            options: {
              external: ['react'],
              externalBuildTargets: ['build'],
            },
            configurations: {
              development: {
                external: 'all',
                externalBuildTargets: ['build'],
              },
              production: {
                external: 'none',
                externalBuildTargets: ['build', 'build-prod'],
              },
            },
          },
        },
      });

      await migration(tree);

      const { build } = readTargets(tree, 'lib1');
      expect(build.options).toBeUndefined();
      // we keep them because users might rely on them, e.g. in scripts, CI, etc.
      expect(build.configurations).toEqual({
        development: {},
        production: {},
      });
    }
  );

  it('should not delete "external" and "externalBuildTargets" from target not using the relevant executors', async () => {
    addProjectConfiguration(tree, 'lib1', {
      root: 'libs/lib1',
      targets: {
        build: {
          executor: '@org/awesome-plugin:executor',
          options: {
            external: ['react'],
            externalBuildTargets: ['build'],
          },
          configurations: {
            development: {
              external: 'all',
              externalBuildTargets: ['build'],
            },
            production: {
              external: 'none',
              externalBuildTargets: ['build', 'build-prod'],
            },
          },
        },
      },
    });

    await migration(tree);

    const project = readProjectConfiguration(tree, 'lib1');
    expect(project.targets?.build?.options?.external).toEqual(['react']);
    expect(project.targets?.build?.options?.externalBuildTargets).toEqual([
      'build',
    ]);
    expect(project.targets?.build?.configurations?.development.external).toBe(
      'all'
    );
    expect(
      project.targets?.build?.configurations?.development.externalBuildTargets
    ).toEqual(['build']);
    expect(project.targets?.build?.configurations?.production.external).toBe(
      'none'
    );
    expect(
      project.targets?.build?.configurations?.production.externalBuildTargets
    ).toEqual(['build', 'build-prod']);
  });

  it.each(executors)(
    'should delete "external" and "externalBuildTargets" options in nx.json target defaults for a target with the "%s" executor',
    async (executor) => {
      updateJson<LegacyNxJson>(tree, 'nx.json', (json) => {
        json.targetDefaults = {};
        json.targetDefaults.build = {
          executor,
          options: {
            main: '{projectRoot}/src/index.ts',
            outputPath: 'dist/{projectRoot}',
            tsConfig: '{projectRoot}/tsconfig.lib.json',
            external: ['react', 'react-dom'],
            externalBuildTargets: ['build'],
          },
          configurations: {
            development: {
              tsConfig: '{projectRoot}/tsconfig.lib.json',
              external: 'all',
              externalBuildTargets: ['build'],
            },
            production: {
              tsConfig: '{projectRoot}/tsconfig.lib.prod.json',
              external: 'none',
              externalBuildTargets: ['build', 'build-prod'],
            },
          },
        };
        return json;
      });

      await migration(tree);

      const build = readTargetDefault(tree, 'build');
      const { development, production } = readConfigurations(build);
      expect(build.options.external).toBeUndefined();
      expect(build.options.externalBuildTargets).toBeUndefined();
      expect(development.external).toBeUndefined();
      expect(development.externalBuildTargets).toBeUndefined();
      expect(production.external).toBeUndefined();
      expect(production.externalBuildTargets).toBeUndefined();
    }
  );

  it.each(executors)(
    'should remove empty options but keep empty configurations for a target with the "%s" executor',
    async (executor) => {
      updateJson<LegacyNxJson>(tree, 'nx.json', (json) => {
        json.targetDefaults = {};
        json.targetDefaults.build = {
          executor,
          options: {
            external: ['react'],
            externalBuildTargets: ['build'],
          },
          configurations: {
            development: {
              external: 'all',
              externalBuildTargets: ['build'],
            },
            production: {
              external: 'none',
              externalBuildTargets: ['build', 'build-prod'],
            },
          },
        };
        return json;
      });

      await migration(tree);

      const build = readTargetDefault(tree, 'build');
      expect(build.options).toBeUndefined();
      // we keep them because users might rely on them, e.g. in scripts, CI, etc.
      // they might be applying them from target defaults
      expect(build.configurations).toEqual({
        development: {},
        production: {},
      });
    }
  );

  it.each(executors)(
    'should delete "external" and "externalBuildTargets" options in nx.json target defaults for the "%s" executor',
    async (executor) => {
      updateJson<LegacyNxJson>(tree, 'nx.json', (json) => {
        json.targetDefaults = {};
        json.targetDefaults[executor] = {
          options: {
            main: '{projectRoot}/src/index.ts',
            outputPath: 'dist/{projectRoot}',
            tsConfig: '{projectRoot}/tsconfig.lib.json',
            external: ['react', 'react-dom'],
            externalBuildTargets: ['build'],
          },
          configurations: {
            development: {
              tsConfig: '{projectRoot}/tsconfig.lib.json',
              external: 'all',
              externalBuildTargets: ['build'],
            },
            production: {
              tsConfig: '{projectRoot}/tsconfig.lib.prod.json',
              external: 'none',
              externalBuildTargets: ['build', 'build-prod'],
            },
          },
        };
        return json;
      });

      await migration(tree);

      const executorDefault = readTargetDefault(tree, executor);
      const { development, production } = readConfigurations(executorDefault);
      expect(executorDefault.options.external).toBeUndefined();
      expect(executorDefault.options.externalBuildTargets).toBeUndefined();
      expect(development.external).toBeUndefined();
      expect(development.externalBuildTargets).toBeUndefined();
      expect(production.external).toBeUndefined();
      expect(production.externalBuildTargets).toBeUndefined();
    }
  );

  it.each(executors)(
    'should only delete target defaults for the "%s" executor when nothing remains after migration',
    async (executor) => {
      updateJson<LegacyNxJson>(tree, 'nx.json', (json) => {
        json.targetDefaults = {
          build: { cache: true },
          [executor]: {
            options: {
              external: ['react'],
              externalBuildTargets: ['build'],
            },
          },
        };
        return json;
      });

      await migration(tree);

      const targetDefaults = readTargetDefaults(tree);
      expect(targetDefaults[executor]).toBeUndefined();
      // sibling defaults are untouched
      expect(targetDefaults.build).toEqual({ cache: true });
    }
  );
});
