import { isDeepStrictEqual } from 'node:util';
import type {
  ProjectConfiguration,
  TargetConfiguration,
  Tree,
} from 'nx/src/devkit-exports';
import {
  getProjects,
  readNxJson,
  readProjectConfiguration,
  updateProjectConfiguration,
} from '../../nx/devkit-exports/generators';
import { logger } from '../../nx/devkit-exports/utils';
import {
  mergeTargetConfigurations,
  resolveNxTokensInOptions,
} from '../../nx/devkit-internals/graph-plugins';
import { readTargetDefaultsForTarget } from '../target-defaults-utils';
import { NoTargetsToMigrateError } from './executor-to-plugin-migrator';

type TargetsByProject = Map<string, Record<string, TargetConfiguration>>;

export type TargetOptions = Record<string, unknown>;

export interface UninferredTargetRewrite {
  executors: string[];
  /** Names the tool in warnings, e.g. "Jest". */
  tool: string;
  /** Whether the inference plugin produces this target, given its resolved options. */
  isInferred(
    tree: Tree,
    target: TargetConfiguration,
    project: ProjectConfiguration,
    targetName: string
  ): boolean;
  /** Throws when the target has no equivalent command. */
  toRunCommandsTarget(
    target: TargetConfiguration,
    project: ProjectConfiguration
  ): TargetConfiguration;
}

/**
 * Runs `convert` after turning targets the inference plugin cannot produce into
 * explicit commands. A target that can't be rewritten is held back from the
 * converter, which would switch it to the project's default config, and
 * restored on its executor afterwards. Scoped to `project` when given.
 */
export async function convertWithUninferredTargetsRewritten(
  tree: Tree,
  rewrite: UninferredTargetRewrite,
  convert: () => Promise<unknown>,
  project?: string
): Promise<void> {
  const { heldBack, rewritten } = rewriteUninferredTargets(
    tree,
    rewrite,
    project
  );
  try {
    await convert();
  } catch (error) {
    // The rewrite already converted every target the converter would have seen
    if (!(error instanceof NoTargetsToMigrateError && rewritten > 0)) {
      throw error;
    }
  } finally {
    restoreTargets(tree, heldBack);
  }
}

function rewriteUninferredTargets(
  tree: Tree,
  rewrite: UninferredTargetRewrite,
  onlyProject: string | undefined
): { heldBack: TargetsByProject; rewritten: number } {
  const targetDefaults = readNxJson(tree)?.targetDefaults;
  const heldBackByProject: TargetsByProject = new Map();
  let rewritten = 0;
  for (const [projectName, project] of getProjects(tree)) {
    if (onlyProject && projectName !== onlyProject) {
      continue;
    }
    const heldBack: Record<string, TargetConfiguration> = {};
    let changed = false;
    const targets = project.targets ?? {};
    for (const [targetName, target] of Object.entries(targets)) {
      const executor = target.executor;
      if (executor === undefined || !rewrite.executors.includes(executor)) {
        continue;
      }
      const readDefaults = (executor: string) =>
        readTargetDefaultsForTarget(targetName, targetDefaults, executor, {
          projectName,
          projectNode: { name: projectName, type: 'lib', data: project },
        });
      let uninferred = false;
      try {
        const executorDefaults = readDefaults(executor);
        const resolved = resolveTarget(
          target,
          executorDefaults,
          project,
          `${projectName}:${targetName}`
        );
        if (rewrite.isInferred(tree, resolved, project, targetName)) {
          continue;
        }
        uninferred = true;
        const runCommandsTarget = rewrite.toRunCommandsTarget(
          resolved,
          project
        );
        assertDefaultsKeepTarget(
          runCommandsTarget,
          readDefaults('nx:run-commands')
        );
        targets[targetName] = runCommandsTarget;
        rewritten++;
        changed = true;
      } catch (error) {
        logger.warn(
          `Could not rewrite target "${targetName}" in project "${projectName}" to run ${rewrite.tool} with its config file: ${String(error)}`
        );
        if (uninferred) {
          heldBack[targetName] = target;
          delete targets[targetName];
          changed = true;
        }
      }
    }
    if (changed) {
      updateProjectConfiguration(tree, projectName, project);
    }
    if (Object.keys(heldBack).length) {
      heldBackByProject.set(projectName, heldBack);
    }
  }
  return { heldBack: heldBackByProject, rewritten };
}

/**
 * The project's target merged with the target defaults its executor receives,
 * with Nx tokens resolved.
 */
export function readResolvedTarget(
  tree: Tree,
  projectName: string,
  targetName: string
): TargetConfiguration {
  return resolveProjectTarget(
    tree,
    readProjectConfiguration(tree, projectName),
    targetName
  );
}

export function resolveProjectTarget(
  tree: Tree,
  project: ProjectConfiguration,
  targetName: string
): TargetConfiguration {
  const target = project.targets?.[targetName];
  const projectName = project.name;
  if (!target || !projectName) {
    throw new Error(
      `Cannot resolve target "${targetName}" of the project at ${project.root}.`
    );
  }
  const defaults = readTargetDefaultsForTarget(
    targetName,
    readNxJson(tree)?.targetDefaults,
    target.executor,
    {
      projectName,
      projectNode: { name: projectName, type: 'lib', data: project },
    }
  );
  return resolveTarget(
    target,
    defaults,
    project,
    `${projectName}:${targetName}`
  );
}

function restoreTargets(tree: Tree, targetsByProject: TargetsByProject) {
  for (const [projectName, targets] of targetsByProject) {
    // Read again to keep what the converter did to sibling targets
    const project = readProjectConfiguration(tree, projectName);
    project.targets = { ...project.targets, ...targets };
    updateProjectConfiguration(tree, projectName, project);
  }
}

/**
 * The target merged with the defaults the removed executor received, with Nx
 * tokens resolved.
 */
function resolveTarget(
  target: TargetConfiguration,
  defaults: Partial<TargetConfiguration> | null,
  project: ProjectConfiguration,
  key: string
): TargetConfiguration {
  const resolved = mergeTargetConfigurations(
    structuredClone(target),
    structuredClone(defaults ?? {})
  );
  if (resolved.options) {
    resolved.options = resolveNxTokensInOptions(resolved.options, project, key);
  }
  const configurations = resolved.configurations ?? {};
  for (const name of Object.keys(configurations)) {
    configurations[name] = resolveNxTokensInOptions(
      configurations[name],
      project,
      `${key}:${name}`
    );
  }
  return resolved;
}

/**
 * The defaults that apply to nx:run-commands still apply to the rewritten
 * target at run time, untranslated. They must not change it.
 */
function assertDefaultsKeepTarget(
  target: TargetConfiguration,
  runCommandsDefaults: Partial<TargetConfiguration> | null
) {
  if (!runCommandsDefaults) {
    return;
  }
  if (
    !isDeepStrictEqual(
      withDefaults(target, runCommandsDefaults),
      withDefaults(target, {})
    )
  ) {
    throw new Error(
      'The target defaults that apply to nx:run-commands targets would change it.'
    );
  }
}

// Resolves '...' spreads too, and drops the undefined values the merge leaves
function withDefaults(
  target: TargetConfiguration,
  defaults: Partial<TargetConfiguration>
) {
  return JSON.parse(
    JSON.stringify(
      mergeTargetConfigurations(
        structuredClone(target),
        structuredClone(defaults),
        undefined,
        undefined,
        undefined,
        false
      )
    )
  );
}

// Relative, and left unchanged by sh, cmd.exe and nx:run-commands
export function isPlainPath(value: unknown): value is string {
  return typeof value === 'string' && /^[\w@+.-][\w@+./-]*$/.test(value);
}

export function assertAcceptedOptions(
  options: TargetOptions,
  accepted: Map<string, (value: unknown) => boolean>
): void {
  for (const [name, value] of Object.entries(options ?? {})) {
    if (!accepted.get(name)?.(value)) {
      throw new Error(
        `The rewrite does not accept the "${name}" option set to ${JSON.stringify(value)}.`
      );
    }
  }
}

export function optionsFor(
  target: TargetConfiguration,
  configuration?: string
): TargetOptions {
  if (!configuration) {
    return { ...target.options };
  }
  if (!target.configurations) {
    throw new Error(`The target has no "${configuration}" configuration.`);
  }
  return {
    ...target.options,
    ...target.configurations[configuration],
  };
}

/** Throws when an output reads an option whose value the rewrite changes. */
export function assertOutputOptionsKept(
  before: TargetConfiguration,
  after: TargetConfiguration
): void {
  const outputOptions = [
    ...(after.outputs ?? []).join(' ').matchAll(/\{options\.(\w+)/g),
  ].map(([, name]) => name);
  for (const name of [undefined, ...Object.keys(before.configurations ?? {})]) {
    const beforeOptions = optionsFor(before, name);
    const afterOptions = optionsFor(after, name);
    const changed = outputOptions.find(
      (option) =>
        !isDeepStrictEqual(beforeOptions[option], afterOptions[option])
    );
    if (changed) {
      throw new Error(
        `An output reads the "${changed}" option, which the rewrite changes.`
      );
    }
  }
}
