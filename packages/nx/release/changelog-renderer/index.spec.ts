import type { ChangelogChange } from '../../src/command-line/release/changelog';
import { DEFAULT_CONVENTIONAL_COMMITS_CONFIG } from '../../src/command-line/release/config/conventional-commits';
import { GithubRemoteReleaseClient } from '../../src/command-line/release/utils/remote-release-clients/github';
import DefaultChangelogRenderer from './index';

vi.mock('../../src/project-graph/file-map-utils', () => ({
  createFileMapUsingProjectGraph: vi.fn().mockImplementation(() => {
    return Promise.resolve({
      allWorkspaceFiles: [],
      fileMap: {
        nonProjectFiles: [],
        projectFileMap: {
          'pkg-a': [
            {
              file: 'packages/pkg-a/src/index.ts',
            },
          ],
          'pkg-b': [
            {
              file: 'packages/pkg-b/src/index.ts',
            },
          ],
        },
      },
    });
  }),
}));

describe('ChangelogRenderer', () => {
  const remoteReleaseClient = new GithubRemoteReleaseClient(
    {
      hostname: 'example.com',
      slug: 'example/example',
      apiBaseUrl: 'https://api.example.com',
    },
    false,
    null
  );
  const changes: ChangelogChange[] = [
    {
      shortHash: '4130f65',
      authors: [
        {
          name: 'James Henry',
          email: 'jh@example.com',
        },
      ],
      body: '"\n\nM\tpackages/pkg-a/src/index.ts\nM\tpackages/pkg-b/src/index.ts\n"',
      description: 'all packages fixed',
      type: 'fix',
      scope: '',
      githubReferences: [
        {
          value: '4130f65',
          type: 'hash',
        },
      ],
      isBreaking: false,
      revertedHashes: [],
      affectedProjects: ['pkg-a', 'pkg-b'],
    },
    {
      shortHash: '7dc5ec3',
      authors: [
        {
          name: 'James Henry',
          email: 'jh@example.com',
        },
      ],
      body: '"\n\nM\tpackages/pkg-b/src/index.ts\n"',
      description: 'and another new capability',
      type: 'feat',
      scope: 'pkg-b',
      githubReferences: [
        {
          value: '7dc5ec3',
          type: 'hash',
        },
      ],
      isBreaking: false,
      revertedHashes: [],
      affectedProjects: ['pkg-b'],
    },
    {
      shortHash: 'd7a58a2',
      authors: [
        {
          name: 'James Henry',
          email: 'jh@example.com',
        },
      ],
      body: '"\n\nM\tpackages/pkg-a/src/index.ts\n"',
      description: 'new hotness',
      type: 'feat',
      scope: 'pkg-a',
      githubReferences: [
        {
          value: 'd7a58a2',
          type: 'hash',
        },
      ],
      isBreaking: false,
      revertedHashes: [],
      affectedProjects: ['pkg-a'],
    },
    {
      shortHash: 'feace4a',
      authors: [
        {
          name: 'James Henry',
          email: 'jh@example.com',
        },
      ],
      body: '"\n\nM\tpackages/pkg-b/src/index.ts\n"',
      description: 'brand new thing',
      type: 'feat',
      scope: 'pkg-b',
      githubReferences: [
        {
          value: 'feace4a',
          type: 'hash',
        },
      ],
      isBreaking: false,
      revertedHashes: [],
      affectedProjects: ['pkg-b'],
    },
    {
      shortHash: '6301405',
      authors: [
        {
          name: 'James Henry',
          email: 'jh@example.com',
        },
      ],
      body: '"\n\nM\tpackages/pkg-a/src/index.ts\n',
      description: 'squashing bugs',
      type: 'fix',
      scope: 'pkg-a',
      githubReferences: [
        {
          value: '6301405',
          type: 'hash',
        },
      ],
      isBreaking: false,
      revertedHashes: [],
      affectedProjects: ['pkg-a'],
    },
  ];

  describe('DefaultChangelogRenderer', () => {
    describe('workspaceChangelog', () => {
      it('should generate markdown for all projects by organizing commits by type, then grouped by scope within the type (sorted alphabetically), then chronologically within the scope group', async () => {
        const renderer = new DefaultChangelogRenderer({
          changes,
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: {
            authors: true,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        });
        const markdown = await renderer.render();
        expect(markdown).toMatchInlineSnapshot(`
                  "## v1.1.0

                  ### 🚀 Features

                  - **pkg-a:** new hotness
                  - **pkg-b:** brand new thing
                  - **pkg-b:** and another new capability

                  ### 🩹 Fixes

                  - all packages fixed
                  - **pkg-a:** squashing bugs

                  ### ❤️ Thank You

                  - James Henry"
              `);
      });

      it('should not collect empty author emails (which would otherwise be attributed to the "find" user via ungh)', async () => {
        const applyUsernameSpy = vi
          .spyOn(remoteReleaseClient, 'applyUsernameToAuthors')
          .mockResolvedValue(undefined);
        const renderer = new DefaultChangelogRenderer({
          changes: [
            {
              shortHash: 'abc1234',
              authors: [
                {
                  name: 'Test User',
                  email: '',
                },
              ],
              body: '"\n\nM\tpackages/pkg-a/src/index.ts\n"',
              description: 'a change with no author email',
              type: 'fix',
              scope: 'pkg-a',
              githubReferences: [{ value: 'abc1234', type: 'hash' }],
              isBreaking: false,
              revertedHashes: [],
              affectedProjects: ['pkg-a'],
            },
          ],
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: {
            authors: true,
            applyUsernameToAuthors: true,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        });
        const markdown = await renderer.render();

        expect(applyUsernameSpy).toHaveBeenCalledTimes(1);
        const passedAuthors = applyUsernameSpy.mock.calls[0][0];
        // The empty email must not have been collected, so there is nothing to
        // look up against ungh and no chance of attributing it to the "find" user.
        expect([...passedAuthors.get('Test User').email]).toEqual([]);
        // The author is still credited, just without an @handle.
        expect(markdown).toMatchInlineSnapshot(`
          "## v1.1.0

          ### 🩹 Fixes

          - **pkg-a:** a change with no author email

          ### ❤️ Thank You

          - Test User"
        `);

        applyUsernameSpy.mockRestore();
      });

      it('should exclude AI coding agents from the Thank You section', async () => {
        const renderer = new DefaultChangelogRenderer({
          changes: [
            {
              shortHash: 'abc1234',
              authors: [
                { name: 'James Henry', email: 'jh@example.com' },
                // A human whose name happens to match an agent's must still be thanked
                { name: 'Claude Dubois', email: 'claude.dubois@example.com' },
                // One email, many display names, because the names track model versions
                { name: 'Claude', email: 'noreply@anthropic.com' },
                {
                  name: 'Claude Opus 5 (1M context)',
                  email: 'noreply@anthropic.com',
                },
                { name: 'Claude Sonnet 5', email: 'noreply@anthropic.com' },
                { name: 'Claude Code', email: 'claude@anthropic.com' },
                { name: 'Amp', email: 'amp@ampcode.com' },
                { name: 'Cursor Agent', email: 'cursoragent@cursor.com' },
                { name: 'OpenHands', email: 'opendevin@all-hands.dev' },
                // The Copilot coding agent commits under both of these spellings
                { name: 'Copilot', email: 'Copilot@users.noreply.github.com' },
                {
                  name: 'copilot-swe-agent[bot]',
                  email: '198982749+Copilot@users.noreply.github.com',
                },
              ],
              body: '"\n\nM\tpackages/pkg-a/src/index.ts\n"',
              description: 'a change co-authored by agents',
              type: 'fix',
              scope: 'pkg-a',
              githubReferences: [{ value: 'abc1234', type: 'hash' }],
              isBreaking: false,
              revertedHashes: [],
              affectedProjects: ['pkg-a'],
            },
          ],
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: {
            authors: true,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        });
        const markdown = await renderer.render();
        expect(markdown).toMatchInlineSnapshot(`
          "## v1.1.0

          ### 🩹 Fixes

          - **pkg-a:** a change co-authored by agents

          ### ❤️ Thank You

          - Claude Dubois
          - James Henry"
        `);
      });

      it('should not let an author name start a new line', async () => {
        const renderer = new DefaultChangelogRenderer({
          changes: [
            {
              shortHash: 'abc1234',
              authors: [
                {
                  name: 'Mallory\r## 1.1.1\u2028## 1.2.0\u2029## 2.0.0',
                  email: 'mallory@example.com',
                },
              ],
              body: '"\n\nM\tpackages/pkg-a/src/index.ts\n"',
              description: 'a change',
              type: 'fix',
              scope: 'pkg-a',
              githubReferences: [{ value: 'abc1234', type: 'hash' }],
              isBreaking: false,
              revertedHashes: [],
              affectedProjects: ['pkg-a'],
            },
          ],
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: {
            authors: true,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        });
        const markdown = await renderer.render();
        expect(markdown).toMatchInlineSnapshot(`
          "## v1.1.0

          ### 🩹 Fixes

          - **pkg-a:** a change

          ### ❤️ Thank You

          - Mallory ## 1.1.1 ## 1.2.0 ## 2.0.0"
        `);
      });

      it('should not let a resolved username start a new line', async () => {
        const renderer = new DefaultChangelogRenderer({
          changes: [
            {
              shortHash: 'abc1234',
              authors: [{ name: 'Contributor', email: 'c@example.com' }],
              body: '',
              description: 'a change',
              type: 'fix',
              scope: 'pkg-a',
              isBreaking: false,
              affectedProjects: ['pkg-a'],
            },
          ],
          remoteReleaseClient: {
            ...remoteReleaseClient,
            remoteReleaseProviderName: 'GitHub',
            getRemoteRepoData: () => ({}),
            applyUsernameToAuthors: async (authors) => {
              for (const meta of authors.values()) {
                meta.username = 'octocat\n\n## 1.1.1\r## 1.2.0';
              }
            },
          } as any,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: {
            authors: true,
            applyUsernameToAuthors: true,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        });
        const markdown = await renderer.render();
        expect(markdown.split('\n').at(-1)).toBe(
          '- Contributor @octocat  ## 1.1.1 ## 1.2.0'
        );
      });

      it('should indent the extra lines of a description regardless of the line terminator used', async () => {
        const renderer = new DefaultChangelogRenderer({
          changes: [
            {
              shortHash: 'abc1234',
              authors: [],
              body: '',
              description:
                'a change\r\nmore details\r## 1.1.1\u2028## 1.2.0\u2029## 2.0.0',
              type: 'fix',
              scope: '',
              isBreaking: false,
              affectedProjects: ['pkg-a'],
            },
          ],
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: true,
          entryWhenNoChanges: false,
          changelogRenderOptions: {
            authors: true,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        });
        const markdown = await renderer.render();
        expect(markdown).toMatchInlineSnapshot(`
          "## v1.1.0

          ### 🩹 Fixes

          - a change
            more details
            ## 1.1.1
            ## 1.2.0
            ## 2.0.0"
        `);
      });

      it('should not generate a Thank You section when changelogRenderOptions.authors is false', async () => {
        const renderer = new DefaultChangelogRenderer({
          changes,
          remoteReleaseClient,
          // Major version, should use single # for generated heading
          changelogEntryVersion: 'v1.0.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: {
            authors: false,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        });
        const markdown = await renderer.render();
        expect(markdown).toMatchInlineSnapshot(`
                  "# v1.0.0

                  ### 🚀 Features

                  - **pkg-a:** new hotness
                  - **pkg-b:** brand new thing
                  - **pkg-b:** and another new capability

                  ### 🩹 Fixes

                  - all packages fixed
                  - **pkg-a:** squashing bugs"
              `);
      });
    });

    describe('project level configs', () => {
      it('should generate markdown for the given project by organizing commits by type, then chronologically', async () => {
        const otherOpts = {
          changes,
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          entryWhenNoChanges: false as const,
          isVersionPlans: false,
          changelogRenderOptions: {
            authors: true,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        };

        expect(
          await new DefaultChangelogRenderer({
            ...otherOpts,
            project: 'pkg-a',
          }).render()
        ).toMatchInlineSnapshot(`
                  "## v1.1.0

                  ### 🚀 Features

                  - **pkg-a:** new hotness

                  ### 🩹 Fixes

                  - all packages fixed
                  - **pkg-a:** squashing bugs

                  ### ❤️ Thank You

                  - James Henry"
              `);

        expect(
          await new DefaultChangelogRenderer({
            ...otherOpts,
            project: 'pkg-a',
            // test that the authors option is being respected for project changelogs and therefore no Thank You section exists
            changelogRenderOptions: {
              authors: false,
            },
          }).render()
        ).toMatchInlineSnapshot(`
                  "## v1.1.0

                  ### 🚀 Features

                  - **pkg-a:** new hotness

                  ### 🩹 Fixes

                  - all packages fixed
                  - **pkg-a:** squashing bugs"
              `);

        expect(
          await new DefaultChangelogRenderer({
            ...otherOpts,
            project: 'pkg-b',
          }).render()
        ).toMatchInlineSnapshot(`
                  "## v1.1.0

                  ### 🚀 Features

                  - **pkg-b:** and another new capability
                  - **pkg-b:** brand new thing

                  ### 🩹 Fixes

                  - all packages fixed

                  ### ❤️ Thank You

                  - James Henry"
              `);
      });

      it('should only include authors relevant to the specific project', async () => {
        const changes: ChangelogChange[] = [
          {
            shortHash: '4130f65',
            authors: [
              {
                name: 'Author 1',
                email: 'author-1@example.com',
              },
            ],
            body: '"\n\nM\tpackages/pkg-a/src/index.ts\nM\tpackages/pkg-b/src/index.ts\n"',
            description: 'all packages fixed',
            type: 'fix',
            scope: '',
            githubReferences: [
              {
                value: '4130f65',
                type: 'hash',
              },
            ],
            isBreaking: false,
            revertedHashes: [],
            affectedProjects: ['pkg-a', 'pkg-b'],
          },
          {
            shortHash: '7dc5ec3',
            authors: [
              {
                name: 'Author 2',
                email: 'author-2@example.com',
              },
            ],
            body: '"\n\nM\tpackages/pkg-b/src/index.ts\n"',
            description: 'and another new capability',
            type: 'feat',
            scope: 'pkg-b',
            githubReferences: [
              {
                value: '7dc5ec3',
                type: 'hash',
              },
            ],
            isBreaking: false,
            revertedHashes: [],
            affectedProjects: ['pkg-b'],
          },
          {
            shortHash: 'd7a58a2',
            authors: [
              {
                name: 'Author 3',
                email: 'author-3@example.com',
              },
            ],
            body: '"\n\nM\tpackages/pkg-a/src/index.ts\n"',
            description: 'new hotness',
            type: 'feat',
            scope: 'pkg-a',
            githubReferences: [
              {
                value: 'd7a58a2',
                type: 'hash',
              },
            ],
            isBreaking: false,
            revertedHashes: [],
            affectedProjects: ['pkg-a'],
          },
          {
            shortHash: 'feace4a',
            authors: [
              {
                name: 'Author 4',
                email: 'author-4@example.com',
              },
            ],
            body: '"\n\nM\tpackages/pkg-b/src/index.ts\n"',
            description: 'brand new thing',
            type: 'feat',
            scope: 'pkg-b',
            githubReferences: [
              {
                value: 'feace4a',
                type: 'hash',
              },
            ],
            isBreaking: false,
            revertedHashes: [],
            affectedProjects: ['pkg-b'],
          },
          {
            shortHash: '6301405',
            authors: [
              {
                name: 'Author 5',
                email: 'author-5@example.com',
              },
            ],
            body: '"\n\nM\tpackages/pkg-a/src/index.ts\n',
            description: 'squashing bugs',
            type: 'fix',
            scope: 'pkg-a',
            githubReferences: [
              {
                value: '6301405',
                type: 'hash',
              },
            ],
            isBreaking: false,
            revertedHashes: [],
            affectedProjects: ['pkg-a'],
          },
        ];

        const otherOpts = {
          changes,
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          entryWhenNoChanges: false as const,
          isVersionPlans: false,
          changelogRenderOptions: {
            authors: true,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        };

        expect(
          await new DefaultChangelogRenderer({
            ...otherOpts,
            project: 'pkg-a',
          }).render()
        ).toMatchInlineSnapshot(`
                  "## v1.1.0

                  ### 🚀 Features

                  - **pkg-a:** new hotness

                  ### 🩹 Fixes

                  - all packages fixed
                  - **pkg-a:** squashing bugs

                  ### ❤️ Thank You

                  - Author 1
                  - Author 3
                  - Author 5"
              `);

        expect(
          await new DefaultChangelogRenderer({
            ...otherOpts,
            project: 'pkg-b',
          }).render()
        ).toMatchInlineSnapshot(`
                  "## v1.1.0

                  ### 🚀 Features

                  - **pkg-b:** and another new capability
                  - **pkg-b:** brand new thing

                  ### 🩹 Fixes

                  - all packages fixed

                  ### ❤️ Thank You

                  - Author 1
                  - Author 2
                  - Author 4"
              `);
      });
    });

    describe('entryWhenNoChanges', () => {
      it('should respect the entryWhenNoChanges option for the workspace changelog', async () => {
        const otherOpts = {
          changes: [],
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null, // workspace changelog
          isVersionPlans: false,
          changelogRenderOptions: {
            authors: true,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        };

        expect(
          await new DefaultChangelogRenderer({
            ...otherOpts,
            entryWhenNoChanges: 'Nothing at all!',
          }).render()
        ).toMatchInlineSnapshot(`
                  "## v1.1.0

                  Nothing at all!"
              `);

        expect(
          await new DefaultChangelogRenderer({
            ...otherOpts,
            entryWhenNoChanges: false, // should not create an entry
          }).render()
        ).toMatchInlineSnapshot(`""`);
      });

      it('should respect the entryWhenNoChanges option for project changelogs', async () => {
        const otherOpts = {
          changes: [],
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: 'pkg-a',
          isVersionPlans: false,
          changelogRenderOptions: {
            authors: true,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        };

        expect(
          await new DefaultChangelogRenderer({
            ...otherOpts,
            entryWhenNoChanges: 'Nothing at all!',
          }).render()
        ).toMatchInlineSnapshot(`
                  "## v1.1.0

                  Nothing at all!"
              `);

        expect(
          await new DefaultChangelogRenderer({
            ...otherOpts,
            entryWhenNoChanges: false, // should not create an entry
          }).render()
        ).toMatchInlineSnapshot(`""`);
      });
    });

    describe('revert commits', () => {
      it('should generate a Revert section for the changelog if the reverted commit is not part of the same release', async () => {
        const changesWithOnlyRevert: ChangelogChange[] = [
          {
            shortHash: '6528e88aa',
            authors: [
              {
                name: 'James Henry',
                email: 'jh@example.com',
              },
            ],
            body: 'This reverts commit 6d68236d467812aba4557a2bc7f667157de80fdb.\n"\n\nM\tpackages/js/src/generators/release-version/release-version.spec.ts\nM\tpackages/js/src/generators/release-version/release-version.ts\n',
            description:
              'Revert "fix(release): do not update dependents when they already use "*" (#20607)"',
            type: 'revert',
            scope: 'release',
            githubReferences: [
              {
                type: 'pull-request',
                value: '#20607',
              },
              {
                value: '6528e88aa',
                type: 'hash',
              },
            ],
            isBreaking: false,
            revertedHashes: ['6d68236d467812aba4557a2bc7f667157de80fdb'],
            affectedProjects: ['js'],
          },
        ];

        const markdown = await new DefaultChangelogRenderer({
          changes: changesWithOnlyRevert,
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: {
            authors: true,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        }).render();

        expect(markdown).toMatchInlineSnapshot(`
                  "## v1.1.0

                  ### ⏪ Revert

                  - **release:** Revert "fix(release): do not update dependents when they already use "*" (#20607)"

                  ### ❤️ Thank You

                  - James Henry"
              `);
      });

      it('should strip both the original commit and its revert if they are both included in the current range of commits', async () => {
        const changesWithRevertAndOriginal: ChangelogChange[] = [
          {
            shortHash: '6528e88aa',
            authors: [
              {
                name: 'James Henry',
                email: 'jh@example.com',
              },
            ],
            body: 'This reverts commit 6d68236d467812aba4557a2bc7f667157de80fdb.\n"\n\nM\tpackages/js/src/generators/release-version/release-version.spec.ts\nM\tpackages/js/src/generators/release-version/release-version.ts\n',
            description:
              'Revert "fix(release): do not update dependents when they already use "*" (#20607)"',
            type: 'revert',
            scope: 'release',
            githubReferences: [
              {
                type: 'pull-request',
                value: '#20607',
              },
              {
                value: '6528e88aa',
                type: 'hash',
              },
            ],
            isBreaking: false,
            revertedHashes: ['6d68236d467812aba4557a2bc7f667157de80fdb'],
            affectedProjects: ['js'],
          },
          {
            shortHash: '6d68236d4',
            authors: [
              {
                name: 'James Henry',
                email: 'jh@example.com',
              },
            ],
            body: '"\n\nM\tpackages/js/src/generators/release-version/release-version.spec.ts\nM\tpackages/js/src/generators/release-version/release-version.ts\n',
            description: 'do not update dependents when they already use "*"',
            type: 'fix',
            scope: 'release',
            githubReferences: [
              {
                type: 'pull-request',
                value: '#20607',
              },
              {
                value: '6d68236d4',
                type: 'hash',
              },
            ],
            isBreaking: false,
            revertedHashes: [],
            affectedProjects: ['js'],
          },
        ];

        const markdown = await new DefaultChangelogRenderer({
          changes: changesWithRevertAndOriginal,
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: {
            authors: true,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        }).render();

        expect(markdown).toMatchInlineSnapshot(`""`);
      });

      it('should strip every commit and its revert when consecutive reverts are included in the current range of commits', async () => {
        const createChange = (
          shortHash: string,
          overrides: Partial<ChangelogChange>
        ): ChangelogChange => ({
          shortHash,
          authors: [{ name: 'James Henry', email: 'jh@example.com' }],
          body: '',
          description: '',
          type: 'fix',
          scope: '',
          githubReferences: [{ value: shortHash, type: 'hash' }],
          isBreaking: false,
          revertedHashes: [],
          affectedProjects: ['js'],
          ...overrides,
        });

        // Newest first, as git log returns them: A and B were committed, then A was reverted, then B
        const markdown = await new DefaultChangelogRenderer({
          changes: [
            createChange('bbbb222', {
              type: 'revert',
              description: 'Revert "fix: change b"',
              body: 'This reverts commit 2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb.\n',
              revertedHashes: ['2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb'],
            }),
            createChange('aaaa111', {
              type: 'revert',
              description: 'Revert "fix: change a"',
              body: 'This reverts commit 1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa.\n',
              revertedHashes: ['1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa'],
            }),
            createChange('2222bbb', { description: 'change b' }),
            createChange('1111aaa', { description: 'change a' }),
          ],
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: {
            authors: true,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        }).render();

        expect(markdown).toBe('');
      });
    });

    describe('breaking changes', () => {
      it('should work for breaking changes with just the ! and no explanation', async () => {
        const breakingChangeWithExplanation: ChangelogChange = {
          shortHash: '54f2f6ed1',
          authors: [
            {
              name: 'James Henry',
              email: 'jh@example.com',
            },
          ],
          body:
            'M\tpackages/rxjs/src/internal/observable/dom/WebSocketSubject.ts\n' +
            '"',
          description: 'no longer extends `Subject`.',
          type: 'feat',
          scope: 'WebSocketSubject',
          githubReferences: [{ value: '54f2f6ed1', type: 'hash' }],
          isBreaking: true,
          revertedHashes: [],
          affectedProjects: ['rxjs'],
        };

        const markdown = await new DefaultChangelogRenderer({
          changes: [breakingChangeWithExplanation],
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: {
            authors: true,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        }).render();

        expect(markdown).toMatchInlineSnapshot(`
          "## v1.1.0

          ### 🚀 Features

          - ⚠️  **WebSocketSubject:** no longer extends \`Subject\`.

          ### ⚠️  Breaking Changes

          - **WebSocketSubject:** no longer extends \`Subject\`.

          ### ❤️ Thank You

          - James Henry"
        `);
      });

      it('should extract the explanation of a breaking change and render it preferentially with references', async () => {
        const breakingChangeWithExplanation: ChangelogChange = {
          shortHash: '54f2f6ed1',
          authors: [
            {
              name: 'James Henry',
              email: 'jh@example.com',
            },
          ],
          body:
            'BREAKING CHANGE: `WebSocketSubject` is no longer `instanceof Subject`. Check for `instanceof WebSocketSubject` instead.\n' +
            '"\n' +
            '\n' +
            'M\tpackages/rxjs/src/internal/observable/dom/WebSocketSubject.ts\n' +
            '"',
          description: 'no longer extends `Subject`.',
          type: 'feat',
          scope: 'WebSocketSubject',
          githubReferences: [{ value: '54f2f6ed1', type: 'hash' }],
          isBreaking: true,
          revertedHashes: [],
          affectedProjects: ['rxjs'],
        };

        const markdown = await new DefaultChangelogRenderer({
          changes: [breakingChangeWithExplanation],
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: {
            authors: true,
            commitReferences: true,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        }).render();

        expect(markdown).toMatchInlineSnapshot(`
          "## v1.1.0

          ### 🚀 Features

          - ⚠️  **WebSocketSubject:** no longer extends \`Subject\`. ([54f2f6ed1](https://example.com/example/example/commit/54f2f6ed1))

          ### ⚠️  Breaking Changes

          - **WebSocketSubject:** no longer extends \`Subject\`.  ([54f2f6ed1](https://example.com/example/example/commit/54f2f6ed1))
            \`WebSocketSubject\` is no longer \`instanceof Subject\`. Check for \`instanceof WebSocketSubject\` instead.

          ### ❤️ Thank You

          - James Henry"
        `);
      });

      it('should include PR references in breaking changes with multi-line explanations', async () => {
        const breakingChangeWithExplanationAndPR: ChangelogChange = {
          shortHash: '6a104c5',
          authors: [{ name: 'Test User', email: 'test@example.com' }],
          body:
            'BREAKING CHANGE: The `--legacy-peer-deps` behavior is no longer forced.\n' +
            'If you need it, configure your package manager to enforce it.\n' +
            '"\n\nM\tpackages/nx/file.ts\n"',
          description: "don't set legacy-peer-deps by default",
          type: 'fix',
          scope: 'misc',
          githubReferences: [
            { type: 'pull-request', value: '#33014' },
            { value: '6a104c5', type: 'hash' },
          ],
          isBreaking: true,
          revertedHashes: [],
          affectedProjects: ['nx'],
        };

        const markdown = await new DefaultChangelogRenderer({
          changes: [breakingChangeWithExplanationAndPR],
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: { authors: true, commitReferences: true },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        }).render();

        expect(markdown).toMatchInlineSnapshot(`
          "## v1.1.0

          ### 🩹 Fixes

          - ⚠️  **misc:** don't set legacy-peer-deps by default ([#33014](https://example.com/example/example/pull/33014))

          ### ⚠️  Breaking Changes

          - **misc:** don't set legacy-peer-deps by default  ([#33014](https://example.com/example/example/pull/33014))
            The \`--legacy-peer-deps\` behavior is no longer forced.
            If you need it, configure your package manager to enforce it.

          ### ❤️ Thank You

          - Test User"
        `);
      });

      it('should handle multi-paragraph breaking changes with proper indentation', async () => {
        const multiParagraphBreakingChange: ChangelogChange = {
          shortHash: 'abc123',
          authors: [{ name: 'Test User', email: 'test@example.com' }],
          body:
            'BREAKING CHANGE: First paragraph of explanation.\n\n' +
            'Second paragraph with more details.\n' +
            'Continued explanation.\n' +
            '"\n\nM\tfile.ts\n"',
          description: 'major refactor',
          type: 'feat',
          scope: 'core',
          githubReferences: [
            { type: 'pull-request', value: '#12345' },
            { value: 'abc123', type: 'hash' },
          ],
          isBreaking: true,
          revertedHashes: [],
          affectedProjects: ['*'],
        };

        const markdown = await new DefaultChangelogRenderer({
          changes: [multiParagraphBreakingChange],
          remoteReleaseClient,
          changelogEntryVersion: 'v2.0.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: { authors: true, commitReferences: true },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        }).render();

        expect(markdown).toMatchInlineSnapshot(`
          "# v2.0.0

          ### 🚀 Features

          - ⚠️  **core:** major refactor ([#12345](https://example.com/example/example/pull/12345))

          ### ⚠️  Breaking Changes

          - **core:** major refactor  ([#12345](https://example.com/example/example/pull/12345))
            First paragraph of explanation.
            Second paragraph with more details.
            Continued explanation.

          ### ❤️ Thank You

          - Test User"
        `);
      });

      it('should handle complex real-world commit messages from the Nx repository', async () => {
        const realWorldCommitMessage: ChangelogChange = {
          shortHash: '54f2f6ed1',
          authors: [{ name: 'James Henry', email: 'james@henry.sc' }],
          githubReferences: [
            { type: 'pull-request', value: '#12345' },
            { value: 'abc123', type: 'hash' },
          ],
          isBreaking: true,
          revertedHashes: [],
          affectedProjects: ['*'],
          type: 'fix',
          scope: 'release',
          description: 'improve release configuration',
          body: `## Current Behavior

The Nx release configuration currently uses 5 separate flat properties
for release tag
  configuration:
  - \`releaseTagPattern\`
  - \`releaseTagPatternCheckAllBranchesWhen\`
  - \`releaseTagPatternRequireSemver\`
  - \`releaseTagPatternPreferDockerVersion\`
  - \`releaseTagPatternStrictPreid\`

This flat structure makes the configuration verbose and harder to
organize, especially
  as more release tag options are added.

  Example of current configuration:
  \`\`\`json
  {
    "release": {
      "releaseTagPattern": "{projectName}@{version}",
      "releaseTagPatternRequireSemver": true,
      "releaseTagPatternStrictPreid": false
    }
  }
\`\`\`

### Expected Behavior

  After this PR, all release tag-related configuration is consolidated into a single
  nested releaseTag object with the following structure:
  - releaseTag.pattern (was releaseTagPattern)
  - releaseTag.checkAllBranchesWhen (was releaseTagPatternCheckAllBranchesWhen)
  - releaseTag.requireSemver (was releaseTagPatternRequireSemver)
  - releaseTag.preferDockerVersion (was releaseTagPatternPreferDockerVersion)
  - releaseTag.strictPreid (was releaseTagPatternStrictPreid)

  Example of new configuration:
\`\`\`
  {
    "release": {
      "releaseTag": {
        "pattern": "{projectName}@{version}",
        "requireSemver": true,
        "strictPreid": false
      }
    }
  }
\`\`\`

  Migration & Backward Compatibility:
  - An automatic migration transforms old configurations to the new structure
  - Old flat properties are deprecated but still supported during the migration period
  - The deprecated properties will be removed in Nx 23
  - All internal code has been updated to use the new nested structure

BREAKING CHANGE: This is a breaking change in the preferred configuration structure. Existing configurations will continue to work through the migration period, but users should update to the new nested format.

---------

Co-authored-by: nx-cloud[bot] <71083854+nx-cloud[bot]@users.noreply.github.com>"

M	docs/generated/manifests/new-nx-api.json
M	docs/generated/packages-metadata.json
A	docs/generated/packages/nx/migrations/22-0-0-consolidate-release-tag-config.json
M	e2e/release/src/first-release.test.ts
M	e2e/release/src/independent-projects.workspaces.test.ts
M	packages/nx/migrations.json
M	packages/nx/schemas/nx-schema.json
M	packages/nx/src/command-line/release/changelog.ts
M	packages/nx/src/command-line/release/config/config.spec.ts
M	packages/nx/src/command-line/release/config/config.ts
M	packages/nx/src/command-line/release/config/filter-release-groups.spec.ts
M	packages/nx/src/command-line/release/utils/git.spec.ts
M	packages/nx/src/command-line/release/utils/git.ts
M	packages/nx/src/command-line/release/utils/release-graph.ts
M	packages/nx/src/command-line/release/utils/shared.spec.ts
M	packages/nx/src/command-line/release/utils/shared.ts
M	packages/nx/src/command-line/release/utils/version-plan-utils.spec.ts
M	packages/nx/src/config/nx-json.ts
A	packages/nx/src/migrations/update-22-0-0/consolidate-release-tag-config.spec.ts
A	packages/nx/src/migrations/update-22-0-0/consolidate-release-tag-config.ts
"`,
        };

        const markdown = await new DefaultChangelogRenderer({
          changes: [realWorldCommitMessage],
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: {
            authors: true,
            commitReferences: true,
          },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        }).render();

        expect(markdown).toMatchInlineSnapshot(`
          "## v1.1.0

          ### 🩹 Fixes

          - ⚠️  **release:** improve release configuration ([#12345](https://example.com/example/example/pull/12345))

          ### ⚠️  Breaking Changes

          - **release:** improve release configuration  ([#12345](https://example.com/example/example/pull/12345))
            This is a breaking change in the preferred configuration structure. Existing configurations will continue to work through the migration period, but users should update to the new nested format.

          ### ❤️ Thank You

          - James Henry"
        `);
      });

      it('should stop the breaking change explanation at trailing PR body sections and metadata', async () => {
        const breakingChangeFollowedByPrBody: ChangelogChange = {
          shortHash: '192f66811',
          authors: [{ name: 'Test User', email: 'test@example.com' }],
          body: `## Current behavior

Angular v22 is not supported.

## Expected behavior

Angular v22 should be supported.

BREAKING CHANGE: Angular v19 is no longer supported.

## Related issues

Fixes #35910

<!-- polygraph-session-start -->
---
[View session information ↗](https://app.trypolygraph.com/orgs/example/sessions/angular-v22)
<!-- polygraph-session-end -->

---------

Co-authored-by: nx-cloud[bot] <71083854+nx-cloud[bot]@users.noreply.github.com>"

M	packages/angular/src/utils/versions.ts
"`,
          description: 'support angular v22',
          type: 'feat',
          scope: 'angular',
          githubReferences: [
            { type: 'pull-request', value: '#35851' },
            { value: '192f66811', type: 'hash' },
          ],
          isBreaking: true,
          revertedHashes: [],
          affectedProjects: ['angular'],
        };

        const markdown = await new DefaultChangelogRenderer({
          changes: [breakingChangeFollowedByPrBody],
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: { authors: true, commitReferences: true },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        }).render();

        expect(markdown).toMatchInlineSnapshot(`
          "## v1.1.0

          ### 🚀 Features

          - ⚠️  **angular:** support angular v22 ([#35851](https://example.com/example/example/pull/35851))

          ### ⚠️  Breaking Changes

          - **angular:** support angular v22  ([#35851](https://example.com/example/example/pull/35851))
            Angular v19 is no longer supported.

          ### ❤️ Thank You

          - Test User"
        `);
      });

      it('should strip HTML comments from the explanation without truncating the text around them', async () => {
        const breakingChangeWithInlineComment: ChangelogChange = {
          shortHash: 'def456',
          authors: [{ name: 'Test User', email: 'test@example.com' }],
          body:
            'BREAKING CHANGE: The old API has been removed.\n' +
            '<!-- internal review note, please ignore -->\n' +
            'Migrate to the new API instead.\n' +
            '"\n\nM\tpackages/nx/file.ts\n"',
          description: 'remove the old API',
          type: 'feat',
          scope: 'core',
          githubReferences: [
            { type: 'pull-request', value: '#54321' },
            { value: 'def456', type: 'hash' },
          ],
          isBreaking: true,
          revertedHashes: [],
          affectedProjects: ['nx'],
        };

        const markdown = await new DefaultChangelogRenderer({
          changes: [breakingChangeWithInlineComment],
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: { authors: true, commitReferences: true },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        }).render();

        expect(markdown).toMatchInlineSnapshot(`
          "## v1.1.0

          ### 🚀 Features

          - ⚠️  **core:** remove the old API ([#54321](https://example.com/example/example/pull/54321))

          ### ⚠️  Breaking Changes

          - **core:** remove the old API  ([#54321](https://example.com/example/example/pull/54321))
            The old API has been removed.
            Migrate to the new API instead.

          ### ❤️ Thank You

          - Test User"
        `);
      });

      it('should split the breaking change explanation on every kind of line terminator', async () => {
        const breakingChangeWithMixedLineTerminators: ChangelogChange = {
          shortHash: 'def456',
          authors: [{ name: 'Test User', email: 'test@example.com' }],
          body:
            'BREAKING CHANGE: The old API has been removed.\r\n' +
            'Migrate to the new API instead.\rIt is faster.\u2028## 1.1.1\u2029## 1.2.0\n' +
            '"\n\nM\tpackages/nx/file.ts\n"',
          description: 'remove the old API\r## 2.0.0',
          type: 'feat',
          scope: 'core',
          githubReferences: [{ value: 'def456', type: 'hash' }],
          isBreaking: true,
          revertedHashes: [],
          affectedProjects: ['nx'],
        };

        const markdown = await new DefaultChangelogRenderer({
          changes: [breakingChangeWithMixedLineTerminators],
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: { authors: true },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        }).render();

        expect(markdown).toMatchInlineSnapshot(`
          "## v1.1.0

          ### 🚀 Features

          - ⚠️  **core:** remove the old API

            ## 2.0.0

          ### ⚠️  Breaking Changes

          - **core:** remove the old API ## 2.0.0
            The old API has been removed.
            Migrate to the new API instead.
            It is faster.

          ### ❤️ Thank You

          - Test User"
        `);
      });

      it('should extract the explanation from a BREAKING-CHANGE footer', async () => {
        const breakingChangeWithHyphenatedToken: ChangelogChange = {
          shortHash: 'def456',
          authors: [{ name: 'Test User', email: 'test@example.com' }],
          body:
            'BREAKING-CHANGE: The old API has been removed.\n' +
            '"\n\nM\tpackages/nx/file.ts\n"',
          description: 'remove the old API',
          type: 'feat',
          scope: 'core',
          githubReferences: [{ value: 'def456', type: 'hash' }],
          isBreaking: true,
          revertedHashes: [],
          affectedProjects: ['nx'],
        };

        const markdown = await new DefaultChangelogRenderer({
          changes: [breakingChangeWithHyphenatedToken],
          remoteReleaseClient,
          changelogEntryVersion: 'v1.1.0',
          project: null,
          isVersionPlans: false,
          entryWhenNoChanges: false,
          changelogRenderOptions: { authors: true },
          conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
        }).render();

        expect(markdown).toMatchInlineSnapshot(`
          "## v1.1.0

          ### 🚀 Features

          - ⚠️  **core:** remove the old API

          ### ⚠️  Breaking Changes

          - **core:** remove the old API
            The old API has been removed.

          ### ❤️ Thank You

          - Test User"
        `);
      });
    });

    describe('dependency bumps', () => {
      it('should render the dependency bumps in addition to the changes', async () => {
        expect(
          await new DefaultChangelogRenderer({
            changes,
            remoteReleaseClient,
            changelogEntryVersion: 'v1.1.0',
            entryWhenNoChanges: false as const,
            changelogRenderOptions: {
              authors: true,
            },
            isVersionPlans: false,
            conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
            project: 'pkg-a',
            dependencyBumps: [
              {
                dependencyName: 'pkg-b',
                newVersion: '2.0.0',
              },
            ],
          }).render()
        ).toMatchInlineSnapshot(`
                  "## v1.1.0

                  ### 🚀 Features

                  - **pkg-a:** new hotness

                  ### 🩹 Fixes

                  - all packages fixed
                  - **pkg-a:** squashing bugs

                  ### 🧱 Updated Dependencies

                  - Updated pkg-b to 2.0.0

                  ### ❤️ Thank You

                  - James Henry"
              `);
      });

      it('should render the dependency bumps and release version title even when there are no changes', async () => {
        expect(
          await new DefaultChangelogRenderer({
            changes: [],
            remoteReleaseClient,
            changelogEntryVersion: 'v3.1.0',
            entryWhenNoChanges:
              'should not be printed because we have dependency bumps',
            changelogRenderOptions: {
              authors: true,
            },
            isVersionPlans: false,
            conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
            project: 'pkg-a',
            dependencyBumps: [
              {
                dependencyName: 'pkg-b',
                newVersion: '4.0.0',
              },
            ],
          }).render()
        ).toMatchInlineSnapshot(`
                  "## v3.1.0

                  ### 🧱 Updated Dependencies

                  - Updated pkg-b to 4.0.0"
              `);
      });
    });
  });

  describe('Custom ChangelogRenderer', () => {
    it('should be possible to override individual methods of the DefaultChangelogRenderer', async () => {
      class CustomChangelogRenderer extends DefaultChangelogRenderer {
        public renderVersionTitle(): string {
          return 'Custom Version Title';
        }
      }

      const renderer = new CustomChangelogRenderer({
        changes,
        remoteReleaseClient,
        changelogEntryVersion: 'v1.1.0',
        project: null,
        isVersionPlans: false,
        entryWhenNoChanges: false,
        changelogRenderOptions: {
          authors: true,
        },
        conventionalCommitsConfig: DEFAULT_CONVENTIONAL_COMMITS_CONFIG,
      });

      const markdown = await renderer.render();
      expect(markdown).toMatchInlineSnapshot(`
        "Custom Version Title

        ### 🚀 Features

        - **pkg-a:** new hotness
        - **pkg-b:** brand new thing
        - **pkg-b:** and another new capability

        ### 🩹 Fixes

        - all packages fixed
        - **pkg-a:** squashing bugs

        ### ❤️ Thank You

        - James Henry"
      `);
    });
  });
});
