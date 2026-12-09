import { formatFiles, installPackagesTask, Tree } from '@nx/devkit/generators';
import { getPackageManagerCommand, PackageManager } from '@nx/devkit/workspace';
import { joinPathFragments } from '@nx/devkit/utils';

import { join } from 'path';
import { Preset } from '../utils/presets';
import { Linter, LinterType } from '../../utils/lint';
import { generateWorkspaceFiles } from './generate-workspace-files';
import { addPresetDependencies, generatePreset } from './generate-preset';
import { execSync } from 'child_process';
import { acknowledgeDeclaredBuildScripts } from '@nx/devkit/internals/workspace';
import { Agent } from '@nx/devkit/internals/generators';
import { getNpmPackageVersion } from '../utils/get-npm-package-version';

interface Schema {
  directory: string;
  name: string;
  appName?: string;
  skipInstall?: boolean;
  style?: string;
  preset: string;
  defaultBase: string;
  framework?: string;
  docker?: boolean;
  js?: boolean;
  nextAppDir?: boolean;
  nextSrcDir?: boolean;
  linter?: Linter | LinterType;
  bundler?: string;
  standaloneApi?: boolean;
  routing?: boolean;
  useReactRouter?: boolean;
  packageManager?: string;
  unitTestRunner?: string;
  e2eTestRunner?: string;
  ssr?: boolean;
  prefix?: string;
  zoneless?: boolean;
  useGitHub?: boolean;
  nxCloud?: 'yes' | 'skip' | 'circleci' | 'github';
  analytics?: boolean;
  formatter?: 'none' | 'prettier' | 'oxfmt';
  workspaces?: boolean;
  workspaceGlobs?: string | string[];
  useProjectJson?: boolean;
  aiAgents?: Agent[] | Agent;
  // Internal: set by create-nx-workspace when scaffolding into the current
  // directory. Skips the generator's empty-directory guard so it can write into
  // a non-empty cwd (existing files that collide with generated files are
  // overwritten).
  skipEmptyDirCheck?: boolean;
}

export interface NormalizedSchema extends Schema {
  presetVersion?: string | null;
  isCustomPreset: boolean;
  nxCloudToken?: string | null;
  workspaceGlobs?: string[];
  aiAgents?: Agent[];
}

export async function newGenerator(tree: Tree, opts: Schema) {
  const options = normalizeOptions(opts);
  validateOptions(options, tree);

  const { token, aiAgentsCallback, presetDependencies } =
    await generateWorkspaceFiles(tree, options);

  options.nxCloudToken = token;

  addPresetDependencies(tree, options, presetDependencies);
  if (options.isCustomPreset && options.presetVersion) {
    // The preset generator only runs after the install below, so the
    // decisions it declares for its dependency tree are recorded here.
    await acknowledgeDeclaredBuildScripts(
      tree,
      options.packageManager as PackageManager,
      options.preset,
      options.presetVersion,
      options.directory
    );
  }

  await formatFiles(tree);

  return async () => {
    if (!options.skipInstall) {
      const pmc = getPackageManagerCommand(
        options.packageManager as PackageManager
      );
      if (pmc.preInstall) {
        execSync(pmc.preInstall, {
          cwd: join(tree.root, options.directory),
          stdio:
            process.env.NX_GENERATE_QUIET === 'true' ? 'ignore' : 'inherit',
          windowsHide: true,
        });
      }
      installPackagesTask(
        tree,
        false,
        options.directory,
        options.packageManager as PackageManager
      );
    }
    // TODO: move all of these into create-nx-workspace
    // The npm preset normally skips the preset generator entirely, which is why
    // `--formatter` used to be dropped for it. Run it when there is a formatter
    // to set up. `schema.json` defaults to `none`, so this fork is taken only
    // when a formatter was actually asked for, which on this preset means an
    // explicit `--formatter`.
    const npmPresetNeedsFormatter =
      options.preset === Preset.NPM &&
      !!options.formatter &&
      options.formatter !== 'none';
    if (
      (options.preset !== Preset.NPM || npmPresetNeedsFormatter) &&
      !options.isCustomPreset
    ) {
      await generatePreset(tree, options);
    }
    // if we move this into create-nx-workspace, we can also easily log things out like nx console install success
    if (aiAgentsCallback) {
      await aiAgentsCallback();
    }
  };
}

export default newGenerator;

function validateOptions(options: Schema, host: Tree) {
  if (
    options.skipInstall &&
    options.preset !== Preset.Apps &&
    options.preset !== Preset.TS &&
    options.preset !== Preset.NPM
  ) {
    throw new Error(`Cannot select a preset when skipInstall is set to true.`);
  }

  if (
    (options.preset === Preset.NodeStandalone ||
      options.preset === Preset.NodeMonorepo) &&
    !options.framework
  ) {
    throw new Error(
      `Cannot generate ${options.preset} without selecting a framework`
    );
  }

  if (
    !options.skipEmptyDirCheck &&
    host.exists(options.name) &&
    !host.isFile(options.name) &&
    host.children(options.name).length > 0
  ) {
    throw new Error(
      `${join(host.root, options.name)} is not an empty directory.`
    );
  }
}

function parsePresetName(input: string): { package: string; version?: string } {
  // If the preset already contains a version in the name
  // -- my-package@2.0.1
  // -- @scope/package@version
  const atIndex = input.indexOf('@', 1); // Skip the beginning @ because it denotes a scoped package.

  if (atIndex > 0) {
    return {
      package: input.slice(0, atIndex),
      version: input.slice(atIndex + 1),
    };
  } else {
    if (!input) {
      throw new Error(`Invalid package name: ${input}`);
    }
    return { package: input };
  }
}

function normalizeOptions(options: Schema): NormalizedSchema {
  const normalized: Partial<NormalizedSchema> = {
    ...options,
    workspaceGlobs: Array.isArray(options.workspaceGlobs)
      ? options.workspaceGlobs
      : options.workspaceGlobs
        ? [options.workspaceGlobs]
        : undefined,
    aiAgents: Array.isArray(options.aiAgents)
      ? options.aiAgents
      : options.aiAgents
        ? [options.aiAgents]
        : undefined,
  };

  if (!options.directory) {
    normalized.directory = normalized.name;
  }

  const parsed = parsePresetName(options.preset);

  normalized.preset = parsed.package;
  // explicitly specified "presetVersion" takes priority over the one from the package name
  normalized.presetVersion ??= parsed.version;

  normalized.isCustomPreset = !Object.values(Preset).includes(
    options.preset as any
  );
  if (normalized.isCustomPreset) {
    normalized.presetVersion =
      process.env['NX_E2E_PRESET_VERSION'] ??
      getNpmPackageVersion(normalized.preset, normalized.presetVersion);
  }

  return normalized as NormalizedSchema;
}
