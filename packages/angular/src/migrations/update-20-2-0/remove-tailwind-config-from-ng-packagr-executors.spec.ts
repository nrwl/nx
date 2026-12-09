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
  type TargetDefaultEntry,
} from '@nx/devkit/workspace';
import * as devkit from '@nx/devkit/generators';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';

// This migration ran before targetDefaults supported the array shape, so
// the test fixtures all use the legacy record shape.
type LegacyNxJson = Omit<NxJsonConfiguration, 'targetDefaults'> & {
  targetDefaults?: Record<string, Partial<TargetConfiguration>>;
};
type ArrayNxJson = Omit<NxJsonConfiguration, 'targetDefaults'> & {
  targetDefaults?: TargetDefaultEntry[];
};
import migration, {
  executors,
} from './remove-tailwind-config-from-ng-packagr-executors';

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

function readLegacyTargetDefaults(tree: Tree) {
  const { targetDefaults } = readJson<LegacyNxJson>(tree, 'nx.json');
  if (!targetDefaults) {
    throw new Error('nx.json has no targetDefaults.');
  }
  return targetDefaults;
}

describe('remove-tailwind-config-from-ng-packagr-executors migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
    vi.spyOn(devkit, 'formatFiles').mockImplementation(() => Promise.resolve());
  });

  it.each(executors)(
    'should remove "tailwindConfig" option from target using the "%s" executor',
    async (executor) => {
      addProjectConfiguration(tree, 'lib1', {
        root: 'libs/lib1',
        targets: {
          build: {
            executor,
            options: {
              project: 'libs/lib1/ng-package.json',
              tailwindConfig: 'libs/lib1/tailwind.config.js',
            },
            configurations: {
              development: {
                tsConfig: 'libs/lib1/tsconfig.lib.json',
                tailwindConfig: 'libs/lib1/tailwind.config.dev.js',
              },
              production: {
                tsConfig: 'libs/lib1/tsconfig.lib.prod.json',
                tailwindConfig: 'libs/lib1/tailwind.config.prod.js',
              },
            },
          },
        },
      });

      await migration(tree);

      const { build } = readTargets(tree, 'lib1');
      const configurations = readConfigurations(build);
      expect(build.options.tailwindConfig).toBeUndefined();
      expect(configurations.development.tailwindConfig).toBeUndefined();
      expect(configurations.production.tailwindConfig).toBeUndefined();
    }
  );

  it.each(executors)(
    'should remove empty objects from target using the "%s" executor',
    async (executor) => {
      addProjectConfiguration(tree, 'lib1', {
        root: 'libs/lib1',
        targets: {
          build: {
            executor,
            options: {
              tailwindConfig: 'libs/lib1/tailwind.config.js',
            },
            configurations: {
              development: {
                tailwindConfig: 'libs/lib1/tailwind.config.dev.js',
              },
              production: {
                tailwindConfig: 'libs/lib1/tailwind.config.prod.js',
              },
            },
          },
        },
      });

      await migration(tree);

      const { build } = readTargets(tree, 'lib1');
      expect(build.options).toBeUndefined();
      expect(build.configurations).toBeUndefined();
    }
  );

  it('should not delete "tailwindConfig" from target not using the relevant executors', async () => {
    addProjectConfiguration(tree, 'lib1', {
      root: 'libs/lib1',
      targets: {
        build: {
          executor: '@org/awesome-plugin:executor',
          options: {
            tailwindConfig: 'libs/lib1/tailwind.config.js',
          },
          configurations: {
            development: {
              tailwindConfig: 'libs/lib1/tailwind.config.dev.js',
            },
            production: {
              tailwindConfig: 'libs/lib1/tailwind.config.prod.js',
            },
          },
        },
      },
    });

    await migration(tree);

    const project = readProjectConfiguration(tree, 'lib1');
    expect(project.targets?.build.options.tailwindConfig).toBe(
      'libs/lib1/tailwind.config.js'
    );
    expect(
      project.targets?.build.configurations?.development.tailwindConfig
    ).toBe('libs/lib1/tailwind.config.dev.js');
    expect(
      project.targets?.build.configurations?.production.tailwindConfig
    ).toBe('libs/lib1/tailwind.config.prod.js');
  });

  it.each(executors)(
    'should delete "tailwindConfig" option in nx.json target defaults for a target with the "%s" executor',
    async (executor) => {
      updateJson<LegacyNxJson>(tree, 'nx.json', (json) => {
        json.targetDefaults = {};
        json.targetDefaults.build = {
          executor,
          options: {
            project: '{projectRoot}/ng-package.json',
            tailwindConfig: '{projectRoot}/tailwind.config.js',
          },
          configurations: {
            development: {
              tsConfig: '{projectRoot}/tsconfig.lib.json',
              tailwindConfig: '{projectRoot}/tailwind.config.dev.js',
            },
            production: {
              tsConfig: '{projectRoot}/tsconfig.lib.prod.json',
              tailwindConfig: '{projectRoot}/tailwind.config.prod.js',
            },
          },
        };
        return json;
      });

      await migration(tree);

      const { build } = readLegacyTargetDefaults(tree);
      const configurations = readConfigurations(build);
      expect(build.options.tailwindConfig).toBeUndefined();
      expect(configurations.development.tailwindConfig).toBeUndefined();
      expect(configurations.production.tailwindConfig).toBeUndefined();
    }
  );

  it.each(executors)(
    'should delete empty target defaults for a target with the "%s" executor',
    async (executor) => {
      updateJson<LegacyNxJson>(tree, 'nx.json', (json) => {
        json.targetDefaults = {};
        json.targetDefaults.build = {
          executor,
          options: {
            tailwindConfig: '{projectRoot}/tailwind.config.js',
          },
          configurations: {
            development: {
              tailwindConfig: '{projectRoot}/tailwind.config.dev.js',
            },
            production: {
              tailwindConfig: '{projectRoot}/tailwind.config.prod.js',
            },
          },
        };
        return json;
      });

      await migration(tree);

      const nxJson = readJson<LegacyNxJson>(tree, 'nx.json');
      expect(nxJson.targetDefaults?.build).toBeUndefined();
    }
  );

  it.each(executors)(
    'should delete "tailwindConfig" option in nx.json target defaults for the "%s" executor',
    async (executor) => {
      updateJson<LegacyNxJson>(tree, 'nx.json', (json) => {
        json.targetDefaults = {};
        json.targetDefaults[executor] = {
          options: {
            project: '{projectRoot}/ng-package.json',
            tailwindConfig: '{projectRoot}/tailwind.config.js',
          },
          configurations: {
            development: {
              tsConfig: '{projectRoot}/tsconfig.lib.json',
              tailwindConfig: '{projectRoot}/tailwind.config.dev.js',
            },
            production: {
              tsConfig: '{projectRoot}/tsconfig.lib.prod.json',
              tailwindConfig: '{projectRoot}/tailwind.config.prod.js',
            },
          },
        };
        return json;
      });

      await migration(tree);

      const targetDefault = readLegacyTargetDefaults(tree)[executor];
      const configurations = readConfigurations(targetDefault);
      expect(targetDefault.options.tailwindConfig).toBeUndefined();
      expect(configurations.development.tailwindConfig).toBeUndefined();
      expect(configurations.production.tailwindConfig).toBeUndefined();
    }
  );

  it.each(executors)(
    'should delete empty target defaults for a target with the "%s" executor',
    async (executor) => {
      updateJson<LegacyNxJson>(tree, 'nx.json', (json) => {
        json.targetDefaults = {};
        json.targetDefaults[executor] = {
          options: {
            tailwindConfig: '{projectRoot}/tailwind.config.js',
          },
          configurations: {
            development: {
              tailwindConfig: '{projectRoot}/tailwind.config.dev.js',
            },
            production: {
              tailwindConfig: '{projectRoot}/tailwind.config.prod.js',
            },
          },
        };
        return json;
      });

      await migration(tree);

      const nxJson = readJson<LegacyNxJson>(tree, 'nx.json');
      expect(nxJson.targetDefaults?.[executor]).toBeUndefined();
    }
  );

  describe('array-shape targetDefaults', () => {
    it.each(executors)(
      'should strip "tailwindConfig" from an executor-keyed array entry for "%s"',
      async (executor) => {
        updateJson<ArrayNxJson>(tree, 'nx.json', (json) => {
          json.targetDefaults = [
            {
              executor,
              options: { tailwindConfig: '{projectRoot}/tailwind.config.js' },
              configurations: {
                development: {
                  tailwindConfig: '{projectRoot}/tailwind.config.dev.js',
                },
              },
            },
          ];
          return json;
        });

        await migration(tree);

        const nxJson = readJson<ArrayNxJson>(tree, 'nx.json');
        // The entry's only payload was tailwindConfig — once stripped the
        // entry has nothing left beyond `executor`, so it gets dropped and
        // the empty `targetDefaults` is removed entirely.
        expect(nxJson.targetDefaults).toBeUndefined();
      }
    );

    it.each(executors)(
      'should keep an entry that retains other options after stripping tailwindConfig (executor "%s")',
      async (executor) => {
        updateJson<ArrayNxJson>(tree, 'nx.json', (json) => {
          json.targetDefaults = [
            {
              target: 'build',
              executor,
              options: {
                project: 'libs/lib1/ng-package.json',
                tailwindConfig: '{projectRoot}/tailwind.config.js',
              },
            },
          ];
          return json;
        });

        await migration(tree);

        const nxJson = readJson<ArrayNxJson>(tree, 'nx.json');
        expect(nxJson.targetDefaults).toEqual([
          {
            target: 'build',
            executor,
            options: { project: 'libs/lib1/ng-package.json' },
          },
        ]);
      }
    );
  });
});
