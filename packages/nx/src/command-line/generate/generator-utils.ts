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
  projects: Record<string, ProjectConfiguration>,
  // The lookUpGenerator result for this collection and generator, if known.
  found?: FoundGenerator
): GeneratorInformation {
  try {
    const {
      generatorsFilePath,
      generatorsJson,
      resolvedCollectionName,
      normalizedGeneratorName,
    } =
      found ??
      readGeneratorsJson(collectionName, generatorName, root, projects);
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

// GeneratorsJson types `extends` as a string, but collections also use lists.
// TODO(v25): widen GeneratorsJson['extends'] to match and drop this type.
type GeneratorsCollectionJson = Omit<GeneratorsJson, 'extends'> & {
  extends?: string | string[];
};

type GeneratorsCollection = {
  collectionName: string;
  generatorsFilePath: string;
  generatorsJson: GeneratorsCollectionJson;
};

type FoundGenerator = {
  generatorsFilePath: string;
  generatorsJson: GeneratorsCollectionJson;
  normalizedGeneratorName: string;
  resolvedCollectionName: string;
};

type GeneratorClaim = { collectionName: string; hidden: boolean };

export function readGeneratorsJson(
  collectionName: string,
  generator: string,
  root: string | null,
  projects: Record<string, ProjectConfiguration>
): FoundGenerator {
  const { generatorsFilePath, found, readVisibleGenerators } = lookUpGenerator(
    collectionName,
    generator,
    root,
    projects
  );
  if (found) {
    return found;
  }

  const suggestionLines = formatSuggestions(
    findClosestMatches(generator, [...readVisibleGenerators().keys()]).map(
      (name) => `${collectionName}:${name}`
    )
  );
  throw new Error(
    [
      `Cannot find generator '${generator}' in ${generatorsFilePath}.`,
      ...(suggestionLines.length ? ['', ...suggestionLines] : []),
    ].join('\n')
  );
}

// Each id names the collection that defines the generator, as
// `nx generate <name>` resolves it. Ids sharing a name keep the given order.
export function getGeneratorSuggestionLines(
  generator: string,
  visibleGeneratorsPerCollection: Map<string, string>[]
): string[] {
  const idsByName = new Map<string, Set<string>>();
  for (const visibleGenerators of visibleGeneratorsPerCollection) {
    for (const [name, definedIn] of visibleGenerators) {
      idsByName.set(
        name,
        (idsByName.get(name) ?? new Set()).add(`${definedIn}:${name}`)
      );
    }
  }
  return formatSuggestions(
    findClosestMatches(generator, [...idsByName.keys()])
      .flatMap((name) => [...idsByName.get(name)!])
      .slice(0, 3)
  );
}

function formatSuggestions(ids: string[]): string[] {
  return ids.length
    ? ['Did you mean one of these?', ...ids.map((id) => `  - ${id}`)]
    : [];
}

export function lookUpGenerator(
  collectionName: string,
  generator: string,
  root: string | null,
  projects: Record<string, ProjectConfiguration>
) {
  const collection = readGeneratorsCollection(collectionName, root, projects);
  const claims = new Map<string, GeneratorClaim>();
  const found = findGenerator(
    collection,
    generator,
    root,
    projects,
    new Set(),
    claims
  );
  return {
    generatorsFilePath: collection.generatorsFilePath,
    found,
    readVisibleGenerators: () => {
      // A match ends the walk early, so walk again with nothing to match.
      if (found) {
        claims.clear();
        findGenerator(collection, undefined, root, projects, new Set(), claims);
      }
      const visibleGenerators = new Map<string, string>();
      for (const [name, claim] of claims) {
        if (!claim.hidden) {
          visibleGenerators.set(name, claim.collectionName);
        }
      }
      return visibleGenerators;
    },
  };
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
    generatorsJson: readJsonFile<GeneratorsCollectionJson>(generatorsFilePath),
  };
}

// A name belongs to the first entry that claims it, so record each name on
// first sight, hidden or not. Without a generator, the walk covers every entry.
function findGenerator(
  { collectionName, generatorsFilePath, generatorsJson }: GeneratorsCollection,
  generator: string | undefined,
  root: string | null,
  projects: Record<string, ProjectConfiguration>,
  visited: Set<string>,
  claims: Map<string, GeneratorClaim>
): FoundGenerator | undefined {
  visited.add(generatorsFilePath);
  const normalizedGeneratorName =
    generator !== undefined &&
    (findFullGeneratorName(generator, generatorsJson.generators) ||
      findFullGeneratorName(generator, generatorsJson.schematics));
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
        if (!claims.has(n)) {
          claims.set(n, { collectionName, hidden: !!entry.hidden });
        }
      }
    }
  }

  const parents =
    typeof generatorsJson.extends === 'string'
      ? [generatorsJson.extends]
      : generatorsJson.extends || [];
  for (const parent of parents) {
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
        claims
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
