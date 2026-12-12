import {
  addDependenciesToPackageJson,
  readJson,
  updateJson,
  writeJson,
  type GeneratorCallback,
  type Tree,
} from '@nx/devkit/generators';
import { detectPackageManager } from '@nx/devkit/workspace';
import { stripIndents } from '@nx/devkit/utils';
import { getLockFileName } from '@nx/devkit/internals/js';
import { prettierConfigFiles } from '@nx/devkit/internals/generators';
import type { Options } from 'prettier';
import { assertNxSupportsFormatters } from './nx-formatter-internals';
import { prettierVersion } from './versions';

export interface ExistingPrettierConfig {
  sourceFilepath: string;
  config: Options;
}

// Prettier v3 (ESM) exposes its API as named exports; v2 (CJS) exposes it under
// `.default` when loaded via `import()`. Return whichever carries the API, or
// null if prettier isn't installed.
async function importPrettier(): Promise<typeof import('prettier') | null> {
  try {
    const imported = await import('prettier');
    return (
      (imported as any).resolveConfig ? imported : (imported as any).default
    ) as typeof import('prettier');
  } catch {
    return null;
  }
}

export async function resolveUserExistingPrettierConfig(): Promise<ExistingPrettierConfig | null> {
  const prettier = await importPrettier();
  if (!prettier) {
    return null;
  }

  try {
    const filepath = await prettier.resolveConfigFile();
    if (!filepath) {
      return null;
    }

    const config = await prettier.resolveConfig(process.cwd(), {
      useCache: false,
      config: filepath,
    });
    if (!config) {
      return null;
    }

    return {
      sourceFilepath: filepath,
      config: config,
    };
  } catch {
    return null;
  }
}

export function generatePrettierSetup(
  tree: Tree,
  options: { skipPackageJson?: boolean; keepExistingVersions?: boolean }
): GeneratorCallback {
  assertNxSupportsFormatters();

  // Imported rather than copied: detection and setup have to agree on this
  // list, or a workspace whose config format is missing from one side gets a
  // second, redundant `.prettierrc` written beside the one it already has.
  if (prettierConfigFiles.every((name) => !tree.exists(name))) {
    writeJson(tree, '.prettierrc', { singleQuote: true });
  }

  if (!tree.exists('.prettierignore')) {
    tree.write(
      '.prettierignore',
      stripIndents`# Add files here to ignore them from prettier formatting
        /dist
        /coverage
        /.nx/cache
        /.nx/workspace-data
        ${getLockFileName(detectPackageManager(tree.root))}
      `
    );
  }

  if (tree.exists('.vscode/extensions.json')) {
    updateJson(tree, '.vscode/extensions.json', (json) => {
      json.recommendations ??= [];
      const extension = 'esbenp.prettier-vscode';
      if (!json.recommendations.includes(extension)) {
        json.recommendations.push(extension);
      }
      return json;
    });
  }

  return options.skipPackageJson
    ? () => {}
    : addDependenciesToPackageJson(
        tree,
        {},
        { prettier: prettierVersion },
        undefined,
        options.keepExistingVersions ?? true
      );
}

export async function resolvePrettierConfigPath(
  tree: Tree
): Promise<string | null> {
  assertNxSupportsFormatters();

  const prettier = await importPrettier();
  if (!prettier) {
    return null;
  }

  const configFilePath = await prettier.resolveConfigFile();
  if (configFilePath) {
    return configFilePath;
  }

  if (!tree) {
    return null;
  }

  // Same shared list as the setup above, so a config this can't see is one the
  // setup would overwrite. The copy this replaced was missing the `.ts`,
  // `.mts` and `.cts` forms.
  // https://prettier.io/docs/configuration
  const filePath = prettierConfigFiles.find((file) => tree.exists(file));
  if (filePath) {
    return filePath;
  }

  // check the package.json file
  const packageJson = readJson(tree, 'package.json');
  if (packageJson.prettier) {
    return 'package.json';
  }

  // check the package.yaml file
  const packageYamlContent = tree.read('package.yaml', 'utf-8');
  if (packageYamlContent !== null) {
    const {
      load,
    }: {
      load: (content: string) => { prettier?: unknown };
    } = require('@zkochan/js-yaml');
    const packageYaml = load(packageYamlContent);
    if (packageYaml.prettier) {
      return 'package.yaml';
    }
  }

  return null;
}
