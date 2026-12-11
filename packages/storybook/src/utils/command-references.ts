import {
  getProjects,
  readJson,
  readNxJson,
  type Tree,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { type TargetConfiguration } from '@nx/devkit/workspace';

/**
 * Names the targets, `targetDefaults` entries and package.json scripts whose
 * commands or arguments contain `text`. Reads the scripts of the root
 * package.json, of each project `getProjects` lists and of `extraManifests`.
 */
export function findCommandsContaining(
  tree: Tree,
  text: string,
  extraManifests: string[] = []
): string[] {
  const contains = (command: string) => command.includes(text);
  const references: string[] = [];
  const manifests = new Set(['package.json']);
  for (const [projectName, project] of getProjects(tree)) {
    manifests.add(joinPathFragments(project.root, 'package.json'));
    for (const [targetName, target] of Object.entries(project.targets ?? {})) {
      if (getCommands(target).some(contains)) {
        references.push(`the "${projectName}:${targetName}" target`);
      }
    }
  }
  for (const [key, value] of Object.entries(
    readNxJson(tree)?.targetDefaults ?? {}
  )) {
    const entries = Array.isArray(value) ? value : [value];
    if (entries.some((entry) => getCommands(entry).some(contains))) {
      references.push(`targetDefaults["${key}"] in nx.json`);
    }
  }
  for (const path of extraManifests) {
    manifests.add(path);
  }
  for (const path of manifests) {
    if (!tree.exists(path)) {
      continue;
    }
    for (const [scriptName, script] of Object.entries<unknown>(
      readJson(tree, path).scripts ?? {}
    )) {
      if (typeof script === 'string' && contains(script)) {
        references.push(`the "${scriptName}" script in ${path}`);
      }
    }
  }
  return references;
}

function getCommands(target: TargetConfiguration): string[] {
  const commands: unknown[] = [target.command];
  for (const options of [
    target.options,
    ...Object.values(target.configurations ?? {}),
  ]) {
    for (const list of [options?.command, options?.commands, options?.args]) {
      if (typeof list === 'string') {
        commands.push(list);
      } else if (Array.isArray(list)) {
        commands.push(
          ...list.map((entry: unknown) =>
            typeof entry === 'object' && entry !== null && 'command' in entry
              ? entry.command
              : entry
          )
        );
      }
    }
  }
  return commands.filter(
    (command): command is string => typeof command === 'string'
  );
}
