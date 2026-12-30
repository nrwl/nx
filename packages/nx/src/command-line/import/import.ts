import { isAbsolute, join, relative, resolve } from 'path';
import { existsSync, realpathSync } from 'node:fs';
import * as pc from 'picocolors';
import {
  cloneFromUpstream,
  getGitRootPath,
  getGitRootRelativePath,
  GitRepository,
  getGitRepositoryStatus,
  isCloneableGitRepository,
} from '../../utils/git-utils';
import { mkdtemp, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'tmp';
import { selectPrompt, textPrompt } from '../../utils/prompt-helpers';
import { output } from '../../utils/output';
import { Spinner } from '../../utils/spinner';
import { detectPlugins, getPluginReason } from '../init/init-v2';
import { readNxJson } from '../../config/nx-json';
import { readJsonFile } from '../../utils/fileutils';
import { PackageJson } from '../../utils/package-json';
import { workspaceRoot } from '../../utils/workspace-root';
import { redactUrlCredentials } from '../../utils/redact-url-credentials';
import {
  addPackagePathToWorkspaces,
  detectPackageManager,
  getPackageManagerCommand,
  getPackageWorkspaces,
  isWorkspacesEnabled,
  PackageManager,
  PackageManagerCommands,
} from '../../utils/package-manager';
import { resetWorkspaceContext } from '../../utils/workspace-context';
import { runInstall } from '../init/implementation/utils';
import { getBaseRef } from '../../utils/command-line-utils';
import { prepareSourceRepo } from './utils/prepare-source-repo';
import {
  createTemporaryRemote,
  mergeRemoteSource,
} from './utils/merge-remote-source';
import { minimatch } from 'minimatch';
import {
  configurePlugins,
  installPluginPackages,
} from '../init/configure-plugins';
import {
  formatInitWrites,
  recordInitWrite,
} from '../init/implementation/format';
import {
  checkCompatibleWithPlugins,
  updatePluginsInNxJson,
} from '../init/implementation/check-compatible-with-plugins';
import { isAiAgent } from '../../native-bindings';
import {
  logProgress,
  writeAiOutput,
  buildImportNeedsOptionsResult,
  buildImportNeedsPluginSelectionResult,
  buildImportSuccessResult,
  NxImportError,
  type ImportWarning,
} from './utils/ai-output';

const importRemoteName = '__tmp_nx_import__';

export interface ImportOptions {
  /**
   * The remote URL of the repository to import
   */
  sourceRepository: string;
  /**
   * The branch or reference to import
   */
  ref: string;
  /**
   * The directory in the source repo to import
   */
  source: string;
  /**
   * The directory in the destination repo to import into
   */
  destination: string;
  /**
   * The depth to clone the source repository (limit this for faster clone times)
   */
  depth: number;

  verbose: boolean;
  interactive: boolean;
  plugins?: string; // 'skip' | 'all' | comma-separated list
}

function createDestinationGitClient(): GitRepository {
  const cwd = process.cwd();
  if (getGitRepositoryStatus(cwd) === 'not-git') {
    throw new NxImportError(
      `${cwd} is not a git repository. Nx imports code by merging its git history, so run "git init", commit your files and try again.`,
      'NOT_A_GIT_REPOSITORY'
    );
  }
  return new GitRepository(cwd);
}

function getSourceNotAGitRepositoryMessage(sourceDirectory: string): string {
  const message = `${sourceDirectory} is not a git repository. Nx imports code along with its git history, so the source must be a git repository.`;
  // git reports the repository by its real path, so the directory is resolved
  // too; otherwise a symlinked source yields a path that is not inside it.
  const realSourceDirectory = realpathSync(sourceDirectory);
  const pathInEnclosingRepo = getGitRootRelativePath(realSourceDirectory);
  if (pathInEnclosingRepo) {
    return `${message}\nIt is a directory inside the git repository at ${getGitRootPath(realSourceDirectory)}. Import that repository instead and select the directory ${pathInEnclosingRepo} with the --source option.`;
  }
  return `${message}\nRun "git init" in ${sourceDirectory}, commit the files and try again.`;
}

export async function importHandler(options: ImportOptions) {
  process.env.NX_RUNNING_NX_IMPORT = 'true';
  let { sourceRepository, ref, source, destination, verbose } = options;
  const aiMode = isAiAgent();
  if (aiMode) {
    options.interactive = false;
    logProgress('starting', 'Importing repository...');

    // Check for missing required arguments — report all at once
    const missingFields: string[] = [];
    if (!sourceRepository) missingFields.push('sourceRepository');
    if (!ref) missingFields.push('ref');
    if (!destination) missingFields.push('destination');

    if (missingFields.length > 0) {
      writeAiOutput(
        buildImportNeedsOptionsResult(
          missingFields,
          sourceRepository && redactUrlCredentials(sourceRepository)
        )
      );
      process.exit(0);
    }

    // Check if this is a plugin-only call (second step of two-step flow)
    if (destination && options.plugins) {
      const absDestAi = join(process.cwd(), destination);
      const destGitClient = createDestinationGitClient();
      const destFiles = await destGitClient.getGitFiles(absDestAi);
      if (destFiles.length > 0) {
        // Destination not empty + --plugins provided + AI mode = plugin-only mode
        return await handlePluginOnlyMode(options, destGitClient, verbose);
      }
    }
  }
  const destinationGitClient = createDestinationGitClient();

  if (await destinationGitClient.hasUncommittedChanges()) {
    throw new Error(
      `You have uncommitted changes in the destination repository. Commit or revert the changes and try again.`
    );
  }

  if (!aiMode) {
    output.log({
      title:
        'Nx will walk you through the process of importing code from the source repository into this repository:',
      bodyLines: [
        `1. Nx will clone the source repository into a temporary directory`,
        `2. The project code from the sourceDirectory will be moved to the destinationDirectory on a temporary branch in this repository`,
        `3. The temporary branch will be merged into the current branch in this repository`,
        `4. Nx will recommend plugins to integrate any new tools used in the imported code`,
        '',
        `Git history will be preserved during this process as long as you MERGE these changes. Do NOT squash and do NOT rebase the changes when merging branches.  If you would like to UNDO these changes, run "git reset HEAD~1 --hard"`,
      ],
    });
  }

  if (!sourceRepository) {
    sourceRepository = await textPrompt({
      message:
        'What is the URL of the repository you want to import? (This can be a local git repository or a git remote URL)',
      validate: (value) => (value ? undefined : 'A repository is required'),
    });
  }

  let sourceIsLocalDirectory = false;
  try {
    const maybeLocalDirectory = await stat(sourceRepository);
    if (maybeLocalDirectory.isDirectory()) {
      sourceRepository = resolve(sourceRepository);
      sourceIsLocalDirectory = true;
    }
  } catch (e) {
    // It's a remote url
  }
  const displayRepository = redactUrlCredentials(sourceRepository);

  const tempImportDirectory = await mkdtemp(join(tmpdir, 'nx-import-'));
  const sourceTempRepoPath = join(tempImportDirectory, 'repo');
  let spinner: Spinner | undefined;
  if (aiMode) {
    logProgress(
      'cloning',
      `Cloning ${displayRepository} into ${sourceTempRepoPath}...`
    );
  } else {
    spinner = new Spinner(
      `Cloning ${displayRepository} into a temporary directory: ${sourceTempRepoPath} (Use --depth to limit commit history and speed up clone times)`
    ).start();
  }
  let sourceGitClient: GitRepository;
  try {
    sourceGitClient = await cloneFromUpstream(
      sourceRepository,
      sourceTempRepoPath,
      {
        originName: importRemoteName,
        depth: options.depth,
      }
    );
  } catch (e) {
    if (!aiMode) {
      spinner?.fail(
        `Failed to clone ${displayRepository} into ${sourceTempRepoPath}`
      );
    }
    if (
      sourceIsLocalDirectory &&
      !(await isCloneableGitRepository(sourceRepository))
    ) {
      throw new NxImportError(
        getSourceNotAGitRepositoryMessage(sourceRepository),
        'NOT_A_GIT_REPOSITORY'
      );
    }
    throw new Error(
      `Failed to clone ${displayRepository} into ${sourceTempRepoPath}. Please double check the remote and try again.\n${redactUrlCredentials(e instanceof Error ? e.message : String(e))}`
    );
  }
  if (!aiMode) {
    spinner?.succeed(`Cloned into ${sourceTempRepoPath}`);
  }

  // Detecting the package manager before preparing the source repo for import.
  const sourcePackageManager = detectPackageManager(sourceGitClient.root);

  if (!ref) {
    if (aiMode) {
      throw new Error(
        'The --ref option is required when running in agent mode.'
      );
    }
    const branchChoices = await sourceGitClient.listBranches();
    ref = await selectPrompt({
      message: `Which branch do you want to import?`,
      choices: branchChoices,
    });
  }

  if (!source) {
    if (aiMode) {
      // Default to importing the entire repository in agent mode
      source = '.';
    } else {
      source = await textPrompt({
        message: `Which directory do you want to import into this workspace? (leave blank to import the entire repository)`,
      });
    }
  }

  if (!destination) {
    if (aiMode) {
      throw new Error(
        'The --destination option is required when running in agent mode.'
      );
    }
    destination = await textPrompt({
      message: 'Where in this workspace should the code be imported into?',
      initialValue: source ? source : undefined,
      validate: (value) => (value ? undefined : 'A destination is required'),
    });
  }

  const absSource = join(sourceTempRepoPath, source);

  if (isAbsolute(destination)) {
    throw new Error(
      `The destination directory must be a relative path in this repository.`
    );
  }

  const absDestination = join(process.cwd(), destination);

  await assertDestinationEmpty(destinationGitClient, absDestination);

  const tempImportBranch = getTempImportBranch(ref);
  await sourceGitClient.addFetchRemote(importRemoteName, ref);
  await sourceGitClient.fetch(importRemoteName, ref);
  if (!aiMode) {
    spinner?.succeed(`Fetched ${ref} from ${displayRepository}`);
    spinner?.start(
      `Checking out a temporary branch, ${tempImportBranch} based on ${ref}`
    );
  }
  await sourceGitClient.checkout(tempImportBranch, {
    new: true,
    base: `refs/remotes/${importRemoteName}/${ref}`,
  });

  if (!aiMode) {
    spinner?.succeed(`Created a ${tempImportBranch} branch based on ${ref}`);
  }

  try {
    await stat(absSource);
  } catch (e) {
    throw new Error(
      `The source directory ${source} does not exist in ${displayRepository}. Please double check to make sure it exists.`
    );
  }

  const packageManager = detectPackageManager(workspaceRoot);
  const sourceIsNxWorkspace = existsSync(join(sourceGitClient.root, 'nx.json'));

  const relativeDestination = relative(
    destinationGitClient.root,
    absDestination
  );
  if (aiMode) {
    logProgress('filtering', 'Filtering git history...');
  }
  await prepareSourceRepo(
    sourceGitClient,
    ref,
    source,
    relativeDestination,
    tempImportBranch,
    displayRepository
  );

  await createTemporaryRemote(
    destinationGitClient,
    join(sourceTempRepoPath, '.git'),
    importRemoteName
  );

  if (aiMode) {
    logProgress('merging', 'Merging into workspace...');
  }
  await mergeRemoteSource(
    destinationGitClient,
    displayRepository,
    tempImportBranch,
    destination,
    importRemoteName,
    ref
  );

  if (!aiMode) {
    spinner?.start('Cleaning up temporary files and remotes');
  }
  await rm(tempImportDirectory, { recursive: true });
  await destinationGitClient.deleteGitRemote(importRemoteName);
  if (!aiMode) {
    spinner?.succeed('Cleaned up temporary files and remotes');
  }

  const pmc = getPackageManagerCommand();
  const nxJson = readNxJson(workspaceRoot);

  resetWorkspaceContext();

  let packageJson: PackageJson | null;
  try {
    packageJson = readJsonFile<PackageJson>('package.json');
  } catch {
    packageJson = null;
  }
  let plugins: string[];
  let updatePackageScripts: boolean;

  let detectedButNotInstalled: string[] | undefined;

  if (aiMode) {
    logProgress('detecting-plugins', 'Checking for recommended plugins...');

    const parsedPlugins = parsePluginsFlag(options.plugins);

    if (parsedPlugins === 'skip') {
      plugins = [];
      updatePackageScripts = false;
    } else if (parsedPlugins === 'all') {
      const detected = await detectPlugins(nxJson, packageJson, false, true);
      plugins = detected.plugins;
      updatePackageScripts = detected.updatePackageScripts;
    } else if (Array.isArray(parsedPlugins)) {
      plugins = parsedPlugins;
      updatePackageScripts = true;
    } else {
      // No --plugins flag: detect and report, let agent decide
      const detected = await detectPlugins(nxJson, packageJson, false, true);
      if (detected.plugins.length > 0) {
        detectedButNotInstalled = detected.plugins;
      }
      plugins = [];
      updatePackageScripts = false;
    }
  } else {
    const detected = await detectPlugins(
      nxJson,
      packageJson,
      options.interactive,
      true
    );
    plugins = detected.plugins;
    updatePackageScripts = detected.updatePackageScripts;
  }

  if (!aiMode && packageManager !== sourcePackageManager) {
    output.warn({
      title: `Mismatched package managers`,
      bodyLines: [
        `The source repository is using a different package manager (${sourcePackageManager}) than this workspace (${packageManager}).`,
        `This could lead to install issues due to discrepancies in "package.json" features.`,
      ],
    });
  }

  await handleMissingWorkspacesEntry(
    packageManager,
    pmc,
    relativeDestination,
    destinationGitClient
  );

  let installed = await runInstallDestinationRepo(
    packageManager,
    destinationGitClient
  );
  if (installed) {
    // Check compatibility with existing plugins for the workspace included new imported projects
    if (nxJson.plugins?.length) {
      const incompatiblePlugins = await checkCompatibleWithPlugins();
      if (Object.keys(incompatiblePlugins).length > 0) {
        updatePluginsInNxJson(workspaceRoot, incompatiblePlugins);
        await formatInitWrites(workspaceRoot, 'nx import');
        await destinationGitClient.amendCommit();
      }
    }
    if (plugins.length > 0) {
      installed = await runPluginsInstall(plugins, pmc, destinationGitClient);
      if (installed) {
        const { succeededPlugins } = await configurePlugins(
          plugins,
          updatePackageScripts,
          pmc,
          workspaceRoot,
          verbose
        );
        if (succeededPlugins.length > 0) {
          await formatInitWrites(workspaceRoot, 'nx import');
          await destinationGitClient.amendCommit();
        }
      }
    }
  }

  console.log(await destinationGitClient.showStat());

  if (!aiMode && installed === false) {
    const pmc = getPackageManagerCommand(packageManager);
    output.warn({
      title: `The import was successful, but the install failed`,
      bodyLines: [
        `You may need to run "${pmc.install}" manually to resolve the issue. The error is logged above.`,
      ],
    });
    if (plugins.length > 0) {
      output.error({
        title: `Failed to install plugins`,
        bodyLines: [
          'The following plugins were not installed:',
          ...plugins.map((p) => `- ${pc.bold(p)}`),
        ],
      });
      output.error({
        title: `To install the plugins manually`,
        bodyLines: [
          'You may need to run commands to install the plugins:',
          ...plugins.map((p) => `- ${pc.bold(pmc.exec + ' nx add ' + p)}`),
        ],
      });
    }
  }

  if (!aiMode && source != destination) {
    output.warn({
      title: `Check configuration files`,
      bodyLines: [
        `The source directory (${source}) and destination directory (${destination}) are different.`,
        `You may need to update configuration files to match the directory in this repository.`,
        sourceIsNxWorkspace
          ? `For example, path options in project.json such as "main", "tsConfig", and "outputPath" need to be updated.`
          : `For example, relative paths in tsconfig.json and other tooling configuration files may need to be updated.`,
      ],
    });
  }

  // When only a subdirectory is imported, there might be devDependencies in the root package.json file
  // that needs to be ported over as well.
  if (!aiMode && ref) {
    output.log({
      title: `Check root dependencies`,
      bodyLines: [
        `"dependencies" and "devDependencies" are not imported from the source repository (${displayRepository}).`,
        `You may need to add some of those dependencies to this workspace in order to run tasks successfully.`,
      ],
    });
  }

  if (!aiMode) {
    output.log({
      title: `Merging these changes into ${getBaseRef(nxJson)}`,
      bodyLines: [
        `MERGE these changes when merging these changes.`,
        `Do NOT squash these commits when merging these changes.`,
        `If you rebase, make sure to use "--rebase-merges" to preserve merge commits.`,
        `To UNDO these changes, run "git reset HEAD~1 --hard"`,
      ],
    });
  }

  if (aiMode) {
    if (detectedButNotInstalled && detectedButNotInstalled.length > 0) {
      // Import is done but plugins need selection — return needs_input
      writeAiOutput(
        buildImportNeedsPluginSelectionResult({
          detectedPlugins: detectedButNotInstalled.map((name) => ({
            name,
            reason: getPluginReason(name),
          })),
          sourceRepository: displayRepository,
          ref,
          source: source || '.',
          destination,
        })
      );
    } else {
      const warnings: ImportWarning[] = [];

      if (packageManager !== sourcePackageManager) {
        warnings.push({
          type: 'package_manager_mismatch',
          message: `Source uses ${sourcePackageManager}, workspace uses ${packageManager}`,
          hint: 'Check for package.json feature discrepancies',
        });
      }
      if (source !== destination) {
        warnings.push({
          type: 'config_path_mismatch',
          message: `Source directory (${source}) differs from destination (${destination})`,
          hint: 'Update relative paths in configuration files (tsconfig.json, project.json, etc.)',
        });
      }
      if (ref) {
        warnings.push({
          type: 'missing_root_deps',
          message: 'Root dependencies and devDependencies are not imported',
          hint: 'Manually add required dependencies from the source repository',
        });
      }
      if (!installed) {
        warnings.push({
          type: 'install_failed',
          message: 'Package installation failed after import',
          hint: `Run "${pmc.install}" manually to resolve`,
        });
      }

      writeAiOutput(
        buildImportSuccessResult({
          sourceRepository: displayRepository,
          ref,
          source: source || '.',
          destination,
          pluginsInstalled: plugins.filter(() => installed),
          warnings: warnings.length > 0 ? warnings : undefined,
        })
      );
    }
  }
}

async function assertDestinationEmpty(
  gitClient: GitRepository,
  absDestination: string
) {
  const files = await gitClient.getGitFiles(absDestination);
  if (files.length > 0) {
    throw new Error(
      `Destination directory ${absDestination} is not empty. Please make sure it is empty before importing into it.`
    );
  }
}

/**
 * Handle the plugin-only mode (second call in two-step AI flow).
 * Destination already has imported code, just install plugins.
 */
async function handlePluginOnlyMode(
  options: ImportOptions,
  destinationGitClient: GitRepository,
  verbose: boolean
): Promise<void> {
  logProgress(
    'installing-plugins',
    'Installing plugins for imported project...'
  );

  const pmc = getPackageManagerCommand();
  const nxJson = readNxJson(workspaceRoot);
  let packageJson: PackageJson | null;
  try {
    packageJson = readJsonFile<PackageJson>('package.json');
  } catch {
    packageJson = null;
  }

  const parsedPlugins = parsePluginsFlag(options.plugins);
  let plugins: string[];
  let updatePackageScripts: boolean;

  if (parsedPlugins === 'skip') {
    plugins = [];
    updatePackageScripts = false;
  } else if (parsedPlugins === 'all') {
    const detected = await detectPlugins(nxJson, packageJson, false, true);
    plugins = detected.plugins;
    updatePackageScripts = detected.updatePackageScripts;
  } else if (Array.isArray(parsedPlugins)) {
    plugins = parsedPlugins;
    updatePackageScripts = true;
  } else {
    plugins = [];
    updatePackageScripts = false;
  }

  if (plugins.length > 0) {
    const installed = await runPluginsInstall(
      plugins,
      pmc,
      destinationGitClient
    );
    if (installed) {
      const { succeededPlugins } = await configurePlugins(
        plugins,
        updatePackageScripts,
        pmc,
        workspaceRoot,
        verbose
      );
      if (succeededPlugins.length > 0) {
        await formatInitWrites(workspaceRoot, 'nx import');
        await destinationGitClient.amendCommit();
      }
    }
  }

  writeAiOutput(
    buildImportSuccessResult({
      sourceRepository: redactUrlCredentials(options.sourceRepository),
      ref: options.ref,
      source: options.source || '.',
      destination: options.destination,
      pluginsInstalled: plugins,
    })
  );
}

function getTempImportBranch(sourceBranch: string) {
  return `__nx_tmp_import__/${sourceBranch}`;
}

/**
 * Run install for the imported code and plugins
 * @returns true if the install failed
 */
async function runInstallDestinationRepo(
  packageManager: PackageManager,
  destinationGitClient: GitRepository
): Promise<boolean> {
  let installed = true;
  try {
    output.log({
      title: 'Installing dependencies for imported code',
    });
    runInstall(
      workspaceRoot,
      packageManager,
      getPackageManagerCommand(packageManager)
    );
    await formatInitWrites(workspaceRoot, 'nx import');
    await destinationGitClient.amendCommit();
  } catch (e) {
    installed = false;
    output.error({
      title: `Install failed: ${(e instanceof Error && e.message) || 'Unknown error'}`,
      bodyLines: e instanceof Error && e.stack ? [e.stack] : [],
    });
  }
  return installed;
}

async function runPluginsInstall(
  plugins: string[],
  pmc: PackageManagerCommands,
  destinationGitClient: GitRepository
) {
  let installed = true;
  output.log({ title: 'Installing Plugins' });
  try {
    installPluginPackages(workspaceRoot, pmc, plugins);
    await formatInitWrites(workspaceRoot, 'nx import');
    await destinationGitClient.amendCommit();
  } catch (e) {
    installed = false;
    output.error({
      title: `Install failed: ${(e instanceof Error && e.message) || 'Unknown error'}`,
      bodyLines: [
        'The following plugins were not installed:',
        ...plugins.map((p) => `- ${pc.bold(p)}`),
        ...(e instanceof Error && e.stack ? [e.stack] : []),
      ],
    });
    output.error({
      title: `To install the plugins manually`,
      bodyLines: [
        'You may need to run commands to install the plugins:',
        ...plugins.map((p) => `- ${pc.bold(pmc.exec + ' nx add ' + p)}`),
      ],
    });
  }
  return installed;
}

function parsePluginsFlag(
  value: string | undefined
): 'skip' | 'all' | string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === 'skip') {
    return 'skip';
  }
  if (value === 'all') {
    return 'all';
  }
  return value
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
}

/*
 * If the user imports a project that isn't in the workspaces entry, we should add that path to the workspaces entry.
 */
async function handleMissingWorkspacesEntry(
  pm: PackageManager,
  pmc: PackageManagerCommands,
  pkgPath: string,
  destinationGitClient: GitRepository
): Promise<void> {
  if (!isWorkspacesEnabled(pm, workspaceRoot)) {
    output.warn({
      title: `Missing workspaces in package.json`,
      bodyLines:
        pm === 'npm'
          ? [
              `We recommend enabling NPM workspaces to install dependencies for the imported project.`,
              `Add \`"workspaces": ["${pkgPath}"]\` to package.json and run "${pmc.install}".`,
              `See: https://docs.npmjs.com/cli/using-npm/workspaces`,
            ]
          : pm === 'yarn'
            ? [
                `We recommend enabling Yarn workspaces to install dependencies for the imported project.`,
                `Add \`"workspaces": ["${pkgPath}"]\` to package.json and run "${pmc.install}".`,
                `See: https://yarnpkg.com/features/workspaces`,
              ]
            : pm === 'bun'
              ? [
                  `We recommend enabling Bun workspaces to install dependencies for the imported project.`,
                  `Add \`"workspaces": ["${pkgPath}"]\` to package.json and run "${pmc.install}".`,
                  `See: https://bun.sh/docs/install/workspaces`,
                ]
              : [
                  `We recommend enabling PNPM workspaces to install dependencies for the imported project.`,
                  `Add the following entry to to pnpm-workspace.yaml and run "${pmc.install}":`,
                  pc.bold(`packages:\n  - '${pkgPath}'`),
                  `See: https://pnpm.io/workspaces`,
                ],
    });
  } else {
    let workspaces: string[] = getPackageWorkspaces(pm, workspaceRoot);
    const isPkgIncluded = workspaces.some((w) => minimatch(pkgPath, w));
    if (isPkgIncluded) {
      return;
    }

    addPackagePathToWorkspaces(pkgPath, pm, workspaces, workspaceRoot);
    // That helper is shared, so it does not record for us - without this the
    // drain below has nothing to do and the rewritten file ships unformatted.
    // It writes pnpm-workspace.yaml for pnpm and package.json for the rest, so
    // recording package.json unconditionally records a file it never touched.
    recordInitWrite(
      join(
        workspaceRoot,
        pm === 'pnpm' ? 'pnpm-workspace.yaml' : 'package.json'
      )
    );
    await formatInitWrites(workspaceRoot, 'nx import');
    await destinationGitClient.amendCommit();
    output.success({
      title: `Project added in workspaces`,
      bodyLines:
        pm === 'npm' || pm === 'yarn' || pm === 'bun'
          ? [
              `The imported project (${pc.bold(
                pkgPath
              )}) is missing the "workspaces" field in package.json.`,
              `Added "${pc.bold(pkgPath)}" to workspaces.`,
            ]
          : [
              `The imported project (${pc.bold(
                pkgPath
              )}) is missing the "packages" field in pnpm-workspaces.yaml.`,
              `Added "${pc.bold(pkgPath)}" to packages.`,
            ],
    });
  }
}
