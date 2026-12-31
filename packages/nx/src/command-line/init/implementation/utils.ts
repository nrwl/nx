import { execSync } from 'child_process';
import { join } from 'path';
import { gte } from 'semver';

import {
  NxJsonConfiguration,
  TargetDefaultEntry,
  TargetDefaults,
} from '../../../config/nx-json';
import {
  fileExists,
  readJsonFile,
  writeJsonFile,
} from '../../../utils/fileutils';
import { output } from '../../../utils/output';
import { PackageJson } from '../../../utils/package-json';
import {
  detectPackageManager,
  getPackageManagerCommand,
  getPackageManagerVersion,
  PackageManager,
  PackageManagerCommands,
} from '../../../utils/package-manager';
import { acknowledgeBuildScripts } from '../../../utils/acknowledge-build-scripts';
import { joinPathFragments } from '../../../utils/path';
import { sortObjectByKeys } from '../../../utils/object-sort';
import { nxVersion } from '../../../utils/versions';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { recordInitWrite } from './format';
import { printSuccessMessage } from '../../../nx-cloud/generators/connect-to-nx-cloud/connect-to-nx-cloud';
import { connectWorkspaceToCloud } from '../../nx-cloud/connect/connect-to-nx-cloud';
import {
  isNxCloudLoginError,
  printNxCloudLoginError,
} from '../../../nx-cloud/utilities/nx-cloud-login-error';
import { deduceDefaultBase } from './deduce-default-base';

export function createNxJsonFile(
  repoRoot: string,
  topologicalTargets: string[],
  cacheableOperations: string[],
  scriptOutputs: { [name: string]: string }
) {
  const nxJsonPath = joinPathFragments(repoRoot, 'nx.json');
  let nxJson = {} as Partial<NxJsonConfiguration> & { $schema: string };
  try {
    nxJson = readJsonFile(nxJsonPath);
  } catch {}

  nxJson.$schema = './node_modules/nx/schemas/nx-schema.json';
  const targetDefaults: TargetDefaults = { ...(nxJson.targetDefaults ?? {}) };

  if (topologicalTargets.length > 0) {
    for (const scriptName of topologicalTargets) {
      upsertTargetDefaultEntry(targetDefaults, scriptName, {
        dependsOn: [`^${scriptName}`],
      });
    }
  }
  for (const [scriptName, output] of Object.entries(scriptOutputs)) {
    if (!output) {
      continue;
    }
    upsertTargetDefaultEntry(targetDefaults, scriptName, {
      outputs: [`{projectRoot}/${output}`],
    });
  }

  for (const target of cacheableOperations) {
    const existing = readUnfilteredTargetDefault(targetDefaults, target);
    if (existing.cache === undefined) {
      upsertTargetDefaultEntry(targetDefaults, target, { cache: true });
    }
  }

  if (Object.keys(targetDefaults).length === 0) {
    delete nxJson.targetDefaults;
  } else {
    nxJson.targetDefaults = targetDefaults;
  }

  const defaultBase = deduceDefaultBase();
  // Do not add defaultBase if it is inferred to be the Nx default value of main
  if (defaultBase !== 'main') {
    nxJson.defaultBase ??= defaultBase;
  }
  writeJsonFile(nxJsonPath, nxJson);
  recordInitWrite(nxJsonPath);
}

/**
 * Locate-by-target upsert against an in-memory `targetDefaults` map. Merges
 * `patch`'s config into the unfiltered (catch-all) default for `target`,
 * promoting through the array form when one already exists. Used by `nx init`
 * code paths that operate on raw JSON before a Tree exists — generators
 * should use `upsertTargetDefault` from devkit instead.
 */
export function upsertTargetDefaultEntry(
  targetDefaults: TargetDefaults,
  target: string,
  patch: Partial<TargetDefaultEntry>
): void {
  // Drop locator fields — the key is `target` and `nx init` only writes
  // unfiltered defaults.
  const {
    target: _t,
    executor: _e,
    projects: _p,
    plugin: _pl,
    ...config
  } = patch;
  const existing = targetDefaults[target];
  if (Array.isArray(existing)) {
    const idx = existing.findIndex((e) => e.filter === undefined);
    if (idx >= 0) {
      const { filter, ...rest } = existing[idx];
      existing[idx] = { ...rest, ...config };
    } else {
      existing.push({ ...config });
    }
  } else {
    targetDefaults[target] = { ...(existing ?? {}), ...config };
  }
}

/**
 * Read the unfiltered (catch-all) config for `target` from a `targetDefaults`
 * map — the object value, or the filter-less entry of an array value.
 */
function readUnfilteredTargetDefault(
  targetDefaults: TargetDefaults,
  target: string
): Partial<TargetDefaultEntry> {
  const existing = targetDefaults[target];
  if (existing === undefined) return {};
  if (!Array.isArray(existing)) return existing;
  return existing.find((e) => e.filter === undefined) ?? {};
}

export function createNxJsonFromTurboJson(
  turboJson: Record<string, any>
): NxJsonConfiguration {
  const nxJson: NxJsonConfiguration = {
    $schema: './node_modules/nx/schemas/nx-schema.json',
  };

  // Handle global dependencies
  if (turboJson.globalDependencies?.length > 0) {
    nxJson.namedInputs = {
      sharedGlobals: turboJson.globalDependencies.map(
        (dep: string) => `{workspaceRoot}/${dep}`
      ),
      default: ['{projectRoot}/**/*', 'sharedGlobals'],
    };
  }

  // Handle global env vars
  if (turboJson.globalEnv?.length > 0) {
    nxJson.namedInputs = nxJson.namedInputs || {};
    nxJson.namedInputs.sharedGlobals = nxJson.namedInputs.sharedGlobals || [];
    nxJson.namedInputs.sharedGlobals.push(
      ...turboJson.globalEnv.map((env: string) => ({ env }))
    );
    nxJson.namedInputs.default = nxJson.namedInputs.default || [];
    if (!nxJson.namedInputs.default.includes('{projectRoot}/**/*')) {
      nxJson.namedInputs.default.push('{projectRoot}/**/*');
    }
    if (!nxJson.namedInputs.default.includes('sharedGlobals')) {
      nxJson.namedInputs.default.push('sharedGlobals');
    }
  }

  // Handle task configurations
  if (turboJson.tasks) {
    const targetDefaults: TargetDefaults = {};

    for (const [taskName, taskConfig] of Object.entries(turboJson.tasks)) {
      // Skip project-specific tasks (containing #)
      if (taskName.includes('#')) continue;

      const config = taskConfig as any;
      const entry: TargetDefaultEntry & { target: string } = {
        target: taskName,
      };

      // Handle dependsOn
      if (config.dependsOn?.length > 0) {
        entry.dependsOn = config.dependsOn;
      }

      // Handle inputs
      if (config.inputs?.length > 0) {
        entry.inputs = config.inputs
          .map((input: string) => {
            if (input === '$TURBO_DEFAULT$') {
              return '{projectRoot}/**/*';
            }
            // Don't add projectRoot if it's already there or if it's an env var
            if (
              input.startsWith('{projectRoot}/') ||
              input.startsWith('{env.') ||
              input.startsWith('$')
            )
              return input;
            return `{projectRoot}/${input}`;
          })
          .map((input: string) => {
            // Don't add projectRoot if it's already there or if it's an env var
            if (
              input.startsWith('{projectRoot}/') ||
              input.startsWith('{env.') ||
              input.startsWith('$')
            )
              return input;
            return `{projectRoot}/${input}`;
          });
      }

      // Handle outputs
      if (config.outputs?.length > 0) {
        entry.outputs = config.outputs.map((output: string) => {
          // Don't add projectRoot if it's already there
          if (output.startsWith('{projectRoot}/')) return output;
          // Handle negated patterns by adding projectRoot after the !
          if (output.startsWith('!')) {
            return `!{projectRoot}/${output.slice(1)}`;
          }
          return `{projectRoot}/${output}`;
        });
      }

      // Handle cache setting - true by default in Turbo
      entry.cache = config.cache !== false;

      // Each turbo task maps to a unique key, written as the plain object
      // (unfiltered) value form.
      const { target, ...taskDefault } = entry;
      targetDefaults[target] = taskDefault;
    }

    if (Object.keys(targetDefaults).length > 0) {
      nxJson.targetDefaults = targetDefaults;
    }
  }

  const defaultBase = deduceDefaultBase();
  // Do not add defaultBase if it is inferred to be the Nx default value of main
  if (defaultBase !== 'main') {
    nxJson.defaultBase ??= defaultBase;
  }

  return nxJson;
}

// Keeps the file's indentation and final newline: repos lint package.json in
// postinstall (sherif), which runs before init formats what it wrote.
export function writePackageJson(path: string, json: object) {
  const original = readFileSync(path, 'utf-8');
  const indent = /^([ \t]+)"/m.exec(original)?.[1] ?? 2;
  writeFileSync(
    path,
    JSON.stringify(json, null, indent) + (original.endsWith('\n') ? '\n' : ''),
    'utf-8'
  );
  recordInitWrite(path);
}

export function addDepsToPackageJson(
  repoRoot: string,
  packageManager: PackageManager,
  additionalPackages?: string[]
) {
  const path = joinPathFragments(repoRoot, `package.json`);
  const json = readJsonFile(path);
  if (!json.devDependencies) json.devDependencies = {};
  json.devDependencies['nx'] = nxVersion;
  if (additionalPackages) {
    for (const p of additionalPackages) {
      json.devDependencies[p] = nxVersion;
    }
  }
  json.devDependencies = sortObjectByKeys(json.devDependencies);
  writePackageJson(path, json);
  // nx has a postinstall script, which pnpm 11+ refuses to install
  // unacknowledged.
  acknowledgeBuildScripts(repoRoot, packageManager, { nx: true });
}

export function updateGitIgnore(root: string) {
  const ignorePath = join(root, '.gitignore');
  try {
    let contents = readFileSync(ignorePath, 'utf-8');
    const lines = contents.split('\n');
    let sepIncluded = false;
    if (!contents.includes('.nx/cache')) {
      if (!sepIncluded) {
        lines.push('\n');
        sepIncluded = true;
      }
      lines.push('.nx/cache');
    }
    if (!contents.includes('.nx/workspace-data')) {
      if (!sepIncluded) {
        lines.push('\n');
        sepIncluded = true;
      }
      lines.push('.nx/workspace-data');
    }
    if (!contents.includes('.nx/migrate-runs')) {
      if (!sepIncluded) {
        lines.push('\n');
        sepIncluded = true;
      }
      lines.push('.nx/migrate-runs');
    }

    writeFileSync(ignorePath, lines.join('\n'), 'utf-8');
  } catch {}
}

export function runInstall(
  repoRoot: string,
  packageManager: PackageManager = detectPackageManager(repoRoot),
  pmc: PackageManagerCommands = getPackageManagerCommand(packageManager)
) {
  let command = pmc.install;
  const env = { ...process.env };
  // Plugins added during init can pull build-script deps whose allowBuilds
  // entries are only recorded by their init generators after this install;
  // warn and skip for this one install, like pnpm 10 did. pnpm 12 gave
  // `--config` a meaning of its own and takes the setting from the
  // environment instead.
  if (packageManager === 'pnpm') {
    try {
      if (gte(getPackageManagerVersion('pnpm', repoRoot), '11.0.0')) {
        command += ' --config.strictDepBuilds=false';
        env.PNPM_CONFIG_STRICT_DEP_BUILDS = 'false';
      }
    } catch {
      // The version cannot be probed; run the install unmodified.
    }
  }
  try {
    execSync(command, {
      stdio: ['ignore', 'ignore', 'pipe'],
      encoding: 'utf8',
      cwd: repoRoot,
      windowsHide: true,
      env,
    });
  } catch (e) {
    if ((e as any)?.stderr) process.stderr.write((e as any).stderr);
    throw e;
  }
}

/**
 * Coerce any thrown value into a non-empty telemetry string. The naive
 * `error.message || String(error)` yields "" for bare `new Error()`.
 */
export function toErrorString(error: unknown): string {
  if (error == null) return 'Unknown error';
  if (error instanceof Error) {
    if (error.message) return error.message;
    if (error.name && error.name !== 'Error') return error.name;
    // Drop `stack` — large and contains absolute paths (PII).
    const keys = Object.getOwnPropertyNames(error).filter((k) => k !== 'stack');
    const serialized = safeJsonStringify(error, keys);
    if (serialized && serialized !== '{}') return serialized;
    return error.name || 'Error';
  }
  if (typeof error === 'object') {
    const serialized = safeJsonStringify(error);
    if (serialized && serialized !== '{}') return serialized;
    return Object.prototype.toString.call(error);
  }
  return String(error);
}

export function readErrorStderr(error: unknown): string {
  const raw = (error as any)?.stderr;
  if (typeof raw === 'string') return raw;
  if (raw && typeof (raw as Buffer).toString === 'function') {
    return (raw as Buffer).toString('utf8');
  }
  return '';
}

export function extractErrorName(error: unknown, stderr: string): string {
  const nodeCode = (error as any)?.code;
  if (typeof nodeCode === 'string') return nodeCode;
  const m = stderr.match(/\b(E[A-Z0-9_]{2,}|ERR_[A-Z0-9_]+)\b/);
  if (m) return m[1];
  if (error instanceof Error) return error.name;
  return typeof error;
}

function safeJsonStringify(value: unknown, replacer?: string[]): string {
  try {
    return JSON.stringify(value, replacer);
  } catch {
    return '';
  }
}

export async function initCloud(
  installationSource:
    | 'nx-init'
    | 'nx-init-angular'
    | 'nx-init-monorepo'
    | 'nx-init-nest'
    | 'nx-init-npm-repo'
    | 'nx-init-turborepo'
): Promise<boolean> {
  let token: string | null;
  try {
    token = await connectWorkspaceToCloud({
      installationSource,
    });
  } catch (e) {
    if (!isNxCloudLoginError(e)) {
      throw e;
    }
    printNxCloudLoginError(e, 'warn');
    return false;
  }
  await printSuccessMessage(token, installationSource);
  return true;
}

export function addVsCodeRecommendedExtensions(
  repoRoot: string,
  extensions: string[]
): void {
  const vsCodeExtensionsPath = join(repoRoot, '.vscode/extensions.json');

  if (fileExists(vsCodeExtensionsPath)) {
    const vsCodeExtensionsJson = readJsonFile(vsCodeExtensionsPath);

    vsCodeExtensionsJson.recommendations ??= [];
    extensions.forEach((extension) => {
      if (!vsCodeExtensionsJson.recommendations.includes(extension)) {
        vsCodeExtensionsJson.recommendations.push(extension);
      }
    });

    writeJsonFile(vsCodeExtensionsPath, vsCodeExtensionsJson);
    recordInitWrite(vsCodeExtensionsPath);
  } else {
    writeJsonFile(vsCodeExtensionsPath, { recommendations: extensions });
    recordInitWrite(vsCodeExtensionsPath);
  }
}

export function markRootPackageJsonAsNxProjectLegacy(
  repoRoot: string,
  cacheableScripts: string[],
  pmc: PackageManagerCommands
) {
  const json = readJsonFile<
    PackageJson & Required<Pick<PackageJson, 'scripts'>>
  >(joinPathFragments(repoRoot, `package.json`));
  json.nx = {};
  for (let script of cacheableScripts) {
    const scriptDefinition = json.scripts[script];
    if (!scriptDefinition) {
      continue;
    }

    if (scriptDefinition.includes('&&') || scriptDefinition.includes('||')) {
      let backingScriptName = `_${script}`;
      json.scripts[backingScriptName] = scriptDefinition;
      json.scripts[script] = `nx exec -- ${pmc.run(backingScriptName, '')}`;
    } else {
      json.scripts[script] = `nx exec -- ${json.scripts[script]}`;
    }
  }
  writePackageJson('package.json', json);
}

export function markPackageJsonAsNxProject(packageJsonPath: string) {
  const json = readJsonFile<PackageJson>(packageJsonPath);
  if (!json.scripts) {
    return;
  }

  json.nx = {};
  writePackageJson(packageJsonPath, json);
}

export function printFinalMessage({
  learnMoreLink,
  appendLines,
}: {
  learnMoreLink?: string;
  appendLines?: string[];
}): void {
  output.success({
    title: '🎉 Done!',
    bodyLines: [
      `- Learn more about what to do next at ${
        learnMoreLink ?? 'https://nx.dev/getting-started/adding-to-existing'
      }`,
      ...(appendLines ?? []),
    ].filter(Boolean),
  });
}

export function isMonorepo(packageJson: PackageJson) {
  if (!!packageJson.workspaces) return true;

  try {
    const content = readFileSync('pnpm-workspace.yaml', 'utf-8');
    const { load } = require('@zkochan/js-yaml');
    const { packages } = load(content) ?? {};

    if (packages) {
      return true;
    }
  } catch {}

  if (existsSync('lerna.json')) return true;

  return false;
}
