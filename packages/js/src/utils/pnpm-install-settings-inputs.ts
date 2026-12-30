import type { JsonInput } from '@nx/devkit/internals/project-configuration';
import { type PackageManager, readJsonFile } from '@nx/devkit/common';
import { parseVersionFromPackageManagerField } from '@nx/devkit/internals/package-manager';
import { join } from 'path';

/**
 * Task inputs covering the sources of the pnpm install settings a pruned
 * deploy output carries (build-script approvals, `supportedArchitectures`,
 * `patchedDependencies`). Nothing else in a build target's default hash moves
 * when an approval is revoked, so a target that emits the deploy output must
 * hash these or a cached run replays an output that still grants it. The
 * manifest is narrowed to the fields the output is built from so dependency
 * bumps in the root package.json do not invalidate every build.
 *
 * The pnpm major selects which emitted file carries the settings (pnpm 11+
 * reads them from pnpm-workspace.yaml, pnpm <=10 from the emitted
 * package.json). The manifest's `packageManager` field pins it when it
 * parses to a pnpm version; the runtime probe covers the ambient binary that
 * decides it otherwise, printing only the major so pnpm patch and minor
 * releases do not move the hash, and a sentinel when the binary is missing
 * (the hasher records the probe's output without checking its exit status,
 * so a missing binary does not fail the hash). The full set keeps the probe
 * even under a valid pin: the generator and the migrations write inputs
 * once, and the pin can be removed later. Plugins re-infer on every graph
 * build, so they use {@link pnpmInstallSettingsInputsForInferredTarget} to
 * add the probe only while no valid pin exists.
 */
export const PNPM_MAJOR_RUNTIME_INPUT: { runtime: string } = {
  runtime: `node -e "try{console.log('pnpm major '+require('child_process').execSync('pnpm --version',{stdio:['ignore','pipe','ignore']}).toString().trim().split('.')[0])}catch{console.log('pnpm major unavailable')}"`,
};

const PNPM_INSTALL_SETTINGS_FILE_INPUTS: (string | JsonInput)[] = [
  '{workspaceRoot}/pnpm-workspace.yaml',
  {
    json: '{workspaceRoot}/package.json',
    fields: [
      'packageManager',
      'pnpm.onlyBuiltDependencies',
      'pnpm.neverBuiltDependencies',
      'pnpm.allowBuilds',
      'pnpm.supportedArchitectures',
      'pnpm.patchedDependencies',
    ],
  },
];

export const PNPM_INSTALL_SETTINGS_INPUTS: (
  | string
  | JsonInput
  | { runtime: string }
)[] = [...PNPM_INSTALL_SETTINGS_FILE_INPUTS, PNPM_MAJOR_RUNTIME_INPUT];

/**
 * The sources of the pnpm version that decides how `@nx/js:copy-workspace-modules`
 * writes a `link:` dependency. The boundaries sit inside a major, so
 * {@link PNPM_MAJOR_RUNTIME_INPUT} is too coarse here.
 */
export const PNPM_VERSION_INPUTS: (JsonInput | { runtime: string })[] = [
  { json: '{workspaceRoot}/package.json', fields: ['packageManager'] },
  {
    // Nx hashes stderr too, and pnpm can print machine-specific warnings there.
    // The store dir keeps pnpm from writing temporary files to the workspace.
    runtime: `node -e "try{console.log('pnpm '+require('child_process').execSync('pnpm --version',{stdio:['ignore','pipe','ignore'],env:{...process.env,PNPM_CONFIG_STORE_DIR:require('os').homedir()+'/.cache/nx-pnpm-store'}}).toString().trim())}catch{console.log('pnpm unavailable')}"`,
  },
];

export function pnpmInstallSettingsInputsForInferredTarget(
  includePnpmMajorRuntimeInput: boolean
): (string | JsonInput | { runtime: string })[] {
  return includePnpmMajorRuntimeInput
    ? [...PNPM_INSTALL_SETTINGS_FILE_INPUTS, PNPM_MAJOR_RUNTIME_INPUT]
    : [...PNPM_INSTALL_SETTINGS_FILE_INPUTS];
}

/**
 * Whether an inferred build target needs the runtime probe: the workspace uses
 * pnpm and the root `packageManager` field does not pin a pnpm version. A
 * missing or unreadable root manifest cannot pin one, so it counts as no pin.
 */
export function shouldIncludePnpmMajorRuntimeInput(
  packageManager: PackageManager,
  workspaceRoot: string
): boolean {
  if (packageManager !== 'pnpm') {
    return false;
  }
  let field: unknown;
  try {
    field = readJsonFile(join(workspaceRoot, 'package.json'))?.packageManager;
  } catch {
    field = undefined;
  }
  return (
    parseVersionFromPackageManagerField(
      'pnpm',
      typeof field === 'string' ? field : undefined
    ) === null
  );
}
