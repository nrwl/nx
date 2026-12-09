import '@nx/devkit/internal-testing-utils/mock-project-graph';

import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { Tree, readJson, updateJson } from '@nx/devkit/generators';

import generator from './generator';
import { SetupVerdaccioGeneratorSchema } from './schema';
import { PackageJson } from '@nx/devkit/internals/utils';
import { createRequire } from 'node:module';

const { load }: { load: (content: string) => unknown } =
  createRequire(__filename)('@zkochan/js-yaml');

function readFile(tree: Tree, path: string): string {
  const content = tree.read(path, 'utf-8');
  if (content === null) throw new Error(`${path} not found`);
  return content;
}

describe('setup-verdaccio generator', () => {
  let tree: Tree;
  const options: SetupVerdaccioGeneratorSchema = { skipFormat: false };

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  it('should create .verdaccio/config.yml with the correct registry', async () => {
    await generator(tree, options);
    const config = tree.read('.verdaccio/config.yml', 'utf-8');
    expect(config).toContain('https://registry.npmjs.org');
  });

  it('should enable jwt api tokens so verdaccio 7+ accepts the placeholder auth token', async () => {
    await generator(tree, options);
    const config = load(readFile(tree, '.verdaccio/config.yml'));
    expect(config).toHaveProperty('security', {
      api: { jwt: { sign: { expiresIn: '7d' } } },
    });
  });

  it('should create project.json if it does not exist', async () => {
    await generator(tree, options);
    const config = readJson(tree, 'project.json');
    expect(config).toEqual({
      name: '@proj/source',
      $schema: 'node_modules/nx/schemas/project-schema.json',
      targets: {
        'local-registry': {
          executor: '@nx/js:verdaccio',
          options: {
            port: 4873,
            config: '.verdaccio/config.yml',
            storage: 'tmp/local-registry/storage',
          },
        },
      },
    });
    const packageJson = readJson<PackageJson>(tree, 'package.json');
    expect(packageJson.nx).toEqual({
      includedScripts: [],
    });
  });

  it('should not override existing root project settings from package.json', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.nx = {
        includedScripts: ['test'],
        targets: {
          build: {
            outputs: ['dist'],
          },
        },
      };
      return json;
    });
    await generator(tree, options);
    const config = readJson(tree, 'project.json');
    expect(config).toEqual({
      name: '@proj/source',
      $schema: 'node_modules/nx/schemas/project-schema.json',
      targets: {
        'local-registry': {
          executor: '@nx/js:verdaccio',
          options: {
            port: 4873,
            config: '.verdaccio/config.yml',
            storage: 'tmp/local-registry/storage',
          },
        },
      },
    });
    const packageJson = readJson<PackageJson>(tree, 'package.json');
    expect(packageJson.nx).toEqual({
      includedScripts: ['test'],
      targets: {
        build: {
          outputs: ['dist'],
        },
      },
    });
  });

  it('should add local-registry target to project.json', async () => {
    tree.write('project.json', JSON.stringify({}));
    await generator(tree, options);
    const config = readJson(tree, 'project.json');
    expect(config).toEqual({
      targets: {
        'local-registry': {
          executor: '@nx/js:verdaccio',
          options: {
            port: 4873,
            config: '.verdaccio/config.yml',
            storage: 'tmp/local-registry/storage',
          },
        },
      },
    });
  });

  it('should not override existing local-registry target to project.json if target already exists', async () => {
    tree.write(
      'project.json',
      JSON.stringify({
        targets: {
          'local-registry': {},
        },
      })
    );
    await generator(tree, options);
    const config = readJson(tree, 'project.json');
    expect(config).toEqual({
      targets: {
        'local-registry': {},
      },
    });
  });

  it('should be able to run setup verdaccio multiple times', async () => {
    await generator(tree, options);
    tree.write(
      'project.json',
      JSON.stringify({
        targets: {
          'local-registry': {},
        },
      })
    );
    await generator(tree, options);
    const config = readJson(tree, 'project.json');
    expect(config).toEqual({
      targets: {
        'local-registry': {},
      },
    });
  });

  it('should install verdaccio to devDependencies', async () => {
    await generator(tree, options);
    const packageJson: PackageJson = readJson(tree, 'package.json');
    expect(packageJson.devDependencies).toEqual({
      verdaccio: '^6.3.2',
    });
  });
});
