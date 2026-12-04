import { dirname, join } from 'path';
import {
  Generator,
  GeneratorCallback,
  GeneratorsJson,
  GeneratorsJsonEntry,
} from '../../config/misc-interfaces';
import { ProjectConfiguration } from '../../config/workspace-json-project-json';
import {
  getImplementationFactory,
  resolveSchema,
} from '../../config/schema-utils';
import { readJsonFile } from '../../utils/fileutils';
import { readPluginPackageJson } from '../../project-graph/plugins';
import { getNxRequirePaths } from '../../utils/installation-directory';
import { findClosestMatches } from '../../utils/string-similarity';

export type GeneratorInformation = {
  resolvedCollectionName: string;
  normalizedGeneratorName: string;
  schema: any;
  implementationFactory: () => Generator<unknown>;
  isNgCompat: boolean;
  isNxGenerator: boolean;
  generatorConfiguration: GeneratorsJsonEntry & {
    aliases: string[];
    hidden: boolean;
  };
};

export function getGeneratorInformation(
  collectionName: string,
  generatorName: string,
  root: string | null,
  projects: Record<string, ProjectConfiguration>
): GeneratorInformation {
  try {
    const {
      generatorsFilePath,
      generatorsJson,
      resolvedCollectionName,
      normalizedGeneratorName,
    } = readGeneratorsJson(collectionName, generatorName, root, projects);
    const generatorsDir = dirname(generatorsFilePath);
    const generatorConfig =
      generatorsJson.generators?.[normalizedGeneratorName] ||
      generatorsJson.schematics?.[normalizedGeneratorName];
    if (!generatorConfig) {
      throw new Error(
        `Cannot find generator '${normalizedGeneratorName}' in ${generatorsFilePath}.`
      );
    }
    const isNgCompat = !generatorsJson.generators?.[normalizedGeneratorName];
    const schemaPath = resolveSchema(
      generatorConfig.schema,
      generatorsDir,
      collectionName,
      projects
    );
    const schema = readJsonFile(schemaPath);
    if (!schema.properties || typeof schema.properties !== 'object') {
      schema.properties = {};
    }
    const implementation =
      generatorConfig.implementation || generatorConfig.factory;
    if (!implementation) {
      throw new Error(
        `Generator '${normalizedGeneratorName}' has no implementation or factory.`
      );
    }
    generatorConfig.implementation = implementation;
    const implementationFactory = getImplementationFactory<Generator>(
      implementation,
      generatorsDir,
      collectionName,
      projects
    );
    const normalizedGeneratorConfiguration: GeneratorInformation['generatorConfiguration'] =
      {
        ...generatorConfig,
        aliases: generatorConfig.aliases ?? [],
        hidden: !!generatorConfig.hidden,
      };
    return {
      resolvedCollectionName,
      normalizedGeneratorName,
      schema,
      implementationFactory,
      isNgCompat,
      isNxGenerator: !isNgCompat,
      generatorConfiguration: normalizedGeneratorConfiguration,
    };
  } catch (e) {
    throw new Error(
      `Unable to resolve ${collectionName}:${generatorName}.\n${
        e instanceof Error
          ? process.env.NX_VERBOSE_LOGGING === 'true'
            ? e.stack
            : e.message
          : String(e)
      }`
    );
  }
}

type GeneratorsCollection = {
  collectionName: string;
  generatorsFilePath: string;
  generatorsJson: GeneratorsJson;
};

type FoundGenerator = {
  generatorsFilePath: string;
  generatorsJson: GeneratorsJson;
  normalizedGeneratorName: string;
  resolvedCollectionName: string;
};

export function readGeneratorsJson(
  collectionName: string,
  generator: string,
  root: string | null,
  projects: Record<string, ProjectConfiguration>
): FoundGenerator {
  const collection = readGeneratorsCollection(collectionName, root, projects);
  const resolvesToHidden = new Map<string, boolean>();
  const found = findGenerator(
    collection,
    generator,
    root,
    projects,
    new Set(),
    resolvesToHidden
  );
  if (found) {
    return found;
  }

  const suggestions = findClosestMatches(
    generator,
    [...resolvesToHidden].filter(([, hidden]) => !hidden).map(([name]) => name)
  );
  throw new Error(
    [
      `Cannot find generator '${generator}' in ${collection.generatorsFilePath}.`,
      ...(suggestions.length
        ? [
            '',
            'Did you mean one of these?',
            ...suggestions.map((s) => `  - ${collectionName}:${s}`),
          ]
        : []),
    ].join('\n')
  );
}

function readGeneratorsCollection(
  collectionName: string,
  root: string | null,
  projects: Record<string, ProjectConfiguration>
): GeneratorsCollection {
  let generatorsFilePath;
  if (collectionName.endsWith('.json')) {
    generatorsFilePath = require.resolve(collectionName, {
      paths: root
        ? [...getNxRequirePaths(root), __dirname]
        : [...getNxRequirePaths(), __dirname],
    });
  } else {
    const { json: packageJson, path: packageJsonPath } = readPluginPackageJson(
      collectionName,
      projects,
      root
        ? [...getNxRequirePaths(root), __dirname]
        : [...getNxRequirePaths(), __dirname]
    );
    const generatorsFile = packageJson.generators ?? packageJson.schematics;

    if (!generatorsFile) {
      throw new Error(
        `The "${collectionName}" package does not support Nx generators.`
      );
    }

    generatorsFilePath = require.resolve(
      join(dirname(packageJsonPath), generatorsFile)
    );
  }
  return {
    collectionName,
    generatorsFilePath,
    generatorsJson: readJsonFile<GeneratorsJson>(generatorsFilePath),
  };
}

// A name belongs to the first entry that claims it, so record each name on
// first sight, hidden or not.
function findGenerator(
  { collectionName, generatorsFilePath, generatorsJson }: GeneratorsCollection,
  generator: string,
  root: string | null,
  projects: Record<string, ProjectConfiguration>,
  visited: Set<string>,
  resolvesToHidden: Map<string, boolean>
): FoundGenerator | undefined {
  visited.add(generatorsFilePath);
  const normalizedGeneratorName =
    findFullGeneratorName(generator, generatorsJson.generators) ||
    findFullGeneratorName(generator, generatorsJson.schematics);
  if (normalizedGeneratorName) {
    return {
      generatorsFilePath,
      generatorsJson,
      normalizedGeneratorName,
      resolvedCollectionName: collectionName,
    };
  }

  for (const generators of [
    generatorsJson.generators,
    generatorsJson.schematics,
  ]) {
    for (const [name, entry] of Object.entries(generators ?? {})) {
      for (const n of [name, ...(entry.aliases ?? [])]) {
        if (!resolvesToHidden.has(n)) {
          resolvesToHidden.set(n, !!entry.hidden);
        }
      }
    }
  }

  for (const parent of generatorsJson.extends || []) {
    try {
      const parentCollection = readGeneratorsCollection(parent, root, projects);
      if (visited.has(parentCollection.generatorsFilePath)) {
        continue;
      }
      const found = findGenerator(
        parentCollection,
        generator,
        root,
        projects,
        visited,
        resolvesToHidden
      );
      if (found) {
        return found;
      }
    } catch {}
  }
}

function findFullGeneratorName(
  name: string,
  generators: { [name: string]: { aliases?: string[] } } | undefined
) {
  if (generators) {
    for (let [key, data] of Object.entries<{ aliases?: string[] }>(
      generators
    )) {
      if (
        key === name ||
        (data.aliases && (data.aliases as string[]).includes(name))
      ) {
        return key;
      }
    }
  }
}

export async function runGeneratorCallback(result: unknown): Promise<void> {
  const callback =
    result && typeof result === 'object'
      ? (result as { callback?: GeneratorCallback }).callback
      : result;
  if (typeof callback === 'function') {
    await callback();
  }
}
