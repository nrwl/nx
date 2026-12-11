import {
  getProjects,
  readNxJson,
  type Tree,
  updateNxJson,
  updateProjectConfiguration,
} from '@nx/devkit/generators';
import { joinPathFragments, logger } from '@nx/devkit/utils';
import {
  type PluginConfiguration,
  type TargetConfiguration,
} from '@nx/devkit/workspace';
import { findPluginForConfigFile } from '@nx/devkit/internals/graph-plugins';
import { findCommandsContaining } from '../../../utils/command-references';
import { getConfigFilePath } from '../../convert-to-inferred/lib/utils';

const storybookPlugin = '@nx/storybook/plugin';

const angularBuilders = new Set([
  '@storybook/angular:start-storybook',
  '@storybook/angular:build-storybook',
]);

type PreviewUrlOption = 'previewUrl' | 'preview-url';

/**
 * Storybook 11 removed the `--preview-url` flag and the Angular builders'
 * `previewUrl` option, and fails on both. Removes the Angular option, and the
 * `preview-url` option where `convert-to-inferred` wrote it: the targets the
 * plugin infers and the `targetDefaults` entries filtered to the plugin.
 * Returns the targets, `targetDefaults` entries and scripts that still set
 * either, reading the scripts of `extraManifests` too.
 */
export async function removePreviewUrl(
  tree: Tree,
  extraManifests: string[]
): Promise<string[]> {
  const nxJson = readNxJson(tree);
  const updatedTargets: string[] = [];

  for (const [projectName, project] of getProjects(tree)) {
    const inferredTargetNames = await getInferredTargetNames(
      tree,
      project.root
    );
    let updated = false;
    for (const [targetName, target] of Object.entries(project.targets ?? {})) {
      let option: PreviewUrlOption | undefined;
      if (target.executor !== undefined) {
        option = angularBuilders.has(target.executor)
          ? 'previewUrl'
          : undefined;
      } else if (
        !setsExecutorOrCommand(target) &&
        inferredTargetNames.has(targetName)
      ) {
        option = 'preview-url';
      }
      if (option && removeOption(target, option)) {
        updated = true;
        updatedTargets.push(`${projectName}:${targetName}`);
      }
    }
    if (updated) {
      updateProjectConfiguration(tree, projectName, project);
    }
  }

  const registeredTargetNames = new Set(
    (nxJson?.plugins ?? []).filter(isStorybookPlugin).flatMap(getTargetNames)
  );
  let nxJsonUpdated = false;
  for (const [key, value] of Object.entries(nxJson?.targetDefaults ?? {})) {
    for (const entry of Array.isArray(value) ? value : [value]) {
      let option: PreviewUrlOption | undefined;
      if (
        [key, entry.executor, entry.filter?.executor].some(
          (executor) => executor !== undefined && angularBuilders.has(executor)
        )
      ) {
        option = 'previewUrl';
      } else if (
        entry.filter?.plugin === storybookPlugin &&
        !setsExecutorOrCommand(entry) &&
        registeredTargetNames.has(key)
      ) {
        option = 'preview-url';
      }
      if (option && removeOption(entry, option)) {
        nxJsonUpdated = true;
        updatedTargets.push(`targetDefaults["${key}"]`);
      }
    }
  }
  if (nxJsonUpdated) {
    updateNxJson(tree, nxJson!);
  }

  if (updatedTargets.length) {
    logger.info(
      `Removed the preview URL option, which Storybook 11 no longer supports, from: ${updatedTargets.join(', ')}.`
    );
  }

  return [
    ...new Set([
      ...findCommandsContaining(tree, '--preview-url', extraManifests),
      ...findPreviewUrlOptions(tree),
    ]),
  ];
}

function isStorybookPlugin(plugin: PluginConfiguration): boolean {
  return (
    (typeof plugin === 'string' ? plugin : plugin.plugin) === storybookPlugin
  );
}

// The serve and build targets, whose commands take the flag.
function getTargetNames(plugin: PluginConfiguration): string[] {
  const options: Record<string, any> =
    (typeof plugin === 'string' ? undefined : plugin.options) ?? {};
  return [
    options.serveStorybookTargetName ?? 'storybook',
    options.buildStorybookTargetName ?? 'build-storybook',
  ];
}

async function getInferredTargetNames(
  tree: Tree,
  projectRoot: string
): Promise<Set<string>> {
  const mainConfigPath = getConfigFilePath(
    tree,
    joinPathFragments(projectRoot, '.storybook')
  );
  const plugin = mainConfigPath
    ? await findPluginForConfigFile(tree, storybookPlugin, mainConfigPath)
    : undefined;
  return new Set(plugin ? getTargetNames(plugin) : []);
}

function getOptionSets(
  target: Partial<TargetConfiguration>
): Record<string, any>[] {
  return [target.options, ...Object.values(target.configurations ?? {})].filter(
    (options): options is Record<string, any> => !!options
  );
}

// Without these, the options extend the target the plugin infers.
function setsExecutorOrCommand(target: Partial<TargetConfiguration>): boolean {
  return (
    target.executor !== undefined ||
    target.command !== undefined ||
    getOptionSets(target).some(
      (options) => 'command' in options || 'commands' in options
    )
  );
}

function removeOption(
  target: Partial<TargetConfiguration>,
  option: PreviewUrlOption
): boolean {
  let removed = false;
  for (const options of getOptionSets(target)) {
    if (option in options) {
      delete options[option];
      removed = true;
    }
  }
  return removed;
}

// run-commands passes a `preview-url` option on as the flag. A `previewUrl`
// option without an executor can merge into an Angular builder target.
function findPreviewUrlOptions(tree: Tree): string[] {
  const setsOption = (
    target: Partial<TargetConfiguration>,
    hasExecutor: boolean
  ) =>
    getOptionSets(target).some(
      (options) =>
        'preview-url' in options || (!hasExecutor && 'previewUrl' in options)
    );
  const references: string[] = [];
  for (const [projectName, project] of getProjects(tree)) {
    for (const [targetName, target] of Object.entries(project.targets ?? {})) {
      if (setsOption(target, target.executor !== undefined)) {
        references.push(`the "${projectName}:${targetName}" target`);
      }
    }
  }
  for (const [key, value] of Object.entries(
    readNxJson(tree)?.targetDefaults ?? {}
  )) {
    const entries = Array.isArray(value) ? value : [value];
    if (
      entries.some((entry) =>
        setsOption(
          entry,
          key.includes(':') ||
            entry.executor !== undefined ||
            entry.filter?.executor !== undefined
        )
      )
    ) {
      references.push(`targetDefaults["${key}"] in nx.json`);
    }
  }
  return references;
}
