import { confirmationPrompt } from '../../utils/prompt-helpers';
import { rmSync } from 'node:fs';
import { NxReleaseConfiguration, readNxJson } from '../../config/nx-json';
import { createProjectFileMapUsingProjectGraph } from '../../project-graph/file-map-utils';
import { FsTree } from '../../generators/tree';
import { createProjectGraphAsync } from '../../project-graph/project-graph';
import { handleErrors } from '../../utils/handle-errors';
import { output } from '../../utils/output';
import { workspaceRoot } from '../../utils/workspace-root';
import {
  createAPI as createReleaseChangelogAPI,
  isChangelogEffectivelyEnabled,
} from './changelog';
import { ReleaseOptions, VersionOptions } from './command-object';
import {
  IMPLICIT_DEFAULT_RELEASE_GROUP,
  NxReleaseConfig,
  ResolvedCreateRemoteReleaseProvider,
  createNxReleaseConfig,
  handleNxReleaseConfigError,
} from './config/config';
import { deepMergeJson } from './config/deep-merge-json';
import {
  readRawVersionPlans,
  setResolvedVersionPlansOnGroups,
} from './config/version-plans';
import { createAPI as createReleasePublishAPI } from './publish';
import { getCommitHash, gitAdd, gitCommit, gitPush, gitTag } from './utils/git';
import { printConfigAndExit } from './utils/print-config';
import { createReleaseGraph } from './utils/release-graph';
import { createRemoteReleaseClient } from './utils/remote-release-clients/remote-release-client';
import { resolveNxJsonConfigErrorMessage } from './utils/resolve-nx-json-error-message';
import {
  createCommitMessageValues,
  createGitTagValues,
  getReleaseGroupFilteredProjects,
  handleDuplicateGitTags,
} from './utils/shared';
import {
  areAllVersionPlanProjectsFiltered,
  hasVersionPlanForFilteredProjects,
  validateResolvedVersionPlansAgainstFilter,
} from './utils/version-plan-utils';
import {
  NxReleaseVersionResult,
  createAPI as createReleaseVersionAPI,
} from './version';

export const releaseCLIHandler = (args: VersionOptions) =>
  handleErrors(args.verbose ?? false, () => createAPI({}, false)(args));

export function createAPI(
  overrideReleaseConfig: NxReleaseConfiguration,
  ignoreNxJsonConfig: boolean
) {
  const releaseVersion = createReleaseVersionAPI(
    overrideReleaseConfig,
    ignoreNxJsonConfig
  );
  const releaseChangelog = createReleaseChangelogAPI(
    overrideReleaseConfig,
    ignoreNxJsonConfig
  );
  const releasePublish = createReleasePublishAPI(
    overrideReleaseConfig,
    ignoreNxJsonConfig
  );

  return async function release(
    args: ReleaseOptions
  ): Promise<NxReleaseVersionResult> {
    const projectGraph = await createProjectGraphAsync({ exitOnError: true });
    const overriddenConfig = overrideReleaseConfig ?? {};
    const userProvidedReleaseConfig = ignoreNxJsonConfig
      ? overriddenConfig
      : deepMergeJson(readNxJson().release ?? {}, overriddenConfig);

    const hasVersionGitConfig =
      Object.keys(userProvidedReleaseConfig.version?.git ?? {}).length > 0;
    const hasChangelogGitConfig =
      Object.keys(userProvidedReleaseConfig.changelog?.git ?? {}).length > 0;
    if (hasVersionGitConfig || hasChangelogGitConfig) {
      const jsonConfigErrorPath = hasVersionGitConfig
        ? ['release', 'version', 'git']
        : ['release', 'changelog', 'git'];
      const nxJsonMessage =
        await resolveNxJsonConfigErrorMessage(jsonConfigErrorPath);
      output.error({
        title: `The "release" top level command cannot be used with granular git configuration. Instead, configure git options in the "release.git" property in nx.json, or use the version, changelog, and publish subcommands or programmatic API directly.`,
        bodyLines: [nxJsonMessage],
      });
      process.exit(1);
    }

    // Apply default configuration to any optional user configuration
    const { error: configError, nxReleaseConfig } = await createNxReleaseConfig(
      projectGraph,
      await createProjectFileMapUsingProjectGraph(projectGraph),
      userProvidedReleaseConfig
    );
    if (configError) {
      return await handleNxReleaseConfigError(configError);
    }
    // --print-config exits directly as it is not designed to be combined with any other programmatic operations
    if (args.printConfig) {
      return printConfigAndExit({
        userProvidedReleaseConfig,
        nxReleaseConfig,
        isDebug: args.printConfig === 'debug',
      });
    }

    const rawVersionPlans = await readRawVersionPlans();

    if (args.specifier && rawVersionPlans.length > 0) {
      const { allReleaseGroups, releaseGroupToFilteredProjects } =
        await createReleaseGraph({
          tree: new FsTree(workspaceRoot, args.verbose ?? false),
          projectGraph,
          nxReleaseConfig,
          filters: {
            projects: args.projects,
            groups: args.groups,
          },
          firstRelease: args.firstRelease ?? false,
          verbose: args.verbose ?? false,
          preid: args.preid,
          skipVersionResolution: true,
        });
      await setResolvedVersionPlansOnGroups(
        rawVersionPlans,
        allReleaseGroups,
        Object.keys(projectGraph.nodes),
        args.verbose ?? false
      );

      if (
        hasVersionPlanForFilteredProjects(
          allReleaseGroups,
          releaseGroupToFilteredProjects
        )
      ) {
        output.error({
          title: `A specifier option cannot be provided when using version plans.`,
          bodyLines: [
            `To override this behavior, use the Nx Release programmatic API directly (https://nx.dev/features/manage-releases#using-the-programmatic-api-for-nx-release).`,
          ],
        });
        process.exit(1);
      }
    }

    // These properties must never be undefined as this command should
    // always explicitly override the git operations of the subcommands.
    const shouldCommit = userProvidedReleaseConfig.git?.commit ?? true;
    const shouldStage =
      (shouldCommit || userProvidedReleaseConfig.git?.stageChanges) ?? false;
    const shouldTag = userProvidedReleaseConfig.git?.tag ?? true;
    const shouldPushFromGitConfig = args.gitPush ?? nxReleaseConfig.git.push;

    const shouldCreateWorkspaceRemoteRelease = shouldCreateRemoteRelease(
      nxReleaseConfig.changelog.workspaceChangelog
    );

    const {
      workspaceVersion,
      projectsVersionData,
      releaseGraph,
      releaseBoundaryFindings,
    }: NxReleaseVersionResult = await releaseVersion({
      ...args,
      stageChanges: shouldStage,
      gitCommit: false,
      gitTag: false,
      gitPush: false,
      deleteVersionPlans: false,
    });

    // Suppress the filter log for the changelog command as it would have already been printed by the version command
    process.env.NX_RELEASE_INTERNAL_SUPPRESS_FILTER_LOG = 'true';

    await setResolvedVersionPlansOnGroups(
      rawVersionPlans,
      releaseGraph.allReleaseGroups,
      Object.keys(projectGraph.nodes),
      args.verbose ?? false
    );

    // Validate version plans against the filter after resolution
    const versionPlanValidationError =
      validateResolvedVersionPlansAgainstFilter(
        releaseGraph.allReleaseGroups,
        releaseGraph.releaseGroupToFilteredProjects
      );
    if (versionPlanValidationError) {
      output.error(versionPlanValidationError);
      process.exit(1);
    }

    const planFiles = new Set<string>();
    releaseGraph.releaseGroups.forEach((group) => {
      const filteredProjects =
        releaseGraph.releaseGroupToFilteredProjects.get(group);

      if (group.resolvedVersionPlans) {
        // Check each version plan individually to see if it should be deleted
        const plansToDelete = [];

        for (const plan of group.resolvedVersionPlans) {
          // Only delete if ALL projects in the version plan are being filtered/released
          if (
            areAllVersionPlanProjectsFiltered(plan, group, filteredProjects)
          ) {
            plansToDelete.push(plan);
          }
        }

        // Only log and delete if we have plans to delete
        if (plansToDelete.length > 0) {
          if (group.name === IMPLICIT_DEFAULT_RELEASE_GROUP) {
            output.logSingleLine(`Removing version plan files`);
          } else {
            output.logSingleLine(
              `Removing version plan files for group ${group.name}`
            );
          }

          plansToDelete.forEach((plan) => {
            if (!args.dryRun) {
              rmSync(plan.absolutePath, { recursive: true, force: true });
              if (args.verbose) {
                console.log(`Removing ${plan.relativePath}`);
              }
            } else {
              if (args.verbose) {
                console.log(
                  `Would remove ${plan.relativePath}, but --dry-run was set`
                );
              }
            }
            planFiles.add(plan.relativePath);
          });
        }
      }
    });
    const deletedFiles = Array.from(planFiles);
    if (deletedFiles.length > 0) {
      await gitAdd({
        changedFiles: [],
        deletedFiles,
        dryRun: args.dryRun,
        verbose: args.verbose,
      });
    }

    // Check if any changelog generation is actually enabled before calling releaseChangelog,
    // to avoid expensive operations (project graph recreation, git log, etc.) when changelogs are disabled
    const changelogGenerationEnabled =
      isChangelogEffectivelyEnabled(
        nxReleaseConfig.changelog.workspaceChangelog
      ) ||
      releaseGraph.releaseGroups.some((g) =>
        isChangelogEffectivelyEnabled(g.changelog)
      );

    // Run changelog generation before git commit/tag so that changelog files are
    // included in the same commit as the version bump
    const changelogResult = changelogGenerationEnabled
      ? await releaseChangelog({
          ...args,
          // Re-use existing release graph
          releaseGraph,
          versionData: projectsVersionData,
          version: workspaceVersion,
          stageChanges: shouldStage,
          gitCommit: false,
          gitTag: false,
          gitPush: false,
          createRelease: false,
          deleteVersionPlans: false,
        })
      : undefined;

    if (shouldCommit) {
      output.logSingleLine(`Committing changes with git`);

      const commitMessage: string | undefined =
        nxReleaseConfig.git.commitMessage;

      const commitMessageValues: string[] = createCommitMessageValues(
        releaseGraph.releaseGroups,
        releaseGraph.releaseGroupToFilteredProjects,
        projectsVersionData,
        commitMessage
      );

      await gitCommit({
        messages: commitMessageValues,
        additionalArgs: nxReleaseConfig.git.commitArgs,
        dryRun: args.dryRun,
        verbose: args.verbose,
      });
    }

    if (shouldTag) {
      output.logSingleLine(`Tagging commit with git`);

      // Resolve any git tags as early as possible so that we can hard error in case of any duplicates before reaching the actual git command
      const gitTagValues: string[] = createGitTagValues(
        releaseGraph.releaseGroups,
        releaseGraph.releaseGroupToFilteredProjects,
        projectsVersionData
      );
      handleDuplicateGitTags(gitTagValues);

      for (const tag of gitTagValues) {
        await gitTag({
          tag,
          message: nxReleaseConfig.git.tagMessage,
          additionalArgs: nxReleaseConfig.git.tagArgs,
          dryRun: args.dryRun,
          verbose: args.verbose,
        });
      }
    }

    let hasPushedChanges = false;
    // Push the release commit and tags when git push is enabled, or when a remote release needs them on the remote.
    const shouldPush =
      shouldPushFromGitConfig ||
      shouldCreateWorkspaceRemoteRelease ||
      releaseGraph.releaseGroups.some((group) =>
        shouldCreateRemoteRelease(group.changelog)
      );
    if (shouldPush) {
      output.logSingleLine(`Pushing to git remote "origin"`);
      await gitPush({
        dryRun: args.dryRun,
        verbose: args.verbose,
        additionalArgs: nxReleaseConfig.git.pushArgs,
      });
      hasPushedChanges = true;
    }

    if (changelogResult) {
      let latestCommit: string | undefined;

      if (
        shouldCreateWorkspaceRemoteRelease &&
        changelogResult.workspaceChangelog
      ) {
        const remoteReleaseClient = await createRemoteReleaseClient(
          // shouldCreateWorkspaceRemoteRelease() ensures that the createRelease property exists and is not false
          (nxReleaseConfig.changelog.workspaceChangelog as any)
            .createRelease as ResolvedCreateRemoteReleaseProvider
        );
        if (!hasPushedChanges) {
          throw new Error(
            `It is not possible to create a ${remoteReleaseClient.remoteReleaseProviderName} release for the workspace without pushing the changes to the remote, please ensure that you have not disabled git push in your nx release config`
          );
        }

        output.logSingleLine(
          `Creating ${remoteReleaseClient.remoteReleaseProviderName} Release`
        );

        latestCommit = await getCommitHash('HEAD');

        await remoteReleaseClient.createOrUpdateRelease(
          changelogResult.workspaceChangelog.releaseVersion,
          changelogResult.workspaceChangelog.contents,
          latestCommit,
          { dryRun: args.dryRun ?? false }
        );
      }

      for (const releaseGroupName of releaseGraph.sortedReleaseGroups) {
        const releaseGroup = releaseGraph.releaseGroups.find(
          (g) => g.name === releaseGroupName
        );
        if (!releaseGroup) {
          continue;
        }
        const shouldCreateProjectRemoteReleases = shouldCreateRemoteRelease(
          releaseGroup.changelog
        );
        if (
          shouldCreateProjectRemoteReleases &&
          changelogResult.projectChangelogs
        ) {
          const remoteReleaseClient = await createRemoteReleaseClient(
            // shouldCreateProjectRemoteReleases() ensures that the createRelease property exists and is not false
            (releaseGroup.changelog as any)
              .createRelease as ResolvedCreateRemoteReleaseProvider
          );

          const projects = args.projects?.length
            ? // If the user has passed a list of projects, we need to use the filtered list of projects within the release group
              Array.from(
                getReleaseGroupFilteredProjects(
                  releaseGraph.releaseGroupToFilteredProjects,
                  releaseGroup
                )
              )
            : // Otherwise, we use the full list of projects within the release group
              releaseGroup.projects;
          const projectNodes = projects.map((name) => projectGraph.nodes[name]);

          for (const project of projectNodes) {
            const changelog = changelogResult.projectChangelogs[project.name];
            if (!changelog) {
              continue;
            }

            if (!hasPushedChanges) {
              throw new Error(
                `It is not possible to create a ${remoteReleaseClient.remoteReleaseProviderName} release for the project without pushing the changes to the remote, please ensure that you have not disabled git push in your nx release config`
              );
            }

            output.logSingleLine(
              `Creating ${remoteReleaseClient.remoteReleaseProviderName} Release`
            );

            if (!latestCommit) {
              latestCommit = await getCommitHash('HEAD');
            }

            await remoteReleaseClient.createOrUpdateRelease(
              changelog.releaseVersion,
              changelog.contents,
              latestCommit,
              { dryRun: args.dryRun ?? false }
            );
          }
        }
      }
    }

    let hasNewVersion = false;
    // null means that all projects are versioned together but there were no changes
    if (workspaceVersion !== null) {
      hasNewVersion = Object.values(projectsVersionData).some(
        (version) =>
          /**
           * There is a scenario where applications will not have a newVersion created by VerisonActions,
           * however, there will still be a dockerVersion created from the docker release.
           */
          version.newVersion !== null || version.dockerVersion !== null
      );
    }

    let shouldPublish = !!args.yes && !args.skipPublish && hasNewVersion;
    const shouldPromptPublishing =
      !args.yes && !args.skipPublish && !args.dryRun && hasNewVersion;

    if (shouldPromptPublishing) {
      shouldPublish = await promptForPublish();
    }

    if (shouldPublish) {
      const publishResults = await releasePublish({
        ...args,
        versionData: projectsVersionData,
      });
      const allExitOk = Object.values(publishResults).every(
        (result) => result.code === 0
      );
      if (!allExitOk) {
        // When a publish target fails, we want to fail the nx release CLI
        process.exit(1);
      }
    } else {
      output.logSingleLine('Skipped publishing packages.');
    }

    return {
      workspaceVersion,
      projectsVersionData,
      releaseGraph,
      ...(releaseBoundaryFindings && { releaseBoundaryFindings }),
    };
  };
}

async function promptForPublish(): Promise<boolean> {
  return confirmationPrompt({
    message: 'Do you want to publish these versions?',
    // Cancelling is a decision not to publish, not a failure.
    onCancel: () => false,
  });
}

function shouldCreateRemoteRelease(
  changelogConfig:
    | NxReleaseConfig['changelog']['workspaceChangelog']
    | NxReleaseConfig['changelog']['projectChangelogs']
    | NxReleaseConfig['groups'][number]['changelog']
): boolean {
  if (changelogConfig === false) {
    return false;
  }
  return changelogConfig.createRelease !== false;
}
