import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'path';
import { createEmptyWorkspace } from './create-empty-workspace';
import { createPreset } from './create-preset';
import { createSandbox } from './create-sandbox';
import { CreateWorkspaceOptions } from './create-workspace-options';
import { isCI } from './utils/ci/is-ci';
import { setupCI } from './utils/ci/setup-ci';
import { mapErrorToBodyLines, CnwError } from './utils/error-utils';
import {
  GitHubPushError,
  hasGitRemote,
  initializeGitRepo,
  pushToGitHub,
  VcsPushStatus,
} from './utils/git/git';
import {
  connectToNxCloudForTemplate,
  createNxCloudOnboardingUrl,
  getNxCloudInfo,
  getNxCloudLoginRequired,
  getNxCloudLoginRequiredInfo,
  getNxCloudLoginRequiredMessage,
  getSkippedNxCloudInfo,
  NxCloudLoginRequired,
  onboardNxCloudCI,
  openCloudSetupUrl,
  readNxCloudToken,
} from './utils/nx/nx-cloud';
import { output } from './utils/output';
import { getPackageNameFromThirdPartyPreset } from './utils/preset/get-third-party-preset';
import { Preset } from './utils/preset/preset';
import { downloadTemplate } from './utils/template/download-template';
import {
  removeTemplateAiAgents,
  shouldRemoveTemplateAiAgents,
} from './utils/template/remove-template-ai-agents';
import {
  addConnectUrlToReadme,
  addNxCloudCIToReadme,
  amendOrCommitReadme,
  removeNxCloudSetupFromReadme,
  stripNxCloudMarkersFromReadme,
} from './utils/template/update-readme';
import { execAndWait } from './utils/child-process-utils';
import {
  generatePackageManagerFiles,
  getPackageManagerCommand,
  getPackageManagerVersion,
} from './utils/package-manager';
import { isAiAgent, logProgress } from './utils/ai/ai-output';
import { confirmThirdPartyPreset } from './internal-utils/prompts';

// State for SIGINT handler - only set after workspace is fully installed
let workspaceDirectory: string | undefined;
let cloudConnectUrl: string | undefined;
let usingNxCloudCI = false;

export function getInterruptedWorkspaceState(): {
  directory: string | undefined;
  connectUrl: string | undefined;
  nxCloudCI: boolean;
} {
  return {
    directory: workspaceDirectory,
    connectUrl: cloudConnectUrl,
    nxCloudCI: usingNxCloudCI,
  };
}

export async function createWorkspace<T extends CreateWorkspaceOptions>(
  preset: string | undefined,
  options: T,
  rawArgs?: T
) {
  const {
    packageManager,
    name,
    nxCloud,
    skipGit = false,
    defaultBase = 'main',
    commit,
    cliName,
    useGitHub,
    skipGitHubPush = false,
    verbose = false,
  } = options;

  const nxCloudCI = nxCloud === 'nx-cloud';
  // Legacy programmatic callers can still request the starter's own workflow.
  const useStarterWorkflow = !!options.template && nxCloud === 'yes';
  usingNxCloudCI = nxCloudCI;
  const deferOnboarding =
    nxCloudCI && (options.interactive === false || isCI());

  if (cliName) {
    output.setCliName(cliName ?? 'NX');
  }

  // Skip formatting during generation - the single pass at the end covers
  // everything once dependencies are on disk. A user who set this deliberately
  // still gets no formatting at all, so remember their value rather than
  // silently taking it over.
  const skipFormatRequested = process.env.NX_SKIP_FORMAT === 'true';
  process.env.NX_SKIP_FORMAT = 'true';

  let directory: string;
  let nxCloudLoginRequired: NxCloudLoginRequired | null = null;

  if (options.template) {
    // Resolve shorthand template names to full GitHub org/repo format
    options.template = resolveTemplateShorthand(options.template);

    // Strict slug match - a bare startsWith('nrwl/') check lets path
    // traversal (`nrwl/../evil`) resolve to another org's repo.
    if (!/^nrwl\/[\w.-]+$/.test(options.template))
      throw new Error(
        `Invalid template. Only templates from the 'nrwl' GitHub org are supported.`
      );
    const workingDir = (options.workingDir ?? process.cwd()).replace(
      /\\/g,
      '/'
    );
    directory = join(workingDir, name);

    // downloadTemplate extracts into `directory`, creating it and overwriting
    // files. That is intended only when scaffolding into the current directory.
    // Otherwise refuse to write over an existing path (the CLI already guards
    // this in determineFolder; this protects direct createWorkspace() callers).
    if (!options.useCurrentDir && existsSync(directory)) {
      throw new CnwError(
        'DIRECTORY_EXISTS',
        `The directory '${directory}' already exists. Choose a different name or remove the existing directory.`
      );
    }

    const aiMode = isAiAgent();

    // Use spinner for human mode, progress logs for AI mode
    let workspaceSetupSpinner: any;
    if (aiMode) {
      logProgress('downloading', `Downloading template ${options.template}...`);
    } else {
      const ora = require('ora');
      workspaceSetupSpinner = ora(`Creating workspace from template`).start();
    }

    try {
      await downloadTemplate(options.template, directory, !useStarterWorkflow);

      // Remove npm lockfile from template since we'll generate the correct one
      const npmLockPath = join(directory, 'package-lock.json');
      if (existsSync(npmLockPath)) {
        unlinkSync(npmLockPath);
      }

      if (shouldRemoveTemplateAiAgents(options, rawArgs)) {
        removeTemplateAiAgents(directory);
      }

      // Generate package manager specific files (e.g., .yarnrc.yml for Yarn Berry)
      generatePackageManagerFiles(directory, packageManager);

      const packageJsonPath = join(directory, 'package.json');
      const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8'));
      packageJson.packageManager = `${packageManager}@${getPackageManagerVersion(packageManager)}`;
      writeFileSync(
        packageJsonPath,
        JSON.stringify(packageJson, null, 2) + '\n'
      );

      // Install dependencies with the user's package manager
      if (aiMode) {
        logProgress(
          'installing',
          `Installing dependencies with ${packageManager}...`
        );
      }

      const pmc = getPackageManagerCommand(packageManager);
      if (pmc.preInstall) {
        await execAndWait(pmc.preInstall, directory);
      }
      await execAndWait(pmc.install, directory);

      // Mark workspace as ready for SIGINT handler
      workspaceDirectory = directory;

      if (aiMode) {
        logProgress(
          'configuring',
          `Successfully created the workspace: ${directory}`
        );
      } else {
        workspaceSetupSpinner.succeed(
          `Successfully created the workspace: ${directory}`
        );
      }
    } catch (e) {
      if (!aiMode) {
        workspaceSetupSpinner.fail();
      }
      throw e;
    }

    // Connect to Nx Cloud for template flow
    if (!nxCloudCI && nxCloud !== 'skip' && !options.skipCloudConnect) {
      try {
        await connectToNxCloudForTemplate(
          directory,
          'create-nx-workspace',
          useGitHub
        );
      } catch (e) {
        nxCloudLoginRequired = getNxCloudLoginRequired(e, directory);
        if (!nxCloudLoginRequired) {
          throw e;
        }
      }
    }
  } else {
    // Preset flow - existing behavior
    if (!preset) {
      throw new Error(
        'Preset is required when not using a template. Please provide --preset or --template.'
      );
    }

    // If the preset is a third-party preset, warn the user before installing
    // the npm package. A preset name like "core" silently installs an
    // unrelated npm package; this confirmation makes that explicit.
    const thirdPartyPackageName = getPackageNameFromThirdPartyPreset(preset);
    if (thirdPartyPackageName) {
      const confirmed = await confirmThirdPartyPreset(
        thirdPartyPackageName,
        options.interactive,
        options.trustThirdPartyPreset
      );
      if (!confirmed) {
        throw new CnwError(
          'INVALID_PRESET',
          `Aborted: not installing third-party preset '${thirdPartyPackageName}'.`
        );
      }
    }

    const tmpDir = await createSandbox(packageManager);
    const workspaceGlobs = getWorkspaceGlobsFromPreset(preset);

    // nx new requires a preset currently. We should probably make it optional.
    directory = await createEmptyWorkspace<T>(tmpDir, name, packageManager, {
      ...options,
      preset,
      workspaceGlobs,
      // We want new workspaces to have a short URL to finish Cloud onboarding, but not have nxCloudId set up since it will be handled as part of the onboarding flow.
      // This is skipping nxCloudId for the "custom" flow.
      nxCloud: 'skip',
    });

    // Mark workspace as ready for SIGINT handler
    workspaceDirectory = directory;

    // If the preset is a third-party preset, we need to call createPreset to install it
    // For first-party presets, it will be created by createEmptyWorkspace instead.
    // In createEmptyWorkspace, it will call `nx new` -> `@nx/workspace newGenerator` -> `@nx/workspace generatePreset`.
    if (thirdPartyPackageName) {
      await createPreset(
        thirdPartyPackageName,
        options,
        packageManager,
        directory
      );
    }
  }

  const isTemplate = !!options.template;

  // For presets, the workspace generator writes these settings.
  if (
    isTemplate &&
    (typeof options.analytics === 'boolean' || defaultBase !== 'main')
  ) {
    updateTemplateNxJson(directory, options.analytics, defaultBase);
  }

  if (nxCloud !== 'skip' && !useStarterWorkflow) {
    await setupCI(
      directory,
      nxCloud === 'yes' ? 'github' : nxCloud,
      defaultBase
    );
    if (isTemplate && nxCloudCI) addNxCloudCIToReadme(directory);
  }

  // Only now are dependencies on disk: the passes inside `@nx/workspace:new`
  // run before the install, when no formatter resolves yet.
  if (skipFormatRequested) {
    process.env.NX_SKIP_FORMAT = 'true';
  } else {
    delete process.env.NX_SKIP_FORMAT;
  }

  if (isTemplate && nxCloud === 'skip') {
    removeNxCloudSetupFromReadme(directory);
  } else if (isTemplate && nxCloudLoginRequired) {
    stripNxCloudMarkersFromReadme(directory);
  }

  const shouldFormat = !skipFormatRequested && workspaceHasFormatter(directory);
  if (shouldFormat) {
    try {
      const pmc = getPackageManagerCommand(packageManager);
      // `--all` because git is not initialised yet, so there is nothing to diff
      // changed files against.
      await execAndWait(`${pmc.exec} nx format --all`, directory);
    } catch (e) {
      // `execAndWait` names a log file only when there was no output at all,
      // and that file is deleted below - so report the exit code instead.
      const failure = e instanceof CnwError ? e : undefined;
      const reason =
        failure?.logFile && failure.message.includes(failure.logFile)
          ? `The command failed with exit code ${
              failure.exitCode ?? 'unknown'
            } and produced no output.`
          : e instanceof Error
            ? e.message
            : undefined;
      output.warn({
        title: 'Could not format the new workspace.',
        bodyLines: [
          'The workspace was created successfully, but its files are not formatted.',
          ...(reason ? [reason] : []),
          'Run "nx format:write" inside the workspace to format them.',
        ],
      });
      // Otherwise `initializeGitRepo`'s `git add .` puts an error.log in the
      // workspace's first commit; the .gitignore templates do not cover it.
      if (failure?.logFile && existsSync(failure.logFile)) {
        try {
          unlinkSync(failure.logFile);
        } catch {}
      }
    }
  }

  let pushedToVcs = VcsPushStatus.SkippedGit;
  let pushFailReason: string | undefined;
  let existingRemote = false;

  if (!skipGit) {
    const aiMode = isAiAgent();
    if (aiMode) {
      logProgress('initializing', 'Initializing git repository...');
    }

    try {
      await initializeGitRepo(directory, { defaultBase, commit });

      // A workspace scaffolded in place may already have its own remote.
      existingRemote =
        nxCloudCI && !deferOnboarding && (await hasGitRemote(directory));
      if (
        commit &&
        !skipGitHubPush &&
        !deferOnboarding &&
        (nxCloud === 'github' ||
          nxCloud === 'yes' ||
          (nxCloudCI && !existingRemote && existsSync(join(directory, '.git'))))
      ) {
        pushedToVcs = await pushToGitHub(directory, {
          skipGitHubPush,
          name,
          defaultBase,
          verbose,
        });
      }
    } catch (e) {
      if (e instanceof GitHubPushError) {
        // GitHub push issues are never fatal — CNW always succeeds.
        // All reasons are logged in telemetry via pushFailReason.
        pushedToVcs = VcsPushStatus.FailedToPushToVcs;
        pushFailReason = e.reason;

        // Only show the push hint when the user actually attempted a push
        // and it failed. Pre-push issues (gh not installed, auth failed,
        // timed out during auth) are silent — no point telling the user
        // about a push they never asked for.
        if (e.reason === 'push-failed' || e.reason === 'push-timeout') {
          const githubNewUrl = `https://github.com/new?name=${encodeURIComponent(name)}`;
          output.log({
            title: `Push your repo to GitHub: ${githubNewUrl}`,
          });
        }
      } else if (e instanceof Error) {
        if (!aiMode) {
          output.error({
            title: 'Could not initialize git repository',
            bodyLines: mapErrorToBodyLines(e),
          });
        }
      } else {
        console.error(e);
      }
    }
  }

  // Both onboarding paths need the remote created by the GitHub push.
  let connectUrl: string | undefined;
  let nxCloudInfo: string | undefined;

  let nxCloudError: string | undefined;
  if (nxCloudCI) {
    nxCloudInfo = await onboardNxCloudCI(
      directory,
      existingRemote
        ? 'existing'
        : pushedToVcs === VcsPushStatus.PushedToVcs
          ? 'created'
          : 'none',
      defaultBase,
      shouldFormat ? packageManager : undefined
    );
  } else if (nxCloudLoginRequired) {
    const workspacePath = relative(process.cwd(), directory);
    nxCloudInfo = getNxCloudLoginRequiredInfo(
      nxCloudLoginRequired,
      workspacePath
    );
    const { title, bodyLines } = getNxCloudLoginRequiredMessage(
      nxCloudLoginRequired,
      workspacePath
    );
    nxCloudError = [title, ...bodyLines].join('\n');
  } else if (nxCloud !== 'skip') {
    // "Yes" or "Maybe later" — generate URL, update README, show banner
    const aiModeForCloud = isAiAgent();
    if (aiModeForCloud) {
      logProgress('configuring', 'Configuring Nx Cloud...');
    }
    // skipCloudConnect=true (Maybe later): Skip readNxCloudToken() since no token exists
    // skipCloudConnect=false (Yes): Read the token as before (cloud was connected)
    const token = options.skipCloudConnect
      ? undefined
      : readNxCloudToken(directory);

    connectUrl = await createNxCloudOnboardingUrl(
      nxCloud,
      token,
      directory,
      useGitHub
    );

    // Store for SIGINT handler
    cloudConnectUrl = connectUrl;

    // Update README with connect URL (strips markers, adds connect section)
    // Then commit the change - amend if not pushed, new commit if already pushed
    if (isTemplate) {
      const readmeUpdated = addConnectUrlToReadme(directory, connectUrl);
      if (readmeUpdated && !skipGit && commit) {
        const alreadyPushed = pushedToVcs === VcsPushStatus.PushedToVcs;
        await amendOrCommitReadme(directory, alreadyPushed);
      }
    }

    nxCloudInfo = await getNxCloudInfo(
      connectUrl,
      pushedToVcs,
      options.completionMessageKey,
      useGitHub === false ? undefined : name
    );

    // Auto-open the Cloud setup URL in the browser when user selected 'yes'
    if (!options.skipCloudConnect) {
      openCloudSetupUrl({ connectUrl, workspaceDirectory: directory });
    }
  } else if (
    isTemplate &&
    (!options.interactive || rawArgs?.nxCloud !== undefined)
  ) {
    // Don't follow an interactive No with another invitation to connect.
    nxCloudInfo = getSkippedNxCloudInfo();
  }

  return {
    nxCloudInfo,
    directory,
    pushedToVcs,
    pushFailReason,
    connectUrl,
    nxCloudLoginRequired: !!nxCloudLoginRequired,
    nxCloudError,
  };
}

function updateTemplateNxJson(
  directory: string,
  analytics: boolean | undefined,
  defaultBase: string
): void {
  const nxJsonPath = join(directory, 'nx.json');
  const nxJson = JSON.parse(readFileSync(nxJsonPath, 'utf-8'));
  if (typeof analytics === 'boolean') nxJson.analytics = analytics;
  if (defaultBase !== 'main') nxJson.defaultBase = defaultBase;
  writeFileSync(nxJsonPath, JSON.stringify(nxJson, null, 2) + '\n');
}

export function extractConnectUrl(text: string): string | null {
  const urlPattern = /(https:\/\/[^\s]+\/connect\/[^\s]+)/g;
  const match = text.match(urlPattern);
  return match ? match[0] : null;
}

const templateShorthands: Record<string, string> = {
  angular: 'nrwl/angular-template',
  react: 'nrwl/react-template',
  typescript: 'nrwl/typescript-template',
  empty: 'nrwl/empty-template',
};

export function resolveTemplateShorthand(template: string): string {
  return templateShorthands[template] ?? template;
}

function getWorkspaceGlobsFromPreset(preset: string): string[] {
  // Should match how apps are created in `packages/workspace/src/generators/preset/preset.ts`.
  switch (preset) {
    case Preset.AngularMonorepo:
    case Preset.Expo:
    case Preset.Express:
    case Preset.Nest:
    case Preset.NextJs:
    case Preset.NodeMonorepo:
    case Preset.Nuxt:
    case Preset.ReactNative:
    case Preset.ReactMonorepo:
    case Preset.VueMonorepo:
    case Preset.WebComponents:
      return ['apps/*'];
    default:
      return ['packages/*'];
  }
}

/**
 * Asks the workspace rather than the caller. `formatter` is only populated for
 * the known-preset stacks, so trusting it skips the pass for third-party
 * presets and templates - which is the only formatting those flows get, since
 * everything before the install runs under `NX_SKIP_FORMAT`.
 *
 * Formats when detection cannot run: an unformatted new workspace fails its own
 * `nx format:check`, which is worse than a spawn that finds nothing to do.
 */
function workspaceHasFormatter(directory: string): boolean {
  try {
    // nx-ignore-next-line
    const { detectFormatter } = require(
      require.resolve('nx/src/devkit-internals', {
        paths: [directory],
        // nx-ignore-next-line
      })
      // Typed locally: `detectFormatter` is new in this release, so the
      // published nx these types resolve against does not export it.
    ) as { detectFormatter: (root: string) => string | null };

    return detectFormatter(directory) !== null;
  } catch {
    return true;
  }
}
