import {
  calculateHashesForCreateNodes,
  clearRequireCache,
  emitPluginWorkerLog,
  getNamedInputs,
  getDaemonClientEnvGeneration,
  getGraphTimeDotEnvForTask,
  getEnvPathsForTask,
  hashDaemonClientEnv,
  hashFile,
  hashObject,
  workspaceDataDirectory,
  PluginCache,
  getFilesInDirectoryUsingContext,
  applyTestFileDirectives,
  quoteShellArg,
} from '@nx/devkit/internal';
import {
  escapeGlob,
  AggregateCreateNodesError,
  createNodesFromFiles,
  type CreateNodesContext,
  CreateNodesResultArray,
  type CreateNodes,
  detectPackageManager,
  getPackageManagerCommand,
  joinPathFragments,
  normalizePath,
  type ProjectConfiguration,
  type TargetConfiguration,
  type TargetDependencyConfig,
} from '@nx/devkit';
import { getLockFileName, getRootTsConfigFileName } from '@nx/js';
import { walkTsconfigExtendsChain } from '@nx/js/internal';
import type { PlaywrightTestConfig } from '@playwright/test';
import { minimatch } from 'minimatch';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, parse, relative, resolve, sep } from 'node:path';
import type { Schema as WaitForWebserverSchema } from '../executors/wait-for-webserver/schema';
import { installedPlaywrightVersion } from '../utils/installed-playwright';
import { installedPlaywrightReadsNpmConfigProxy } from '../utils/npm-config-proxy';
import { installedPlaywrightSkipsProxiedTls } from '../utils/proxied-tls-verification';
import { getReporterOutputs, type ReporterOutput } from '../utils/reporters';
import {
  getProbeEnvDivergence,
  loadConfigWithProbeEnv,
  normalizeWebServers,
  resolveWebServersUnderEnv,
  taskEnvDivergesFromAmbient,
  type ConfigEvaluation,
  type ResolvedWebServer,
} from './webserver-readiness';
import { getConfigBrowsers } from './config-browsers';
import { createRequire } from 'node:module';

// Node passes a stand-in require, without a cache, require.extensions or
// Module._load, when an ESM loader hook supplies this module's source, as
// Yarn PnP does.
if (!require.cache) require = createRequire(__filename);

export interface PlaywrightPluginOptions {
  targetName?: string;
  ciTargetName?: string;
  /**
   * Maximum time in milliseconds the inferred web server readiness task waits
   * for a server to be ready before failing. Overrides the `timeout` each
   * Playwright `webServer` configures. Defaults to that configured timeout,
   * or 60000 when neither is set.
   *
   * @deprecated Wait for the web server task's `readyWhen` instead, which
   * `waitForServerReady` turns on. This option will be removed in Nx 25.
   */
  webServerTimeout?: number;
  /**
   * Whether to infer a task that probes the web server's port or url before the
   * Playwright test tasks run. Defaults to false: the test tasks wait for the
   * web server task's `readyWhen` instead. Turn it on for a server without a
   * `readyWhen`, which counts as ready once it starts, so that Playwright's own
   * probe doesn't miss and start a second server.
   *
   * @deprecated The test tasks wait for the web server task's `readyWhen`.
   * This option will be removed in Nx 25.
   */
  waitForWebServer?: boolean;
  /**
   * Whether the inferred dependencies on the web server tasks wait for those
   * tasks' `readyWhen` (`waitFor: 'ready'`) rather than for them to start.
   * Defaults to true.
   *
   * @deprecated Leave it unset to wait for the web server task's `readyWhen`,
   * the only behavior in Nx 25. This option will be removed in Nx 25.
   */
  waitForServerReady?: boolean;
  /**
   * Whether to infer a target that installs the browsers the tests use, which
   * the `e2e` target and the atomized CI targets depend on. Defaults to true.
   * Set it to `false` to not infer the target, or to an object to configure it.
   */
  installBrowsers?: boolean | InstallBrowsersOptions;
}

interface InstallBrowsersOptions {
  /** Defaults to `playwright-install`. */
  targetName?: string;
  /**
   * The browsers to install, as `playwright install` names them, or `'all'`
   * for Playwright's default browsers. Defaults to the browsers the config's
   * projects launch, leaving out projects that use a branded channel, a
   * remote browser or a custom executable.
   */
  browsers?: 'all' | string[];
  /**
   * Whether to install the browsers' system packages before the browsers.
   * Defaults to true on Linux in CI, and to false otherwise. Below Playwright
   * 1.60, the default skips them when the user can't run apt-get as root
   * without a password.
   */
  withDeps?: boolean;
}

interface NormalizedInstallBrowsersOptions extends InstallBrowsersOptions {
  targetName: string;
}

interface NormalizedOptions {
  targetName: string;
  ciTargetName: string;
  mergeReportsTargetName: string;
  webServerTimeout?: number;
  waitForWebServer: boolean;
  waitForServerReady: boolean;
  installBrowsers: NormalizedInstallBrowsersOptions | false;
}

type PlaywrightTargets = Pick<ProjectConfiguration, 'targets' | 'metadata'>;

interface WebserverCommandTask {
  project: string;
  target: string;
  hasConfiguration: boolean;
  port?: number;
  url?: string;
  ignoreHTTPSErrors?: boolean;
  timeout?: number;
}

type WebserverReadinessServer = WaitForWebserverSchema['servers'][number];

interface ChainWebserver {
  commandTasks: WebserverCommandTask[];
  readinessServers: WebserverReadinessServer[];
  // Count of `reuseExistingServer` servers no task could be inferred for.
  uncoveredServers: number;
}

const playwrightConfigGlob = '**/playwright.config.{js,ts,cjs,cts,mjs,mts}';
export const createNodes: CreateNodes<PlaywrightPluginOptions> = [
  playwrightConfigGlob,
  async (configFilePaths, options, context) => {
    const optionsHash = hashObject(options);
    const cachePath = join(
      workspaceDataDirectory,
      `playwright-${optionsHash}.hash`
    );
    const pluginCache = new PluginCache<PlaywrightTargets>(cachePath);
    const packageManager = detectPackageManager(context.workspaceRoot);
    const pmc = getPackageManagerCommand(packageManager);
    const lockFileName = getLockFileName(packageManager);
    const normalizedOptions = normalizeOptions(options);
    // A config can read process.env, which no file hash covers (and which the
    // daemon swaps per client). Key the cache on the daemon-allowed env set so
    // an ambient change re-evaluates instead of serving stale targets.
    const ambientEnvHash = hashDaemonClientEnv();
    const ambientEnvGeneration = getDaemonClientEnvGeneration();
    // The workspace-root dotenv candidates are the same for every config, so
    // hash each file at most once per pass rather than once per config.
    const dotEnvFileHashes = new Map<string, string | null>();

    try {
      const { entries, preErrors } = await filterPlaywrightConfigs(
        configFilePaths,
        context
      );

      const projectHashes = await calculateHashesForCreateNodes(
        entries.map((e) => e.projectRoot),
        { ...normalizedOptions, ambientEnvHash },
        context,
        entries.map((e) => [lockFileName, ...e.externalTsconfigInputs])
      );

      // A TypeScript config is `require`d without clearing the module cache, so
      // a process that already evaluated it (the daemon, with plugin isolation
      // off) gets that evaluation back: an edited config would keep its old
      // targets and the env writes it makes while loading would not run again.
      // Once per pass, so every config loads fresh.
      if (
        entries.some(
          (e) => require.cache[join(context.workspaceRoot, e.configFile)]
        )
      ) {
        clearRequireCache();
      }

      let results: CreateNodesResultArray = [];
      let nodeErrors: Array<[string | null, Error]> = [];
      try {
        results = await createNodesFromFiles(
          (configFile, _, ctx, idx) =>
            createNodesInternal(
              configFile,
              normalizedOptions,
              ctx,
              pluginCache,
              pmc,
              entries[idx].externalTsconfigInputs,
              projectHashes[idx],
              dotEnvFileHashes
            ),
          entries.map((e) => e.configFile),
          options,
          context
        );
      } catch (e) {
        if (e instanceof AggregateCreateNodesError) {
          results = e.partialResults ?? [];
          nodeErrors = e.errors;
        } else {
          throw e;
        }
      }

      const allErrors = [...preErrors, ...nodeErrors];
      if (allErrors.length > 0) {
        throw new AggregateCreateNodesError(allErrors, results);
      }
      return results;
    } finally {
      // The daemon can apply another client's env mid-pass (worker message
      // dispatch is unserialized); entries built after that are keyed under
      // the stale pass-start digest, so drop the write and let the next pass
      // rebuild under a coherent key. The generation catches an env that
      // changed and changed back mid-pass, which the digest misses.
      if (
        getDaemonClientEnvGeneration() === ambientEnvGeneration &&
        hashDaemonClientEnv() === ambientEnvHash
      ) {
        pluginCache.writeToDisk();
      }
    }
  },
];

export const createNodesV2 = createNodes;

async function createNodesInternal(
  configFilePath: string,
  normalizedOptions: NormalizedOptions,
  context: CreateNodesContext,
  pluginCache: PluginCache<PlaywrightTargets>,
  pmc: ReturnType<typeof getPackageManagerCommand>,
  externalTsconfigInputs: string[],
  hash: string,
  dotEnvFileHashes: Map<string, string | null>
) {
  const projectRoot = dirname(configFilePath);

  // The createNodes hash covers projectRoot files, the lockfile, and tsconfig,
  // but a workspace-root dotenv a nested project loads is outside it. Fold the
  // consumer chains' dotenv fingerprints into the cache key so a dotenv change
  // rebuilds the inferred targets instead of returning stale ones.
  const chainDotEnvPairs = getChainDotEnvPairs(
    context.workspaceRoot,
    projectRoot,
    normalizedOptions,
    dotEnvFileHashes
  );
  // The gate follows the installed Playwright's probe semantics. A linked
  // install can cross the version floor without touching the lockfile, so the
  // key carries the decision rather than trusting the hash to notice.
  const playwright = installedPlaywrightVersion([
    join(context.workspaceRoot, projectRoot),
    context.workspaceRoot,
  ]);
  const legacyProxiedTls = installedPlaywrightSkipsProxiedTls(playwright);
  const npmConfigProxy = installedPlaywrightReadsNpmConfigProxy(playwright);
  const cacheKey = `${hash}-${hashObject({
    chainDotEnvPairs,
    legacyProxiedTls,
    npmConfigProxy,
  })}`;

  let playwrightTargets = pluginCache.get(cacheKey);
  if (!playwrightTargets) {
    const { taskEnvEvalFailed, ...built } = await buildPlaywrightTargets(
      configFilePath,
      projectRoot,
      normalizedOptions,
      context,
      pmc,
      externalTsconfigInputs,
      chainDotEnvPairs,
      legacyProxiedTls,
      npmConfigProxy
    );
    // The key encodes nothing about evaluation success, so caching a failed
    // evaluation's gate-less fallback would make a transient failure (a
    // timeout, a fork error) permanent; leave it out so the next pass retries.
    if (!taskEnvEvalFailed) {
      pluginCache.set(cacheKey, built);
    }
    playwrightTargets = built;
  }
  const { targets, metadata } = playwrightTargets;

  return {
    projects: {
      [projectRoot]: {
        root: projectRoot,
        targets,
        metadata,
      },
    },
  };
}

async function buildPlaywrightTargets(
  configFilePath: string,
  projectRoot: string,
  options: NormalizedOptions,
  context: CreateNodesContext,
  pmc: ReturnType<typeof getPackageManagerCommand>,
  externalTsconfigInputs: string[],
  chainDotEnvPairs: ChainDotEnvPairs,
  legacyProxiedTls: boolean,
  npmConfigProxy: boolean
): Promise<PlaywrightTargets & { taskEnvEvalFailed: boolean }> {
  // Playwright forbids importing the `@playwright/test` module twice. This would affect running the tests,
  // but we're just reading the config so let's delete the variable they are using to detect this.
  // See: https://github.com/microsoft/playwright/pull/11218/files
  delete (process as any)['__pw_initiator__'];

  // The reads happen inside the consume callback, before the load's env
  // writes are restored: the config object can expose getters that read env
  // it set while loading, so it must not escape the protected scope.
  const {
    consumed: {
      testOutput,
      reporterOutputs,
      ambientWebServers,
      testDir: configTestDir,
      testMatch,
      testIgnore,
      configBrowsers,
    },
    probeEnv: ambientProbeEnv,
    connectEndpoint: ambientConnectEndpoint,
    ambientEnv,
  } = await loadConfigWithProbeEnv(
    join(context.workspaceRoot, configFilePath),
    (config: PlaywrightTestConfig) => ({
      configBrowsers: getConfigBrowsers(config),
      testOutput: getTestOutput(config),
      reporterOutputs: getReporterOutputs(config),
      ambientWebServers: normalizeWebServers(config.webServer),
      testDir: config.testDir,
      // Playwright defaults to the following pattern.
      testMatch: materializeTestPattern(
        config.testMatch ?? '**/*.@(spec|test).?(c|m)[jt]s?(x)'
      ),
      testIgnore: config.testIgnore
        ? materializeTestPattern(config.testIgnore)
        : undefined,
    })
  );

  const namedInputs = getNamedInputs(projectRoot, context);

  const tsconfigJsonInputs = externalTsconfigInputs.map((file) => ({
    json: `{workspaceRoot}/${escapeGlob(file)}`,
    fields: ['compilerOptions', 'extends', 'files', 'include'],
  }));

  const targets: ProjectConfiguration['targets'] = {};
  let metadata: ProjectConfiguration['metadata'];

  // The readiness gate: Playwright's `reuseExistingServer` probe otherwise
  // races the server boot, misses, and spawns its own nested server command
  // whose I/O then leaks into the task.
  //
  // The command, the address and the browsers can read process.env, and
  // createNodes runs without the task's dotenv loaded, so each consumer chain's
  // config evaluates under that chain's task env. Chains whose tasks and gates
  // load the same dotenv inputs share one evaluation; distinct inputs evaluate
  // concurrently and can gate separately.
  const gatesShareDotEnv =
    JSON.stringify(chainDotEnvPairs.gate) ===
    JSON.stringify(chainDotEnvPairs.ciGate);
  const chainsShareDotEnv =
    gatesShareDotEnv &&
    JSON.stringify(chainDotEnvPairs.target) ===
      JSON.stringify(chainDotEnvPairs.ciTarget);
  const e2eGateName = `${options.targetName}--wait-for-webserver`;
  const ciGateName = `${options.ciTargetName}--wait-for-webserver`;
  const ambient: ConfigEvaluation = {
    webServers: ambientWebServers,
    probeEnv: ambientProbeEnv,
    browsers: configBrowsers,
    connectEndpoint: ambientConnectEndpoint,
  };
  const needsConfigBrowsers =
    options.installBrowsers !== false &&
    options.installBrowsers.browsers === undefined;
  const evaluateChain = (target: string, nonAtomizedTarget?: string) =>
    evaluateChainConfig(
      configFilePath,
      projectRoot,
      context.workspaceRoot,
      ambient,
      ambientEnv,
      target,
      nonAtomizedTarget,
      // Even with a configured browser list, the config run under the chain's
      // env decides whether the chain connects to a remote browser.
      ambientWebServers.length > 0 || options.installBrowsers !== false
    );
  const resolveChain = (
    chainConfig: ChainConfig,
    target: string,
    gateTarget: string
  ) =>
    resolveChainWebserver(
      configFilePath,
      projectRoot,
      ambientWebServers,
      ambientEnv,
      chainConfig,
      legacyProxiedTls,
      npmConfigProxy,
      target,
      gateTarget,
      options.waitForWebServer
    );
  let e2eConfig: ChainConfig;
  let ciConfig: ChainConfig;
  let e2eChain: ChainWebserver;
  let ciChain: ChainWebserver;
  if (!options.ciTargetName || chainsShareDotEnv) {
    e2eConfig = ciConfig = await evaluateChain(options.targetName);
    e2eChain = ciChain = resolveChain(
      e2eConfig,
      options.targetName,
      e2eGateName
    );
  } else {
    [e2eConfig, ciConfig] = await Promise.all([
      evaluateChain(options.targetName),
      evaluateChain(options.ciTargetName, options.targetName),
    ]);
    e2eChain = resolveChain(e2eConfig, options.targetName, e2eGateName);
    ciChain = resolveChain(ciConfig, options.ciTargetName, ciGateName);
  }
  const taskEnvEvalFailed =
    e2eConfig.taskEnvEvalFailed || ciConfig.taskEnvEvalFailed;

  const e2eReadyTargetName =
    e2eChain.readinessServers.length > 0 ? e2eGateName : undefined;
  // A shared gate runs under the e2e gate's dotenv, which the ci chain's probe
  // env was only compared against when both gates load the same files.
  const chainsShareGate = gatesShareDotEnv && sameChain(e2eChain, ciChain);
  const ciReadyTargetName =
    ciChain.readinessServers.length > 0
      ? chainsShareGate
        ? e2eReadyTargetName
        : ciGateName
      : undefined;

  const e2eBrowsers = getChainBrowsers(e2eConfig);
  const ciBrowsers = getChainBrowsers(ciConfig);
  let installTargetName: string | undefined;
  if (options.installBrowsers) {
    const installTarget = buildInstallBrowsersTarget(
      options.installBrowsers,
      [...new Set([...e2eBrowsers, ...ciBrowsers])].sort()
    );
    if (installTarget) {
      installTargetName = options.installBrowsers.targetName;
      targets[installTargetName] = installTarget;
    }
  }
  // A chain waits for the install unless it connects to a remote browser or,
  // without a configured browser list, needs no downloaded browser.
  const chainInstallTargetName = (
    chainConfig: ChainConfig,
    chainBrowsers: string[]
  ) =>
    chainBrowsers.length > 0 ||
    (!needsConfigBrowsers && !connectsToRemoteBrowser(chainConfig))
      ? installTargetName
      : undefined;

  const baseTargetConfig: TargetConfiguration = {
    command: 'playwright test',
    options: {
      cwd: '{projectRoot}',
    },
    metadata: {
      technologies: ['playwright'],
      description: 'Runs Playwright Tests',
      help: {
        command: `${pmc.exec} playwright test --help`,
        example: {
          options: {
            workers: 1,
          },
        },
      },
    },
  };

  applyChainDependsOn(
    baseTargetConfig,
    e2eChain,
    e2eReadyTargetName,
    options.waitForServerReady
  );
  dependOnInstallTarget(
    baseTargetConfig,
    chainInstallTargetName(e2eConfig, e2eBrowsers)
  );

  targets[options.targetName] = {
    ...baseTargetConfig,
    cache: true,
    inputs: [
      ...('production' in namedInputs
        ? ['default', '^production', '^{projectRoot}/tsconfig*.json']
        : ['default', '^default']),
      ...tsconfigJsonInputs,
      { externalDependencies: ['@playwright/test'] },
      { env: 'CI' },
    ],
    outputs: getTargetOutputs(
      testOutput,
      reporterOutputs,
      context.workspaceRoot,
      projectRoot
    ),
  };

  if (e2eReadyTargetName) {
    targets[e2eReadyTargetName] = buildWaitForWebserverTarget(
      e2eChain,
      options.webServerTimeout,
      options.waitForServerReady
    );
  }
  if (ciReadyTargetName && ciReadyTargetName !== e2eReadyTargetName) {
    targets[ciReadyTargetName] = buildWaitForWebserverTarget(
      ciChain,
      options.webServerTimeout,
      options.waitForServerReady
    );
  }

  if (options.ciTargetName) {
    // ensure the blob reporter output is the directory containing the blob
    // report files
    const ciReporterOutputs = reporterOutputs.map<ReporterOutput>(
      ([reporter, output]) =>
        reporter === 'blob' && output?.endsWith('.zip')
          ? [reporter, dirname(output)]
          : [reporter, output]
    );
    const ciBaseTargetConfig: TargetConfiguration = {
      ...baseTargetConfig,
      cache: true,
      inputs: [
        ...('production' in namedInputs
          ? ['default', '^production', '^{projectRoot}/tsconfig*.json']
          : ['default', '^default']),
        ...tsconfigJsonInputs,
        { externalDependencies: ['@playwright/test'] },
        { env: 'CI' },
      ],
      outputs: getTargetOutputs(
        testOutput,
        ciReporterOutputs,
        context.workspaceRoot,
        projectRoot
      ),
    };

    // Unconditionally: the chains can differ in ways the shared-gate check
    // deliberately ignores (an extra uncovered server flips parallelism), and
    // re-deriving is a no-op when they match.
    applyChainDependsOn(
      ciBaseTargetConfig,
      ciChain,
      ciReadyTargetName,
      options.waitForServerReady
    );
    dependOnInstallTarget(
      ciBaseTargetConfig,
      chainInstallTargetName(ciConfig, ciBrowsers)
    );

    const groupName = 'E2E (CI)';
    const ciTargetGroup: string[] = [];
    metadata = { targetGroups: { [groupName]: ciTargetGroup } };

    const testDir = configTestDir
      ? joinPathFragments(projectRoot, configTestDir)
      : projectRoot;

    const dependsOn: TargetDependencyConfig[] = [];

    const testFiles = await getAllTestFiles({
      context,
      path: testDir,
      testMatch,
      testIgnore,
    });

    for (const testFile of testFiles) {
      const outputSubfolder = relative(projectRoot, testFile)
        .replace(/[\/\\]/g, '-')
        .replace(/\./g, '-');
      const relativeSpecFilePath = normalizePath(
        relative(projectRoot, testFile)
      );

      if (relativeSpecFilePath.includes('../')) {
        throw new Error(
          '@nx/playwright/plugin attempted to run tests outside of the project root. This is not supported and should not happen. Please open an issue at https://github.com/nrwl/nx/issues/new/choose with the following information:\n\n' +
            `\n\n${JSON.stringify(
              {
                projectRoot,
                testFile,
                testFiles,
                context,
                testDir,
                testMatch,
                testIgnore,
              },
              null,
              2
            )}`
        );
      }

      const targetName = `${options.ciTargetName}--${relativeSpecFilePath}`;
      ciTargetGroup.push(targetName);
      targets[targetName] = applyTestFileDirectives(
        {
          ...ciBaseTargetConfig,
          options: {
            ...ciBaseTargetConfig.options,
            env: getAtomizedTaskEnvVars(reporterOutputs, outputSubfolder),
          },
          outputs: getAtomizedTaskOutputs(
            testOutput,
            reporterOutputs,
            context.workspaceRoot,
            projectRoot,
            outputSubfolder
          ),
          command: `${baseTargetConfig.command} ${quoteShellArg(
            relativeSpecFilePath
          )} --output=${quoteShellArg(
            joinPathFragments(testOutput, outputSubfolder)
          )}`,
          metadata: {
            technologies: ['playwright'],
            description: `Runs Playwright Tests in ${relativeSpecFilePath} in CI`,
            help: {
              command: `${pmc.exec} playwright test --help`,
              example: {
                options: {
                  workers: 1,
                },
              },
            },
          },
        },
        context.workspaceRoot,
        testFile,
        { ignoreServerInputs: true }
      );

      dependsOn.push({
        target: targetName,
        params: 'forward',
        options: 'forward',
      });
    }

    targets[options.ciTargetName] ??= {};

    targets[options.ciTargetName] = {
      executor: 'nx:noop',
      cache: ciBaseTargetConfig.cache,
      inputs: ciBaseTargetConfig.inputs,
      outputs: ciBaseTargetConfig.outputs,
      dependsOn,
      metadata: {
        technologies: ['playwright'],
        description: 'Runs Playwright Tests in CI',
        nonAtomizedTarget: options.targetName,
        help: {
          command: `${pmc.exec} playwright test --help`,
          example: {
            options: {
              workers: 1,
            },
          },
        },
      },
    };

    if (chainRequiresSerialization(ciChain)) {
      targets[options.ciTargetName].parallelism = false;
    }
    // The gate stays out of the group: a group member runs under the atomized
    // target's dotenv files, and the gate's env was checked against its own.
    ciTargetGroup.push(options.ciTargetName);

    // infer the task to merge the reports from the atomized tasks
    const mergeReportsTargetOutputs = new Set<string>();
    for (const [reporter, output] of reporterOutputs) {
      if (reporter !== 'blob' && output) {
        mergeReportsTargetOutputs.add(
          normalizeOutput(output, context.workspaceRoot, projectRoot)
        );
      }
    }
    targets[options.mergeReportsTargetName] = {
      executor: '@nx/playwright:merge-reports',
      continuous: false,
      cache: true,
      inputs: ciBaseTargetConfig.inputs,
      outputs: Array.from(mergeReportsTargetOutputs),
      options: {
        config: normalizePath(relative(projectRoot, configFilePath)),
        expectedSuites: dependsOn.length,
      },
      metadata: {
        technologies: ['playwright'],
        description:
          'Merges Playwright blob reports from atomized tasks to produce unified reports for the configured reporters.',
      },
    };
    ciTargetGroup.push(options.mergeReportsTargetName);
  }

  return { targets, metadata, taskEnvEvalFailed };
}

async function getAllTestFiles(opts: {
  context: CreateNodesContext;
  path: string;
  testMatch: NonNullable<PlaywrightTestConfig['testMatch']>;
  testIgnore: PlaywrightTestConfig['testIgnore'];
}) {
  const files = await getFilesInDirectoryUsingContext(
    opts.context.workspaceRoot,
    opts.path
  );
  const matcher = createMatcher(opts.testMatch);
  const ignoredMatcher = opts.testIgnore
    ? createMatcher(opts.testIgnore)
    : () => false;
  return files.filter((file) => matcher(file) && !ignoredMatcher(file));
}

// Copies a test file pattern off a just-loaded config: an array element or a
// property can be a getter reading env the load wrote, so every read has to
// happen before that env is restored, and a cloned RegExp leaves no
// config-owned object behind.
function materializeTestPattern(
  pattern: string | RegExp | Array<string | RegExp>
): string | RegExp | Array<string | RegExp> {
  const clone = (p: string | RegExp) =>
    typeof p === 'string' ? p : new RegExp(p.source, p.flags);
  return Array.isArray(pattern) ? Array.from(pattern, clone) : clone(pattern);
}

function createMatcher(
  pattern: string | RegExp | Array<string | RegExp>
): (path: string) => boolean {
  if (Array.isArray(pattern)) {
    const matchers = pattern.map((p) => createMatcher(p));
    return (path: string) => matchers.some((m) => m(path));
  } else if (pattern instanceof RegExp) {
    return (path: string) => pattern.test(path);
  } else {
    return (path: string) => {
      try {
        return minimatch(path, pattern);
      } catch (e) {
        throw new Error(
          `Error matching ${path} with ${pattern}: ${
            e instanceof Error ? e.message : String(e)
          }`
        );
      }
    };
  }
}

function normalizeOptions(
  options: PlaywrightPluginOptions | undefined
): NormalizedOptions {
  const ciTargetName = options?.ciTargetName ?? 'e2e-ci';

  return {
    ...options,
    targetName: options?.targetName ?? 'e2e',
    ciTargetName,
    mergeReportsTargetName: `${ciTargetName}--merge-reports`,
    waitForWebServer: options?.waitForWebServer ?? false,
    waitForServerReady: options?.waitForServerReady !== false,
    installBrowsers: normalizeInstallBrowsersOptions(options?.installBrowsers),
  };
}

function normalizeInstallBrowsersOptions(
  option: PlaywrightPluginOptions['installBrowsers']
): NormalizedInstallBrowsersOptions | false {
  if (option === false) {
    return false;
  }
  const configured =
    typeof option === 'object' && option !== null ? option : {};
  return {
    ...configured,
    targetName: configured.targetName ?? 'playwright-install',
  };
}

function buildInstallBrowsersTarget(
  options: NormalizedInstallBrowsersOptions,
  configBrowsers: string[]
): TargetConfiguration | null {
  const browsers = options.browsers ?? configBrowsers;
  if (browsers !== 'all' && browsers.length === 0) {
    return null;
  }
  return {
    executor: '@nx/playwright:install-browsers',
    cache: false,
    options: {
      ...(browsers === 'all' ? {} : { browsers }),
      ...(options.withDeps === undefined ? {} : { withDeps: options.withDeps }),
    },
    metadata: {
      technologies: ['playwright'],
      description: 'Installs the browsers the Playwright tests use.',
    },
  };
}

function dependOnInstallTarget(
  targetConfig: TargetConfiguration,
  installTargetName: string | undefined
): void {
  if (installTargetName) {
    targetConfig.dependsOn = [
      ...(targetConfig.dependsOn ?? []),
      { target: installTargetName },
    ];
  }
}

function getTestOutput(playwrightConfig: PlaywrightTestConfig): string {
  const { outputDir } = playwrightConfig;
  if (outputDir) {
    return outputDir;
  } else {
    return './test-results';
  }
}

function getTargetOutputs(
  testOutput: string,
  reporterOutputs: Array<ReporterOutput>,
  workspaceRoot: string,
  projectRoot: string
): string[] {
  const outputs = new Set<string>();
  outputs.add(normalizeOutput(testOutput, workspaceRoot, projectRoot));
  for (const [, output] of reporterOutputs) {
    if (!output) {
      continue;
    }

    outputs.add(normalizeOutput(output, workspaceRoot, projectRoot));
  }
  return Array.from(outputs);
}

function getAtomizedTaskOutputs(
  testOutput: string,
  reporterOutputs: Array<ReporterOutput>,
  workspaceRoot: string,
  projectRoot: string,
  subFolder: string
): string[] {
  const outputs = new Set<string>();
  outputs.add(
    normalizeOutput(
      addSubfolderToOutput(testOutput, subFolder),
      workspaceRoot,
      projectRoot
    )
  );

  for (const [reporter, output] of reporterOutputs) {
    if (!output) {
      continue;
    }

    if (reporter === 'blob') {
      const blobOutput = normalizeAtomizedTaskBlobReportOutput(
        output,
        subFolder
      );
      outputs.add(normalizeOutput(blobOutput, workspaceRoot, projectRoot));
      continue;
    }

    outputs.add(
      normalizeOutput(
        addSubfolderToOutput(output, subFolder),
        workspaceRoot,
        projectRoot
      )
    );
  }

  return Array.from(outputs);
}

function addSubfolderToOutput(output: string, subfolder: string): string {
  const parts = parse(output);
  if (parts.ext !== '') {
    return joinPathFragments(parts.dir, subfolder, parts.base);
  }
  return joinPathFragments(output, subfolder);
}

// The dotenv files a chain's task would load, as sorted (workspace-relative
// path, content hash) pairs of the files that exist. Hashed into the
// PluginCache key so a dotenv change the createNodes hash does not cover still
// rebuilds the inferred targets, and compared across the two chains so
// identical dotenv inputs share one config resolution.
type DotEnvPairs = Array<[path: string, hash: string]>;

// The dotenv files each consumer chain's task loads and the ones its readiness
// gate target loads. The gate's decide the env its probe runs under.
interface ChainDotEnvPairs {
  target: DotEnvPairs;
  ciTarget: DotEnvPairs;
  gate: DotEnvPairs;
  ciGate: DotEnvPairs;
}

function getChainDotEnvPairs(
  workspaceRoot: string,
  projectRoot: string,
  options: NormalizedOptions,
  fileHashes: Map<string, string | null>
): ChainDotEnvPairs {
  const pairsFor = (target: string, nonAtomizedTarget?: string) =>
    getDotEnvPairsForTask(
      workspaceRoot,
      projectRoot,
      target,
      nonAtomizedTarget,
      fileHashes
    );
  const target = pairsFor(options.targetName);
  const gate = pairsFor(`${options.targetName}--wait-for-webserver`);
  return {
    target,
    ciTarget: options.ciTargetName
      ? pairsFor(options.ciTargetName, options.targetName)
      : target,
    gate,
    ciGate: options.ciTargetName
      ? pairsFor(`${options.ciTargetName}--wait-for-webserver`)
      : gate,
  };
}

function getDotEnvPairsForTask(
  workspaceRoot: string,
  projectRoot: string,
  target: string,
  nonAtomizedTarget: string | undefined,
  fileHashes: Map<string, string | null>
): DotEnvPairs {
  const pairs: DotEnvPairs = [];
  for (const file of getEnvPathsForTask(
    projectRoot,
    target,
    undefined,
    nonAtomizedTarget
  )) {
    let fileHash = fileHashes.get(file);
    if (fileHash === undefined) {
      fileHash = hashFile(join(workspaceRoot, file));
      fileHashes.set(file, fileHash);
    }
    if (fileHash !== null) {
      pairs.push([file, fileHash]);
    }
  }
  return pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

interface ChainConfig {
  evaluation: ConfigEvaluation;
  taskEnv: NodeJS.ProcessEnv;
  // Set when the evaluation failed and fell back to the ambient one. It keeps
  // that degraded result out of the plugin cache so a later pass retries.
  taskEnvEvalFailed: boolean;
}

// Evaluates the config the way a consumer chain's (`e2e` or the atomized
// `e2e-ci`) tasks would. With `reevaluate` set and a chain task env that
// differs from the graph-time ambient env, the config is re-evaluated in a
// child under that env so env-derived values resolve the way the task will;
// otherwise the ambient evaluation is reused. A failed re-evaluation falls back
// to the ambient one: a config bug or timeout should degrade to master's
// behavior, not kill graph construction for most commands.
async function evaluateChainConfig(
  configFilePath: string,
  projectRoot: string,
  workspaceRoot: string,
  ambient: ConfigEvaluation,
  ambientEnv: NodeJS.ProcessEnv,
  target: string,
  nonAtomizedTarget: string | undefined,
  reevaluate: boolean
): Promise<ChainConfig> {
  // Base every env reconstruction on the locked ambient snapshot, never on the
  // live process.env: another config's in-process load can be writing env
  // concurrently, and a transient write read as ambient would mask the values
  // this chain's dotenv files set.
  const taskEnv = getGraphTimeDotEnvForTask(
    projectRoot,
    target,
    undefined,
    nonAtomizedTarget,
    ambientEnv
  );
  if (!reevaluate || !taskEnvDivergesFromAmbient(taskEnv, ambientEnv)) {
    return { evaluation: ambient, taskEnv, taskEnvEvalFailed: false };
  }
  try {
    return {
      evaluation: await resolveWebServersUnderEnv(
        configFilePath,
        workspaceRoot,
        taskEnv
      ),
      taskEnv,
      taskEnvEvalFailed: false,
    };
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    const readiness =
      ambient.webServers.length > 0
        ? ` and no web server readiness task is inferred for ${target}`
        : '';
    emitPluginWorkerLog(
      'warn',
      `@nx/playwright: could not evaluate ${configFilePath} under the ${target} task env. Targets are inferred from the ambient config evaluation${readiness}.\n${detail}`
    );
    return { evaluation: ambient, taskEnv, taskEnvEvalFailed: true };
  }
}

// Resolves the web server command tasks and readiness servers a consumer chain
// would see from its config evaluation. A config with no ambient `webServer`
// yields nothing to depend on or gate, even when the chain's evaluation finds
// one: a `webServer` entry whose existence (not address) depends on
// task-scoped env is not detected. When `inferReadiness` is false the gate is
// opted out: the resolved command tasks still become dependencies, but no
// readiness servers are returned. A failed evaluation skips the gate for the
// chain: an unverified address must not become a gate the daemon then caches.
function resolveChainWebserver(
  configFilePath: string,
  projectRoot: string,
  ambientWebServers: ResolvedWebServer[],
  ambientEnv: NodeJS.ProcessEnv,
  {
    evaluation: { webServers, probeEnv },
    taskEnv,
    taskEnvEvalFailed,
  }: ChainConfig,
  legacyProxiedTls: boolean,
  npmConfigProxy: boolean,
  target: string,
  gateTarget: string,
  inferReadiness: boolean
): ChainWebserver {
  if (ambientWebServers.length === 0) {
    return { commandTasks: [], readinessServers: [], uncoveredServers: 0 };
  }

  const { commandTasks, uncoveredServers } = getWebserverCommandTasks(
    webServers,
    configFilePath
  );
  let readinessServers: WebserverReadinessServer[] = [];
  if (inferReadiness && !taskEnvEvalFailed) {
    readinessServers = commandTasks
      .map(toReadinessServer)
      .filter(Boolean) as WebserverReadinessServer[];
    // The gate runs as its own target under its own dotenv and never loads the
    // config, so a change to the probe transport (a proxy exclusion, a CA
    // bundle) the task's dotenv or its config makes never reaches it and the
    // gate could fail where Playwright's own probe passes. The dependencies
    // stay; readiness falls back to Playwright's probe. Node reads
    // NODE_EXTRA_CA_CERTS once at startup, so the value the task starts with
    // is the one its probe trusts, whatever the config writes.
    const divergingProbeVars = getProbeEnvDivergence(
      readinessServers,
      { ...probeEnv, NODE_EXTRA_CA_CERTS: taskEnv.NODE_EXTRA_CA_CERTS },
      getGraphTimeDotEnvForTask(
        projectRoot,
        gateTarget,
        undefined,
        undefined,
        ambientEnv
      ),
      legacyProxiedTls,
      npmConfigProxy
    );
    if (divergingProbeVars.length > 0) {
      readinessServers = [];
      emitPluginWorkerLog(
        'warn',
        `@nx/playwright: under the ${target} task, ${divergingProbeVars.join(
          ', '
        )} changes how its web server would be probed, which the readiness task cannot reproduce. No web server readiness task is inferred for ${target}.`
      );
    }
  }
  return { commandTasks, readinessServers, uncoveredServers };
}

// Playwright connects to this endpoint instead of launching a browser, in
// every project, and reads it after the config runs. An evaluation reused from
// the ambient one ran without the chain's dotenv files, so the chain's value
// counts unless the config set or cleared it.
function connectsToRemoteBrowser({
  evaluation: { connectEndpoint },
  taskEnv,
}: ChainConfig): boolean {
  return !!(connectEndpoint.changedByConfig
    ? connectEndpoint.value
    : taskEnv.PW_TEST_CONNECT_WS_ENDPOINT);
}

function getChainBrowsers(chainConfig: ChainConfig): string[] {
  return connectsToRemoteBrowser(chainConfig)
    ? []
    : chainConfig.evaluation.browsers;
}

// Two chains share a gate only when both the readiness servers and the serve
// command tasks (which become the gate's and the tasks' dependsOn) match.
function sameChain(a: ChainWebserver, b: ChainWebserver): boolean {
  return (
    JSON.stringify(a.commandTasks) === JSON.stringify(b.commandTasks) &&
    JSON.stringify(a.readinessServers) === JSON.stringify(b.readinessServers)
  );
}

function buildWaitForWebserverTarget(
  chain: ChainWebserver,
  webServerTimeout: number | undefined,
  waitForServerReady: boolean
): TargetConfiguration {
  return {
    executor: '@nx/playwright:wait-for-webserver',
    cache: false,
    options: {
      servers: chain.readinessServers,
      ...(webServerTimeout != null ? { timeout: webServerTimeout } : {}),
    },
    dependsOn: getDependsOn(chain.commandTasks, waitForServerReady),
    metadata: {
      technologies: ['playwright'],
      description:
        'Waits for the E2E web server(s) to be ready before the Playwright test tasks run.',
    },
  };
}

// One entry per (config, command) for the lifetime of the process: the two
// chains and every graph recomputation re-derive the same tasks, and the
// warning is about the config's content, not about any single run.
const warnedUnparseableCommands = new Set<string>();

// Test seam: the warn-once set outlives a spec file's cases.
export function _clearWarnedUnparseableCommands(): void {
  warnedUnparseableCommands.clear();
}

function getWebserverCommandTasks(
  webServers: ResolvedWebServer[],
  configFilePath: string
): { commandTasks: WebserverCommandTask[]; uncoveredServers: number } {
  const commandTasks: WebserverCommandTask[] = [];
  let uncoveredServers = 0;

  for (const server of webServers) {
    if (!server.reuseExistingServer) {
      continue;
    }
    // An unchecked config can omit `command` (Playwright's own type requires
    // it); nothing runs, so there is nothing to depend on or gate.
    if (typeof server.command !== 'string') {
      uncoveredServers++;
      continue;
    }
    // Playwright races a `wait.stdout`/`wait.stderr` regex against the address
    // probe and stores the match's named capture groups in the env, both tied
    // to the process Playwright starts itself. A task-started server would be
    // reused without them, or raced by a duplicate launch while it boots, so
    // such a server gets no inferred dependency and no gate.
    if (server.waitsForOutput) {
      uncoveredServers++;
      continue;
    }
    // A `webServer.env` only reaches the process Playwright starts itself. A
    // task-started server would run without it, listening at a different
    // address or silently reused missing the env the tests rely on, so only
    // Playwright can launch such a server: no inferred dependency and no gate.
    if (server.hasEnv) {
      uncoveredServers++;
      continue;
    }

    const task = parseTaskFromCommand(server.command);
    if (task) {
      commandTasks.push({
        ...task,
        port: server.port,
        url: server.url,
        ignoreHTTPSErrors: server.ignoreHTTPSErrors,
        timeout: server.timeout,
      });
    } else {
      uncoveredServers++;
      // A command that never invokes nx (`npm run start`, `vite`) was never
      // meant to map to a task, so its skip warrants no warning.
      if (/(^|\s)nx(@\S+)?\s/.test(server.command)) {
        const warnedKey = `${configFilePath}|${server.command}`;
        if (!warnedUnparseableCommands.has(warnedKey)) {
          warnedUnparseableCommands.add(warnedKey);
          emitPluginWorkerLog(
            'warn',
            `@nx/playwright: could not infer an Nx task from the webServer command "${server.command}" in ${configFilePath}, so no serve dependency or readiness wait is inferred for it.`
          );
        }
      }
    }
  }

  return { commandTasks, uncoveredServers };
}

// Playwright throws when `port` and `url` are both truthy, but a present
// `port` (even 0) still selects its TCP-only probe, whose target comes from
// the derived url rather than the option: the url's port for `port: 0` plus
// `url`, and 0, which can never connect, when that url carries no explicit
// port. An unchecked `playwright.config.js` can also carry a `port` Playwright
// coerces but the readiness task can't probe. Gate only on the shapes the task
// probes the same way; the rest is left to Playwright.
function toReadinessServer(
  task: WebserverCommandTask
): WebserverReadinessServer | undefined {
  // The inferred dependency runs the target without the command's trailing
  // `:configuration` (a task dependency cannot carry one), so the server it
  // starts can listen at a different address than the configured one. Gating
  // on that address would wait out the whole budget; leave readiness to
  // Playwright's own probe instead.
  if (task.hasConfiguration) {
    return undefined;
  }

  let server: WebserverReadinessServer;
  if (typeof task.port === 'number' && task.port) {
    server = { port: task.port };
  } else if (
    typeof task.url === 'string' &&
    task.url &&
    task.port === undefined
  ) {
    server = { url: task.url };
  } else {
    return undefined;
  }

  if (task.ignoreHTTPSErrors) {
    server.ignoreHTTPSErrors = true;
  }
  // Carry each server's own `webServer.timeout` (the budget Playwright waits
  // for a server it starts) so a slow server is not cut short and a fast one
  // is not given another server's budget. Guard the type like `port`/`url`
  // above: an unchecked `.js` config can carry a non-number the gate task's
  // schema would then reject at run time.
  if (typeof task.timeout === 'number' && Number.isFinite(task.timeout)) {
    server.timeout = task.timeout;
  }

  return server;
}

function parseTaskFromCommand(command: string): {
  project: string;
  target: string;
  hasConfiguration: boolean;
} | null {
  const nxRunRegex =
    /^(?:(?:npx|yarn|bun|bunx|bun x|pnpm|pnpm exec|pnpx) )?nx run (\S+:\S+)$/;
  const infixRegex =
    /^(?:(?:npx|yarn|bun|bunx|bun x|pnpm|pnpm exec|pnpx) )?nx (\S+ \S+)$/;

  const nxRunMatch = command.match(nxRunRegex);
  if (nxRunMatch) {
    // Truthiness rather than `!== undefined`: a trailing colon (`app:serve:`)
    // splits to an empty configuration, which behaves as none.
    const [project, target, configuration] = nxRunMatch[1].split(':');
    return { project, target, hasConfiguration: !!configuration };
  }

  const infixMatch = command.match(infixRegex);
  if (infixMatch) {
    const [target, project] = infixMatch[1].split(' ');
    return { project, target, hasConfiguration: false };
  }

  return null;
}

// Whether tasks consuming the chain's servers must not run in parallel: with
// no inferred serve task, or with any reused server no task covers, something
// the graph cannot see starts a server, and concurrent consumers would race
// it (each launching its own copy, or tearing it down under the others).
function chainRequiresSerialization(chain: ChainWebserver): boolean {
  return !chain.commandTasks.length || chain.uncoveredServers > 0;
}

// A chain with inferred serve tasks depends on them (and its gate, when one
// was inferred). Set together with parallelism so a config that inherits one
// state (the atomized CI base copies the e2e config) cannot end up carrying
// both.
function applyChainDependsOn(
  targetConfig: TargetConfiguration,
  chain: ChainWebserver,
  readyTargetName: string | undefined,
  waitForServerReady: boolean
): void {
  if (chain.commandTasks.length) {
    const serverDependsOn = getDependsOn(
      chain.commandTasks,
      waitForServerReady
    );
    targetConfig.dependsOn = readyTargetName
      ? [...serverDependsOn, { target: readyTargetName }]
      : serverDependsOn;
  } else {
    delete targetConfig.dependsOn;
  }
  if (chainRequiresSerialization(chain)) {
    targetConfig.parallelism = false;
  } else {
    delete targetConfig.parallelism;
  }
}

function getDependsOn(
  tasks: Array<{ project: string; target: string }>,
  waitForServerReady: boolean
): TargetDependencyConfig[] {
  const projectsPerTask = new Map<string, string[]>();

  for (const { project, target } of tasks) {
    const projects = projectsPerTask.get(target);
    if (projects) {
      projects.push(project);
    } else {
      projectsPerTask.set(target, [project]);
    }
  }

  return Array.from(projectsPerTask.entries()).map(([target, projects]) => ({
    projects,
    target,
    ...(waitForServerReady ? { waitFor: 'ready' as const } : {}),
  }));
}

function normalizeOutput(
  path: string,
  workspaceRoot: string,
  projectRoot: string
): string {
  const fullProjectRoot = resolve(workspaceRoot, projectRoot);
  const fullPath = resolve(fullProjectRoot, path);
  const pathRelativeToProjectRoot = normalizePath(
    relative(fullProjectRoot, fullPath)
  );
  if (pathRelativeToProjectRoot.startsWith('..')) {
    return joinPathFragments(
      '{workspaceRoot}',
      relative(workspaceRoot, fullPath)
    );
  }
  return joinPathFragments('{projectRoot}', pathRelativeToProjectRoot);
}

function getAtomizedTaskEnvVars(
  reporterOutputs: Array<ReporterOutput>,
  outputSubfolder: string
): Record<string, string> {
  const env: Record<string, string> = {};
  for (let [reporter, output] of reporterOutputs) {
    if (!output) {
      continue;
    }

    if (reporter === 'blob') {
      output = normalizeAtomizedTaskBlobReportOutput(output, outputSubfolder);
    } else {
      // add subfolder to the output to make them unique
      output = addSubfolderToOutput(output, outputSubfolder);
    }

    const outputExtname = parse(output).ext;
    const isFile = outputExtname !== '';
    let envVarName: string;
    envVarName = `PLAYWRIGHT_${reporter.toUpperCase()}_OUTPUT_${
      isFile ? 'FILE' : 'DIR'
    }`;

    env[envVarName] = output;
    // Also set PLAYWRIGHT_HTML_REPORT for Playwright prior to 1.45.0.
    // HTML prior to this version did not follow the pattern of "PLAYWRIGHT_<REPORTER>_OUTPUT_<FILE|DIR>".
    if (reporter === 'html') {
      env['PLAYWRIGHT_HTML_REPORT'] = env[envVarName];
    }
  }
  return env;
}

function normalizeAtomizedTaskBlobReportOutput(
  output: string,
  subfolder: string
): string {
  // set unique name for the blob report file
  return output.endsWith('.zip')
    ? joinPathFragments(dirname(output), `${subfolder}.zip`)
    : joinPathFragments(output, `${subfolder}.zip`);
}

interface PlaywrightEntry {
  configFile: string;
  projectRoot: string;
  externalTsconfigInputs: string[];
}

async function filterPlaywrightConfigs(
  configFilePaths: readonly string[],
  context: CreateNodesContext
): Promise<{
  entries: PlaywrightEntry[];
  preErrors: Array<[string, Error]>;
}> {
  const preErrors: Array<[string, Error]> = [];
  const candidates = await Promise.all(
    configFilePaths.map(async (configFile): Promise<PlaywrightEntry | null> => {
      try {
        const projectRoot = dirname(configFile);
        const siblingFiles = readdirSync(
          join(context.workspaceRoot, projectRoot)
        );
        if (
          !siblingFiles.includes('package.json') &&
          !siblingFiles.includes('project.json')
        ) {
          return null;
        }
        const externalTsconfigInputs = collectExternalTsconfigInputs(
          projectRoot,
          context.workspaceRoot
        );
        return { configFile, projectRoot, externalTsconfigInputs };
      } catch (e) {
        preErrors.push([configFile, e as Error]);
        return null;
      }
    })
  );
  return {
    entries: candidates.filter((c): c is PlaywrightEntry => c !== null),
    preErrors,
  };
}

/**
 * Collects tsconfig files read by the Playwright task that are NOT already
 * covered by other inputs, returned as workspace-relative paths.
 *
 * Sources:
 * - The project tsconfig's `extends` chain (compile-time config loading)
 * - The workspace root `tsconfig.json` (read at runtime by
 *   `isUsingTsSolutionSetup`, which `nxE2EPreset` calls from the Playwright
 *   worker to pick the output directory convention)
 *
 * Exclusions:
 * - Files inside the project root — covered by `default`
 * - The native `TsConfiguration` hash instruction file at the workspace
 *   root (`tsconfig.base.json` when it exists, otherwise `tsconfig.json`)
 * - Files under `node_modules` — invalidated via the lockfile
 * - Paths outside the workspace — cannot be expressed as inputs
 */
function collectExternalTsconfigInputs(
  projectRoot: string,
  workspaceRoot: string
): string[] {
  const rootTsConfigName = getRootTsConfigFileName();
  const projectPrefix = `${projectRoot}/`;
  const collected: string[] = [];
  const seen = new Set<string>();

  const visit = (absolutePath: string): 'continue' => {
    const wsRelative = relative(workspaceRoot, absolutePath)
      .split(sep)
      .join('/');
    if (seen.has(wsRelative)) return 'continue';
    seen.add(wsRelative);
    if (wsRelative.startsWith('../') || wsRelative === '..') return 'continue';
    if (
      wsRelative.startsWith('node_modules/') ||
      wsRelative.includes('/node_modules/')
    ) {
      return 'continue';
    }
    if (wsRelative === projectRoot || wsRelative.startsWith(projectPrefix)) {
      return 'continue';
    }
    if (wsRelative === rootTsConfigName) return 'continue';
    collected.push(wsRelative);
    return 'continue';
  };

  const projectTsconfig = join(workspaceRoot, projectRoot, 'tsconfig.json');
  if (existsSync(projectTsconfig)) {
    walkTsconfigExtendsChain(projectTsconfig, visit);
  }

  const rootTsconfig = join(workspaceRoot, 'tsconfig.json');
  if (existsSync(rootTsconfig)) {
    walkTsconfigExtendsChain(rootTsconfig, visit);
  }

  return collected;
}
