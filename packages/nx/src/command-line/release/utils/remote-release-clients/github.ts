import { inspect } from 'node:util';
import * as pc from 'picocolors';
import { selectPrompt } from '../../../../utils/prompt-helpers';
import { execFileSync, execSync } from 'node:child_process';
import { openUrl } from '../../../../native-bindings';
import { existsSync, promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import { orange, output } from '../../../../utils/output';
import { redactUrlCredentials } from '../../../../utils/redact-url-credentials';
import { joinPathFragments } from '../../../../utils/path';
import type { PostGitTask } from '../../changelog';
import { type ResolvedCreateRemoteReleaseProvider } from '../../config/config';
import { Reference } from '../git';
import { ReleaseVersion } from '../shared';
import { extractGitHubRepoSlug } from './extract-repo-slug';
import {
  RemoteReleaseClient,
  RemoteReleaseOptions,
  ManualRemoteReleaseResult,
  RemoteReleaseResult,
  RemoteRepoData,
} from './remote-release-client';

import { httpRequest } from '../../../../utils/http-client';

export interface GithubRepoData extends RemoteRepoData {}

// https://docs.github.com/en/rest/releases/releases?apiVersion=2022-11-28#create-a-release--parameters
export interface GithubRemoteRelease {
  id?: string;
  body: string;
  tag_name: string;
  target_commitish?: string;
  name?: string;
  draft?: boolean;
  prerelease?: boolean;
  make_latest?: 'legacy' | boolean;
}

interface UnghUserLookupResponse {
  user?: {
    username?: string;
  } | null;
}

interface GithubUserSearchResponse {
  items?: Array<{
    login?: string;
  }>;
}

// Logins, plus the "_shortcode" suffix of Enterprise Managed Users and "[bot]".
const GithubUsernameRegex = /^[a-z\d_-]+(?:\[bot\])?$/i;

function toGithubUsername(value: unknown): string | null {
  return typeof value === 'string' && GithubUsernameRegex.test(value)
    ? value
    : null;
}

export const defaultCreateReleaseProvider: ResolvedCreateRemoteReleaseProvider =
  {
    provider: 'github',
    hostname: 'github.com',
    apiBaseUrl: 'https://api.github.com',
  };

export class GithubRemoteReleaseClient extends RemoteReleaseClient<GithubRemoteRelease> {
  remoteReleaseProviderName = 'GitHub';

  /**
   * Get GitHub repository data from git remote
   */
  static resolveRepoData(
    createReleaseConfig: false | ResolvedCreateRemoteReleaseProvider,
    remoteName = 'origin'
  ): GithubRepoData | null {
    try {
      const remoteUrl = execSync(`git remote get-url ${remoteName}`, {
        encoding: 'utf8',
        stdio: 'pipe',
        windowsHide: true,
      }).trim();

      // Use the default provider if custom one is not specified or releases are disabled
      let hostname = defaultCreateReleaseProvider.hostname;
      let apiBaseUrl = defaultCreateReleaseProvider.apiBaseUrl;
      if (
        createReleaseConfig !== false &&
        typeof createReleaseConfig !== 'string'
      ) {
        hostname = createReleaseConfig.hostname || hostname;
        apiBaseUrl = createReleaseConfig.apiBaseUrl;
      }

      const slug = extractGitHubRepoSlug(remoteUrl, hostname);
      if (slug) {
        return { hostname, apiBaseUrl, slug };
      } else {
        throw new Error(
          `Could not extract "user/repo" data from the resolved remote URL: ${remoteUrl}`
        );
      }
    } catch (error) {
      if (process.env.NX_VERBOSE_LOGGING === 'true') {
        console.error(redactUrlCredentials(inspect(error)));
      }
      return null;
    }
  }

  /**
   * Resolve a GitHub token from environment variables or gh CLI
   */
  static async resolveTokenData(
    hostname: string
  ): Promise<{ token: string; headerName: string } | null> {
    // Try and resolve from the environment
    const tokenFromEnv = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    if (tokenFromEnv) {
      return { token: tokenFromEnv, headerName: 'Authorization' };
    }
    // Try and resolve from gh CLI installation
    const ghCLIPath = joinPathFragments(
      process.env.XDG_CONFIG_HOME || joinPathFragments(homedir(), '.config'),
      'gh',
      'hosts.yml'
    );
    if (existsSync(ghCLIPath)) {
      const yamlContents = await fsp.readFile(ghCLIPath, 'utf8');
      const { load } = require('@zkochan/js-yaml');
      const ghCLIConfig = load(yamlContents);
      if (ghCLIConfig[hostname]) {
        // Web based session (the token is already embedded in the config)
        if (ghCLIConfig[hostname].oauth_token) {
          return ghCLIConfig[hostname].oauth_token;
        }
        // SSH/HTTPS based session (we need to dynamically resolve a token using the CLI)
        if (
          ghCLIConfig[hostname].user &&
          (ghCLIConfig[hostname].git_protocol === 'ssh' ||
            ghCLIConfig[hostname].git_protocol === 'https')
        ) {
          const token = execFileSync(
            'gh',
            ['auth', 'token', '--hostname', hostname],
            {
              encoding: 'utf8',
              stdio: 'pipe',
              windowsHide: true,
            }
          ).trim();
          return { token, headerName: 'Authorization' };
        }
      }
    }
    if (hostname !== 'github.com') {
      console.log(
        `Warning: It was not possible to automatically resolve a GitHub token from your environment for hostname ${hostname}. If you set the GITHUB_TOKEN or GH_TOKEN environment variable, that will be used for GitHub API requests.`
      );
    }
    return null;
  }

  createPostGitTask(
    releaseVersion: ReleaseVersion,
    changelogContents: string,
    dryRun: boolean
  ): PostGitTask {
    return async (latestCommit: string) => {
      output.logSingleLine(`Creating GitHub Release`);
      await this.createOrUpdateRelease(
        releaseVersion,
        changelogContents,
        latestCommit,
        { dryRun }
      );
    };
  }

  async applyUsernameToAuthors(
    authors: Map<string, { email: Set<string>; username?: string }>
  ): Promise<void> {
    await Promise.all(
      [...authors.values()].map(async (meta) => {
        for (const email of meta.email) {
          // An empty email makes the URL `/users/find/`, so ungh attributes
          // the commit to the "find" user rather than the real author.
          // Non-emails just 404, but skip those too to avoid a wasted lookup.
          if (!email || !email.includes('@')) {
            continue;
          }
          if (email.endsWith('@users.noreply.github.com')) {
            const match = email.match(
              /^(\d+\+)?([^@]+)@users\.noreply\.github\.com$/
            );
            const usernameFromEmail = toGithubUsername(match?.[2]);
            if (usernameFromEmail) {
              meta.username = usernameFromEmail;
              break;
            }
          }
          const { data } = await httpRequest<UnghUserLookupResponse>(
            `https://ungh.cc/users/find/${email}`
          ).catch(() => ({ data: { user: null } }));
          const usernameFromUngh = toGithubUsername(data?.user?.username);
          if (usernameFromUngh) {
            meta.username = usernameFromUngh;
            break;
          }
          const usernameFromGhCli = this.resolveUsernameFromGhCli(email);
          if (usernameFromGhCli) {
            meta.username = usernameFromGhCli;
            break;
          }
        }
      })
    );
  }

  private resolveUsernameFromGhCli(email: string): string | null {
    const hostname =
      this.getRemoteRepoData<GithubRepoData>()?.hostname ??
      defaultCreateReleaseProvider.hostname;

    try {
      const stdout = execFileSync(
        'gh',
        [
          'api',
          '--hostname',
          hostname,
          '--method',
          'GET',
          'search/users',
          '-f',
          `q=${email} in:email`,
        ],
        {
          encoding: 'utf8',
          stdio: 'pipe',
          windowsHide: true,
        }
      ).trim();

      if (!stdout) {
        return null;
      }

      const data = JSON.parse(stdout) as GithubUserSearchResponse;
      return toGithubUsername(data.items?.[0]?.login);
    } catch (error) {
      if (process.env.NX_VERBOSE_LOGGING === 'true') {
        console.error(error);
      }
      return null;
    }
  }

  /**
   * Get a release by tag
   */
  protected async getReleaseByTag(tag: string): Promise<GithubRemoteRelease> {
    const githubRepoData = this.getRequiredRemoteRepoData();
    return await this.makeRequest(
      `/repos/${githubRepoData.slug}/releases/tags/${tag}`
    );
  }

  /**
   * Create a new release
   */
  protected async createRelease(
    remoteRelease: GithubRemoteRelease
  ): Promise<any> {
    const githubRepoData = this.getRequiredRemoteRepoData();
    return await this.makeRequest(`/repos/${githubRepoData.slug}/releases`, {
      method: 'POST',
      data: remoteRelease,
    });
  }

  protected async updateRelease(
    id: string | undefined,
    remoteRelease: GithubRemoteRelease
  ): Promise<any> {
    const githubRepoData = this.getRequiredRemoteRepoData();
    return await this.makeRequest(
      `/repos/${githubRepoData.slug}/releases/${id}`,
      {
        method: 'PATCH',
        data: remoteRelease,
      }
    );
  }

  protected getManualRemoteReleaseURL(
    remoteReleaseOptions: RemoteReleaseOptions
  ): string {
    const githubRepoData = this.getRequiredRemoteRepoData();
    // Parameters taken from https://github.com/isaacs/github/issues/1410#issuecomment-442240267
    let url = `https://${githubRepoData.hostname}/${
      githubRepoData.slug
    }/releases/new?tag=${remoteReleaseOptions.version}&title=${
      remoteReleaseOptions.version
    }&body=${encodeURIComponent(remoteReleaseOptions.body)}&target=${
      remoteReleaseOptions.commit
    }`;
    if (remoteReleaseOptions.prerelease) {
      url += '&prerelease=true';
    }
    return url;
  }

  protected handleAuthError(): void {
    output.error({
      title: `Unable to resolve data via the GitHub API. You can use any of the following options to resolve this:`,
      bodyLines: [
        '- Set the `GITHUB_TOKEN` or `GH_TOKEN` environment variable to a valid GitHub token with `repo` scope',
        '- Have an active session via the official gh CLI tool (https://cli.github.com) in your current terminal',
      ],
    });
  }

  protected logReleaseAction(
    existingRelease: GithubRemoteRelease | undefined,
    gitTag: string,
    dryRun: boolean
  ): void {
    const githubRepoData = this.getRequiredRemoteRepoData();
    const logTitle = `https://${githubRepoData.hostname}/${githubRepoData.slug}/releases/tag/${gitTag}`;
    if (existingRelease) {
      console.error(
        `${pc.white('UPDATE')} ${logTitle}${dryRun ? orange(' [dry-run]') : ''}`
      );
    } else {
      console.error(
        `${pc.green('CREATE')} ${logTitle}${dryRun ? orange(' [dry-run]') : ''}`
      );
    }
  }

  protected async handleError(
    error: any,
    result: ManualRemoteReleaseResult
  ): Promise<void> {
    if (error) {
      process.exitCode = 1;

      if (error.response?.data) {
        // There's a nicely formatted error from GitHub we can display to the user
        output.error({
          title: `A GitHub API Error occurred when creating/updating the release`,
          bodyLines: [
            `GitHub Error: ${JSON.stringify(error.response.data)}`,
            `---`,
            `Request Data:`,
            `Repo: ${this.getRemoteRepoData<GithubRepoData>()?.slug}`,
            `Token Header: ${this.getRedactedTokenHeader()}`,
            `Body: ${JSON.stringify(result.requestData)}`,
          ],
        });
      } else {
        console.log(this.inspectWithRedactedToken(error));
        console.error(
          `An unknown error occurred while trying to create a release on GitHub, please report this on https://github.com/nrwl/nx (NOTE: your GitHub token is redacted above, but please double-check before sharing)`
        );
      }
    }

    const shouldContinueInGitHub = await this.promptForContinueInGitHub();
    if (!shouldContinueInGitHub) {
      return;
    }

    if (openUrl(result.url)) {
      console.info(
        `\nFollow up in the browser to manually create the release:\n\n` +
          pc.underline(pc.cyan(result.url)) +
          `\n`
      );
    } else {
      console.info(
        `Open this link to manually create a release: \n` +
          pc.underline(pc.cyan(result.url)) +
          '\n'
      );
    }
  }

  private async promptForContinueInGitHub(): Promise<boolean> {
    try {
      const open = await selectPrompt({
        message:
          'Do you want to finish creating the release manually in your browser?',
        choices: [
          { value: 'Yes', hint: 'It will pre-populate the form for you' },
          { value: 'No' },
        ],
        onCancel: () => process.exit(1),
      });
      return open === 'Yes';
    } catch {
      process.exit(1);
    }
  }

  /**
   * Format references for the release (e.g., PRs, issues)
   */
  formatReferences(references: Reference[]): string {
    const githubRepoData = this.getRequiredRemoteRepoData();
    const providerToRefSpec: Record<
      string,
      Record<Reference['type'], string>
    > = {
      github: { 'pull-request': 'pull', hash: 'commit', issue: 'issues' },
    };

    const refSpec = providerToRefSpec.github;

    const formatSingleReference = (ref: Reference) => {
      return `[${ref.value}](https://${githubRepoData.hostname}/${
        githubRepoData.slug
      }/${refSpec[ref.type]}/${ref.value.replace(/^#/, '')})`;
    };

    const pr = references.filter((ref) => ref.type === 'pull-request');
    const issue = references.filter((ref) => ref.type === 'issue');

    if (pr.length > 0 || issue.length > 0) {
      return (
        ' (' +
        [...pr, ...issue].map((ref) => formatSingleReference(ref)).join(', ') +
        ')'
      );
    }

    if (references.length > 0) {
      return ' (' + formatSingleReference(references[0]) + ')';
    }

    return '';
  }

  protected async syncRelease(
    remoteReleaseOptions: RemoteReleaseOptions,
    existingRelease?: GithubRemoteRelease
  ): Promise<RemoteReleaseResult> {
    const githubReleaseData: GithubRemoteRelease = {
      tag_name: remoteReleaseOptions.version,
      name: remoteReleaseOptions.version,
      body: remoteReleaseOptions.body,
      prerelease: remoteReleaseOptions.prerelease,
      // legacy specifies that the latest release should be determined based on the release creation date and higher semantic version.
      make_latest: 'legacy',
    };

    try {
      const newGhRelease = await (existingRelease
        ? this.updateRelease(existingRelease.id, githubReleaseData)
        : this.createRelease({
            ...githubReleaseData,
            target_commitish: remoteReleaseOptions.commit,
          }));

      return {
        status: existingRelease ? 'updated' : 'created',
        id: newGhRelease.id,
        url: newGhRelease.html_url,
      };
    } catch (error) {
      return {
        status: 'manual',
        error,
        url: this.getManualRemoteReleaseURL(remoteReleaseOptions),
        requestData: githubReleaseData,
      };
    }
  }

  private getRequiredRemoteRepoData(): GithubRepoData {
    const githubRepoData = this.getRemoteRepoData<GithubRepoData>();
    if (!githubRepoData) {
      throw new Error(
        `No remote repo data could be resolved for the current workspace`
      );
    }
    return githubRepoData;
  }
}
