import {
  detectPackageManager,
  getPackageManagerCommand,
  getPackageManagerVersion,
  ExecutorContext,
  readJsonFile,
} from '@nx/devkit';
import { safeExecFileSync } from '@nx/devkit/internal';
import { statSync } from 'fs';
import { env as appendLocalEnv } from 'npm-run-path';
import { join } from 'path';
import { parse } from 'semver';
import { isLocallyLinkedPackageVersion } from '../../utils/is-locally-linked-package-version';
import { parseRegistryOptions } from '../../utils/npm-config';
import { extractNpmPublishJsonData } from './extract-npm-publish-json-data';
import { logTar, type PublishedTarball } from './log-tar';
import { PublishExecutorSchema } from './schema';
import chalk = require('chalk');

const LARGE_BUFFER = 1024 * 1000000;

interface ExecOutputError {
  stdout?: Buffer | string | null;
  stderr?: Buffer | string | null;
}

function isExecOutputError(err: unknown): err is ExecOutputError {
  return typeof err === 'object' && err !== null;
}

function processEnv(color: boolean) {
  const env = {
    ...process.env,
    ...appendLocalEnv(),
  };

  if (color) {
    env.FORCE_COLOR = `${color}`;
  }
  return env;
}

// npm enforces `devEngines.packageManager` on every command, even a read-only
// `view`, so a workspace that pins a non-npm manager aborts the registry calls
// below with EBADDEVENGINES (pnpm's `onFail: "download"` is treated as an error
// by npm). force downgrades the mismatch to a warning. Scoped to the npm
// registry spawns; the publish command itself is left untouched.
function npmRegistryEnv() {
  return { ...processEnv(true), npm_config_force: 'true' };
}

function isAlreadyPublishedPublishError(
  stdoutData?: any,
  stderr = '',
  stdout = ''
): boolean {
  const error = stdoutData?.error;
  const errorMessage = [
    error?.summary,
    error?.detail,
    error?.message,
    error?.body?.error,
    stderr,
    stdout,
  ]
    .filter(Boolean)
    .join('\n');

  return (
    error?.code === 'EPUBLISHCONFLICT' ||
    errorMessage.includes(
      'You cannot publish over the previously published versions'
    ) ||
    (error?.code === 'E409' &&
      errorMessage.includes('this package is already present'))
  );
}

function isNpmViewNotFoundError(err: any): boolean {
  if (err.code === 'ENOBUFS' || err.signal) {
    return false;
  }

  try {
    const errorCode = JSON.parse(err.stdout?.toString() || '{}').error?.code;
    if (errorCode) {
      return errorCode === 'E404';
    }
  } catch {}

  return /(?:^|\n)npm (?:ERR!|error) code E404(?:\n|$)/i.test(
    err.stderr?.toString() || ''
  );
}

const PNPM_VIEW_NOT_FOUND_ERROR_CODES = new Set([
  'ERR_PNPM_FETCH_404',
  'ERR_PNPM_PACKAGE_NOT_FOUND',
  'ERR_PNPM_NO_VERSIONS',
]);

function isPnpmViewNotFoundError(err: any): boolean {
  if (err.code === 'ENOBUFS' || err.signal) {
    return false;
  }

  try {
    const errorCode = JSON.parse(err.stdout?.toString() || '{}').error?.code;
    if (errorCode) {
      return PNPM_VIEW_NOT_FOUND_ERROR_CODES.has(errorCode);
    }
  } catch {}

  const combinedOutput = [err.stderr?.toString(), err.stdout?.toString()].join(
    '\n'
  );
  return /\b(?:ERR_PNPM_FETCH_404|ERR_PNPM_PACKAGE_NOT_FOUND|ERR_PNPM_NO_VERSIONS)\b/.test(
    combinedOutput
  );
}

function usesNativePnpmRegistryCommands(
  pm: ReturnType<typeof detectPackageManager>,
  cwd: string
): boolean {
  if (pm !== 'pnpm') {
    return false;
  }
  try {
    return (parse(getPackageManagerVersion('pnpm', cwd))?.major ?? 0) >= 11;
  } catch {
    return false;
  }
}

export default async function runExecutor(
  options: PublishExecutorSchema,
  context: ExecutorContext
) {
  const pm = detectPackageManager();
  const usePnpmRegistryCommands = usesNativePnpmRegistryCommands(
    pm,
    context.root
  );

  // Check if npm is installed (needed for dist-tag management and as fallback for view command)
  let isNpmInstalled = false;
  try {
    isNpmInstalled =
      safeExecFileSync('npm', ['--version'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() !== '';
  } catch {
    // Allow missing npm when using bun or pnpm 11+ (native view/dist-tag/publish)
    if (pm !== 'bun' && !usePnpmRegistryCommands) {
      console.error(
        `npm was not found in the current environment. This is only supported when using \`bun\` as a package manager, but your detected package manager is "${pm}"`
      );
      return {
        success: false,
      };
    }
  }

  /**
   * We need to check both the env var and the option because the executor may have been triggered
   * indirectly via dependsOn, in which case the env var will be set, but the option will not.
   */
  const isDryRun = process.env.NX_DRY_RUN === 'true' || options.dryRun || false;

  const projectConfig =
    context.projectsConfigurations!.projects[context.projectName!]!;

  const packageRoot = join(
    context.root,
    options.packageRoot ?? projectConfig.root
  );

  const packageJsonPath = join(packageRoot, 'package.json');
  const packageJson = readJsonFile(packageJsonPath);
  const packageName = packageJson.name;

  /**
   * Whether or not dynamically replacing local dependency protocols (such as "workspace:*") is supported during `nx release publish` is
   * dependent on the package manager the user is using.
   *
   * npm does not support the workspace protocol at all, and `npm publish` does not support dynamically updating locally linked packages
   * during its packing phase, so we give the user a clear error message informing them of that.
   *
   * - `pnpm publish` provides ideal support, it has the possibility of providing JSON output consistent with npm
   * - `bun publish`, provides very good support, including all the flags we need apart from the JSON output, so we just have to accept that
   * it will look and feel different and print what it gives us and perform one bit of string manipulation for the dry-run case.
   * - `yarn npm publish`, IS NOT YET SUPPORTED, and will be tricky because it does not support the majority of the flags we need. However, it
   * does support replacing local dependency protocols with the correct version during its packing phase.
   */
  if (pm === 'npm' || pm === 'yarn') {
    const depTypes = ['dependencies', 'devDependencies', 'peerDependencies'];
    for (const depType of depTypes) {
      const deps = packageJson[depType];
      if (deps) {
        for (const depName in deps) {
          if (isLocallyLinkedPackageVersion(deps[depName])) {
            if (pm === 'npm') {
              console.error(
                `Error: Cannot publish package "${packageName}" because it contains a local dependency protocol in its "${depType}", and your package manager is npm.

Please update the local dependency on "${depName}" to be a valid semantic version (e.g. using \`nx release\`) before publishing, or switch to pnpm or bun as a package manager, which support dynamically replacing these protocols during publishing.`
              );
            } else if (pm === 'yarn') {
              console.error(
                `Error: Cannot publish package "${packageName}" because it contains a local dependency protocol in its "${depType}", and your package manager is yarn.

Currently, yarn is not supported for this use case because its \`yarn npm publish\` command does not support the customization needed.

Please update the local dependency on "${depName}" to be a valid semantic version (e.g. using \`nx release\`) before publishing, or switch to pnpm or bun as a package manager, which support dynamically replacing these protocols during publishing.`
              );
            }
            return {
              success: false,
            };
          }
        }
      }
    }
  }

  // If package and project name match, we can make log messages terser
  let packageTxt =
    packageName === context.projectName
      ? `package "${packageName}"`
      : `package "${packageName}" from project "${context.projectName}"`;

  if (packageJson.private === true) {
    console.warn(
      `Skipped ${packageTxt}, because it has \`"private": true\` in ${packageJsonPath}`
    );
    return {
      success: true,
    };
  }

  /**
   * If version data was provided by the nx release version step, check if this project
   * actually had a new version resolved. If not (newVersion is null), there is nothing
   * to publish, so we can skip this project entirely.
   */
  if (options.nxReleaseVersionData) {
    const projectVersionData =
      options.nxReleaseVersionData[context.projectName!];
    if (projectVersionData && projectVersionData.newVersion === null) {
      console.warn(
        `Skipped ${packageTxt}, because no new version was resolved for this project`
      );
      return {
        success: true,
      };
    }
  }

  const warnFn = (message: string) => {
    console.log(chalk.keyword('orange')(message));
  };
  const { registry, tag, registryConfigKey } = await parseRegistryOptions(
    context.root,
    {
      packageRoot,
      packageJson,
    },
    {
      registry: options.registry,
      tag: options.tag,
    },
    warnFn
  );

  const registryArgs = registry
    ? [
        `--${
          usePnpmRegistryCommands
            ? `config.${registryConfigKey}`
            : registryConfigKey
        }=${registry}`,
      ]
    : [];
  const registryLabel = describeRegistry(registry, registryConfigKey);

  // Use bun info for bun, pnpm view for pnpm 11+ (native registry/auth resolution),
  // and npm view otherwise.
  const npmViewDistTagField = `dist-tags[${tag}]`;
  const viewCommand =
    pm === 'bun'
      ? {
          command: 'bun',
          args: [
            'info',
            packageName,
            '--json',
            ...(registry ? [`--registry=${registry}`] : []),
          ],
        }
      : usePnpmRegistryCommands
        ? {
            command: 'pnpm',
            args: [
              'view',
              `${packageName}@${packageJson.version}`,
              'name',
              'version',
              'dist-tags',
              '--json',
              ...registryArgs,
            ],
          }
        : {
            command: 'npm',
            args: [
              'view',
              `${packageName}@${packageJson.version}`,
              'name',
              'version',
              npmViewDistTagField,
              '--json',
              ...registryArgs,
            ],
          };
  const distTagAddCommand = {
    command: usePnpmRegistryCommands ? 'pnpm' : 'npm',
    args: [
      'dist-tag',
      'add',
      `${packageName}@${packageJson.version}`,
      tag,
      ...registryArgs,
    ],
  };

  /**
   * In a dry-run scenario, it is most likely that all commands are being run with dry-run, therefore
   * the most up to date/relevant version might not exist on disk for us to read and make the view
   * request with.
   *
   * Therefore, so as to not produce misleading output in dry around dist-tags being altered, we do not
   * perform the view step, and just show npm/pnpm publish's dry-run output.
   */
  if (!isDryRun && !options.firstRelease) {
    const currentVersion = packageJson.version;
    try {
      const result = safeExecFileSync(viewCommand.command, viewCommand.args, {
        env:
          pm === 'bun' || usePnpmRegistryCommands
            ? processEnv(true)
            : npmRegistryEnv(),
        cwd: context.root,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      // `npm view`/`pnpm view`/`bun info` can exit 0 with empty stdout when the package exists in the registry but has
      // no published versions or dist-tags yet (e.g. GitHub packages). Treat empty output the same as
      // package not existing yet and continue to the publish step.
      const output = result.trim();
      let distTagVersion: string | undefined;
      let versionExists: boolean;

      if (!output) {
        versionExists = false;
      } else {
        const resultJson = JSON.parse(output);

        if (pm === 'bun') {
          distTagVersion = resultJson['dist-tags']?.[tag];
          versionExists = (
            Array.isArray(resultJson.versions)
              ? resultJson.versions
              : [resultJson.versions]
          ).includes(currentVersion);
        } else {
          const metadataEntries = Array.isArray(resultJson)
            ? resultJson
            : [resultJson];
          const currentVersionMetadata = metadataEntries.find(
            (metadata) =>
              metadata?.name === packageName &&
              metadata?.version === currentVersion
          );

          if (!currentVersionMetadata) {
            console.error(
              `Something unexpected went wrong when checking for existing dist-tags. The registry returned metadata that did not match ${packageName}@${currentVersion}.`
            );
            return {
              success: false,
            };
          }

          distTagVersion = usePnpmRegistryCommands
            ? currentVersionMetadata['dist-tags']?.[tag]
            : currentVersionMetadata[npmViewDistTagField];
          versionExists = true;
        }
      }

      if (distTagVersion === currentVersion) {
        console.warn(
          `Skipped ${packageTxt} because v${currentVersion} already exists in ${registryLabel} with tag "${tag}"`
        );
        return {
          success: true,
        };
      }

      if (usePnpmRegistryCommands || isNpmInstalled) {
        if (versionExists) {
          try {
            if (!isDryRun) {
              safeExecFileSync(
                distTagAddCommand.command,
                distTagAddCommand.args,
                {
                  env: usePnpmRegistryCommands
                    ? processEnv(true)
                    : npmRegistryEnv(),
                  cwd: context.root,
                  stdio: 'ignore',
                }
              );
              console.log(
                `Added the dist-tag ${tag} to v${currentVersion} for registry ${registryLabel}.\n`
              );
            } else {
              console.log(
                `Would add the dist-tag ${tag} to v${currentVersion} for registry ${registryLabel}, but ${chalk.keyword(
                  'orange'
                )('[dry-run]')} was set.\n`
              );
            }
            return {
              success: true,
            };
          } catch (err) {
            try {
              if (!isExecOutputError(err)) {
                throw err;
              }
              const stdout = err.stdout?.toString() || '';
              const stderr = err.stderr?.toString() || '';
              let stdoutData: any;
              try {
                stdoutData = JSON.parse(stdout || '{}');
              } catch {
                console.error(
                  `${distTagAddCommand.command} dist-tag add error:`
                );
                if (stderr) {
                  console.error(stderr);
                }
                if (stdout) {
                  console.error(stdout);
                }
                return {
                  success: false,
                };
              }

              // If the error is that the package doesn't exist, then we can ignore it because we will be publishing it for the first time in the next step
              if (
                !(
                  stdoutData.error?.code?.includes('E404') &&
                  stdoutData.error?.summary?.includes(
                    'no such package available'
                  )
                ) &&
                !(
                  stderr.includes('E404') &&
                  stderr.includes('no such package available')
                )
              ) {
                console.error(
                  `${distTagAddCommand.command} dist-tag add error:`
                );
                // npm returns error.summary and error.detail
                if (stdoutData.error?.summary) {
                  console.error(stdoutData.error.summary);
                }
                if (stdoutData.error?.detail) {
                  console.error(stdoutData.error.detail);
                }
                // pnpm returns error.code and error.message
                if (stdoutData.error?.code && !stdoutData.error?.summary) {
                  console.error(`Error code: ${stdoutData.error.code}`);
                }
                if (stdoutData.error?.message && !stdoutData.error?.summary) {
                  console.error(stdoutData.error.message);
                }

                if (context.isVerbose) {
                  console.error(
                    `${distTagAddCommand.command} dist-tag add stdout:`
                  );
                  console.error(JSON.stringify(stdoutData, null, 2));
                }
                return {
                  success: false,
                };
              }
            } catch (err) {
              console.error(
                `Something unexpected went wrong when processing the ${distTagAddCommand.command} dist-tag add output\n`,
                err
              );
              return {
                success: false,
              };
            }
          }
        }
      }
    } catch (err) {
      if (!isExecOutputError(err)) {
        throw err;
      }
      const isNotFound =
        pm === 'bun'
          ? [err.stderr?.toString(), err.stdout?.toString()].some(
              (output) =>
                output?.includes('404') &&
                output.toLowerCase().includes('not found')
            )
          : usePnpmRegistryCommands
            ? isPnpmViewNotFoundError(err)
            : isNpmViewNotFoundError(err);

      if (!isNotFound) {
        console.error(
          `Something unexpected went wrong when checking for existing dist-tags.\n`,
          err
        );
        return {
          success: false,
        };
      }
    }
  }

  if (options.firstRelease && context.isVerbose) {
    console.log(
      `Skipped ${viewCommand.command} ${viewCommand.args[0]} because --first-release was set`
    );
  }

  /**
   * NOTE: If this is ever changed away from running the command at the workspace root and pointing at the package root (e.g. back
   * to running from the package root directly), then special attention should be paid to the fact that npm/pnpm publish will nest its
   * JSON output under the name of the package in that case (and it would need to be handled below).
   */
  return runPublish({
    pm,
    options,
    context,
    packageRoot,
    packageJson,
    registry,
    registryConfigKey,
    tag,
    isDryRun,
    isNpmInstalled,
    packageTxt,
  });
}

function describeRegistry(
  registry: string | undefined,
  registryConfigKey: string
): string {
  return registry ?? `the configured ${registryConfigKey}`;
}

interface RunPublishContext {
  pm: ReturnType<typeof detectPackageManager>;
  options: PublishExecutorSchema;
  context: ExecutorContext;
  packageRoot: string;
  packageJson: any;
  registry: string | undefined;
  registryConfigKey: string;
  tag: string;
  isDryRun: boolean;
  isNpmInstalled: boolean;
  packageTxt: string;
}

function runPublish(ctx: RunPublishContext): { success: boolean } {
  const {
    pm,
    options,
    context,
    packageRoot,
    packageJson,
    registry,
    registryConfigKey,
    tag,
    isDryRun,
    isNpmInstalled,
    packageTxt,
  } = ctx;
  const registryLabel = describeRegistry(registry, registryConfigKey);
  const pmCommand = getPackageManagerCommand(pm);
  const { command: publishCommand, args: publishArgs } = pmCommand.publishArgv(
    packageRoot,
    registry,
    registryConfigKey,
    tag
  );

  if (options.otp) {
    publishArgs.push(`--otp=${options.otp}`);
  }

  if (options.access) {
    publishArgs.push(`--access=${options.access}`);
  }

  if (isDryRun) {
    publishArgs.push(`--dry-run`);
  }

  try {
    const output = safeExecFileSync(publishCommand, publishArgs, {
      maxBuffer: LARGE_BUFFER,
      env: processEnv(true),
      cwd: context.root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // If in dry-run mode, the version on disk will not represent the version that would be published, so we scrub it from the output to avoid confusion.
    const dryRunVersionPlaceholder = 'X.X.X-dry-run';

    const publishSummaryMessage = isDryRun
      ? `Would publish to ${registryLabel} with tag "${tag}", but ${chalk.keyword(
          'orange'
        )('[dry-run]')} was set`
      : `Published to ${registryLabel} with tag "${tag}"`;

    // bun publish does not support outputting JSON, so we need to modify and print the output string directly
    if (pm === 'bun') {
      let outputStr = output;
      if (isDryRun) {
        outputStr = outputStr.replace(
          new RegExp(`${packageJson.name}@${packageJson.version}`, 'g'),
          `${packageJson.name}@${dryRunVersionPlaceholder}`
        );
      }
      console.log(outputStr);
      console.log(publishSummaryMessage);
      return {
        success: true,
      };
    }

    /**
     * We cannot JSON.parse the output directly because if the user is using lifecycle scripts, npm/pnpm will mix its publish output with the JSON output all on stdout.
     * Additionally, we want to capture and show the lifecycle script outputs as beforeJsonData and afterJsonData and print them accordingly below.
     */
    const { beforeJsonData, jsonData, afterJsonData } =
      extractNpmPublishJsonData(output);
    if (!jsonData) {
      console.error(
        `The ${pm} publish output data could not be extracted. Please report this issue on https://github.com/nrwl/nx`
      );
      return {
        success: false,
      };
    }

    // pnpm 11 dropped the per-file size field from its publish --json output,
    // so recover the sizes from disk for the tarball contents log.
    if (Array.isArray(jsonData.files)) {
      for (const file of jsonData.files as Array<{
        path?: string;
        size?: number;
      }>) {
        if (typeof file.size !== 'number' && typeof file.path === 'string') {
          try {
            file.size = statSync(join(packageRoot, file.path)).size;
          } catch {
            // leave the size unknown, logTar omits it
          }
        }
      }
    }

    if (isDryRun) {
      for (const [key, val] of Object.entries(jsonData)) {
        if (typeof val !== 'string') {
          continue;
        }
        jsonData[key] = val.replace(
          new RegExp(packageJson.version, 'g'),
          dryRunVersionPlaceholder
        );
      }
    }

    if (
      typeof beforeJsonData === 'string' &&
      beforeJsonData.trim().length > 0
    ) {
      console.log(beforeJsonData);
    }

    logTar(jsonData as PublishedTarball);

    if (typeof afterJsonData === 'string' && afterJsonData.trim().length > 0) {
      console.log(afterJsonData);
    }

    // Print the summary message after the JSON data has been printed
    console.log(publishSummaryMessage);

    return {
      success: true,
    };
  } catch (err) {
    try {
      if (!isExecOutputError(err)) {
        throw err;
      }
      // bun publish does not support outputting JSON, so we cannot perform any further processing
      if (pm === 'bun') {
        const bunStderr = err.stderr?.toString() || '';
        const bunStdout = err.stdout?.toString() || '';
        // bun publish does not yet support npm's OIDC trusted publishing flow. If the failure
        // looks like an authentication error and npm is available, retry via npm to recover.
        // Other failures (e.g. version conflict, 403) would produce the same error from npm,
        // so we surface bun's error directly instead.
        const looksLikeAuthError =
          /missing authentication|bunx npm login|unauthorized|\b401\b/i.test(
            bunStderr + bunStdout
          );
        if (isNpmInstalled && looksLikeAuthError) {
          console.warn(
            `bun publish failed with an authentication error; falling back to npm publish (bun does not support npm OIDC trusted publishing).`
          );
          return runPublish({ ...ctx, pm: 'npm' });
        }
        console.error(`bun publish error:`);
        console.error(bunStderr);
        console.error(bunStdout);
        return {
          success: false,
        };
      }

      // stdout is not guaranteed to be JSON (e.g. lifecycle script failures).
      // If parsing fails, print raw stderr/stdout so the underlying error is visible to the user.
      let stdoutData;
      try {
        stdoutData = JSON.parse(err.stdout?.toString() || '{}');
      } catch {
        const stderr = err.stderr?.toString() || '';
        const stdout = err.stdout?.toString() || '';
        if (isAlreadyPublishedPublishError(undefined, stderr, stdout)) {
          console.warn(
            `Skipped ${packageTxt}, as v${packageJson.version} has already been published to ${registryLabel} with tag "${tag}"`
          );
          return {
            success: true,
          };
        }
        console.error(err.stderr?.toString() || '');
        console.error(err.stdout?.toString() || '');
        return {
          success: false,
        };
      }

      if (
        isAlreadyPublishedPublishError(
          stdoutData,
          err.stderr?.toString() || '',
          err.stdout?.toString() || ''
        )
      ) {
        console.warn(
          `Skipped ${packageTxt}, as v${packageJson.version} has already been published to ${registryLabel} with tag "${tag}"`
        );
        return {
          success: true,
        };
      }

      console.error(`${pm} publish error:`);
      // npm returns error.summary and error.detail
      if (stdoutData.error?.summary) {
        console.error(stdoutData.error.summary);
      }
      if (stdoutData.error?.detail) {
        console.error(stdoutData.error.detail);
      }
      // pnpm returns error.code and error.message
      if (stdoutData.error?.code && !stdoutData.error?.summary) {
        console.error(`Error code: ${stdoutData.error.code}`);
      }
      if (stdoutData.error?.message && !stdoutData.error?.summary) {
        console.error(stdoutData.error.message);
      }

      if (context.isVerbose) {
        console.error(`${pm} publish stdout:`);
        console.error(JSON.stringify(stdoutData, null, 2));
      }

      if (!stdoutData.error) {
        throw err;
      }

      return {
        success: false,
      };
    } catch (err) {
      console.error(
        `Something unexpected went wrong when processing the ${pm} publish output\n`,
        err
      );
      return {
        success: false,
      };
    }
  }
}
