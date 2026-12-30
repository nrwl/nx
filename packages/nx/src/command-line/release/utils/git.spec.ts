import type { Mock } from 'vitest';
import {
  extractReferencesFromCommit,
  getLatestGitTagForPattern,
  gitPush,
  parseConventionalCommitsMessage,
  parseGitCommit,
  parseVersionPlanCommit,
  sanitizeProjectNameForGitTag,
} from './git';
import { execCommand } from './exec-command';
import { RepoGitTags } from './repository-git-tags';

vi.mock('./exec-command', () => ({
  execCommand: vi.fn(() =>
    Promise.resolve(`
x5.0.0
release/4.😐2.2
release/4.2.1
release/my-lib-1@v4.2.1
v4.0.1
4.0.0-rc.1+build.1
v4.0.0-beta.1
my-lib-1@v4.0.0-beta.1
my-lib-2v4.0.0-beta.1
my-lib-34.0.0-beta.1
4.0.0-beta.0-my-lib-1
3.0.0-beta.0-alpha
2.0.0-ui-kit
1.0.0-ui
1.0.0
hotfix/api/2506.30.abcdef
release/api/2506.30.abcdef
my-lib-4@1.2.4-beta.1
my-lib-4@1.2.4-alpha.1
my-lib-4@1.2.3
alpha-lib@1.2.4
alpha-lib@1.2.4-beta.1
my-lib-5@1.1.1
my-lib-5@1.1.0-alpha.3
my-lib-5@1.1.0-alpha.2
my-lib-5@1.1.0
my-lib-6@1.0.0-feature-x-develop.1
my-lib-6@1.0.0-develop.0
my-lib-6@0.9.0
lib-only-pre-release@1.2.4-beta.1
lib-only-pre-release@1.2.4-beta.1+build.1
my-group@1.5.0
release/common/iam-client/1.0.0
release/apps/backend/api/2.0.0
gradle/common/lib@1.5.0
`)
  ),
}));

describe('git utils', () => {
  describe('parseConventionalCommitsMessage', () => {
    it.each([
      [
        '✨ (package-a): Add new feature',
        {
          type: '✨',
          scope: 'package-a',
          description: 'Add new feature',
          breaking: false,
        },
      ],
      [
        '2026_A: Task: #1234 - message',
        {
          type: '2026_A',
          scope: '',
          description: 'Task: #1234 - message',
          breaking: false,
        },
      ],
    ])('should parse the configured custom type in "%s"', (message, result) => {
      expect(parseConventionalCommitsMessage(message)).toEqual(result);
    });

    it('should preserve standard scoped and breaking commit syntax', () => {
      expect(
        parseConventionalCommitsMessage('feat(core)!: Add new feature')
      ).toEqual({
        type: 'feat',
        scope: 'core',
        description: 'Add new feature',
        breaking: true,
      });
    });

    it.each([
      [
        'fix(js): type of readJson(): T',
        {
          type: 'fix',
          scope: 'js',
          description: 'type of readJson(): T',
          breaking: false,
        },
      ],
      [
        'feat(core)!: drop foo(): bar',
        {
          type: 'feat',
          scope: 'core',
          description: 'drop foo(): bar',
          breaking: true,
        },
      ],
      [
        'feat(core): support run(x)!: y',
        {
          type: 'feat',
          scope: 'core',
          description: 'support run(x)!: y',
          breaking: false,
        },
      ],
      [
        'docs(nxdev): Revert "docs(nxdev): flavors banner"',
        {
          type: 'docs',
          scope: 'nxdev',
          description: 'Revert "docs(nxdev): flavors banner"',
          breaking: false,
        },
      ],
    ])(
      'should end the scope at the first closing parenthesis in "%s"',
      (message, result) => {
        expect(parseConventionalCommitsMessage(message)).toEqual(result);
      }
    );

    it('should classify a non-conventional message as invalid', () => {
      expect(
        parseConventionalCommitsMessage('This is not a conventional commit')
      ).toEqual({
        type: '__INVALID__',
        scope: '',
        description: 'This is not a conventional commit',
        breaking: false,
      });
    });
  });

  describe('extractReferencesFromCommit', () => {
    it('should include the given short commit hash even if no other references are found', () => {
      const references = extractReferencesFromCommit({
        message: 'test',
        body: '',
        shortHash: 'abc123',
        author: { name: 'Test Author', email: 'test@example.com' },
      });
      expect(references).toMatchInlineSnapshot(`
        [
          {
            "type": "hash",
            "value": "abc123",
          },
        ]
      `);
    });

    it('should match GitHub style issue references', () => {
      const references = extractReferencesFromCommit({
        message: 'This fixed issue #789',
        body: '',
        shortHash: 'abc123',
        author: { name: 'Test Author', email: 'test@example.com' },
      });
      expect(references).toMatchInlineSnapshot(`
        [
          {
            "type": "issue",
            "value": "#789",
          },
          {
            "type": "hash",
            "value": "abc123",
          },
        ]
      `);
    });

    it('should match GitHub style PR references', () => {
      const references = extractReferencesFromCommit({
        message: 'fix: all the things (#20607)',
        body: '',
        shortHash: 'abc123',
        author: { name: 'Test Author', email: 'test@example.com' },
      });
      expect(references).toMatchInlineSnapshot(`
        [
          {
            "type": "pull-request",
            "value": "#20607",
          },
          {
            "type": "hash",
            "value": "abc123",
          },
        ]
      `);
    });

    it('should match GitLab style issue references', () => {
      const references = extractReferencesFromCommit({
        message: "Merge branch 'mr-to-fix-issue' into 'main'",
        body: `fix: this should resolve the gitlab issue

Closes #1`,
        shortHash: 'abc123',
        author: { name: 'Test Author', email: 'test@example.com' },
      });
      expect(references).toMatchInlineSnapshot(`
        [
          {
            "type": "issue",
            "value": "#1",
          },
          {
            "type": "hash",
            "value": "abc123",
          },
        ]
      `);
    });

    it('should match issue references linked via closing keywords in the commit body', () => {
      const references = extractReferencesFromCommit({
        message: 'fix: all the things (#20607)',
        body: `Some description of the change.

Fixes #789
Resolves: #790`,
        shortHash: 'abc123',
        author: { name: 'Test Author', email: 'test@example.com' },
      });
      expect(references).toMatchInlineSnapshot(`
        [
          {
            "type": "pull-request",
            "value": "#20607",
          },
          {
            "type": "issue",
            "value": "#789",
          },
          {
            "type": "issue",
            "value": "#790",
          },
          {
            "type": "hash",
            "value": "abc123",
          },
        ]
      `);
    });

    it('should not match issue numbers mentioned in the commit body without a closing keyword', () => {
      const references = extractReferencesFromCommit({
        message: 'fix: all the things (#20607)',
        body: `This works around web-infra-dev/rspack#2292 and the tsx bug
tracked in [#781](https://github.com/privatenumber/tsx/issues/781).

Similar to the approach taken in #34111.

Fixes #36014`,
        shortHash: 'abc123',
        author: { name: 'Test Author', email: 'test@example.com' },
      });
      expect(references).toMatchInlineSnapshot(`
        [
          {
            "type": "pull-request",
            "value": "#20607",
          },
          {
            "type": "issue",
            "value": "#36014",
          },
          {
            "type": "hash",
            "value": "abc123",
          },
        ]
      `);
    });

    it.each(['my_group/my.project', 'Group/sub.group/project_1'])(
      'should match a GitLab merge request in %s',
      (project) => {
        const references = extractReferencesFromCommit({
          message: "Merge branch 'feature' into 'main'",
          body: `See merge request ${project}!12`,
          shortHash: 'abc123',
          author: { name: 'Test Author', email: 'test@example.com' },
        });
        expect(references).toContainEqual({
          type: 'pull-request',
          value: '!12',
        });
      }
    );

    it('should match GitLab style merge request references', () => {
      const references = extractReferencesFromCommit({
        message: "Merge branch 'mr-to-fix-issue' into 'main'",
        body: `fix: this should resolve the gitlab issue

See merge request nx-release-test/nx-release-test!2`,
        shortHash: 'abc123',
        author: { name: 'Test Author', email: 'test@example.com' },
      });
      expect(references).toMatchInlineSnapshot(`
        [
          {
            "type": "pull-request",
            "value": "!2",
          },
          {
            "type": "hash",
            "value": "abc123",
          },
        ]
      `);
    });
  });

  describe('parseVersionPlanCommit', () => {
    const author = { name: 'Test Author', email: 'test@example.com' };
    const authorsOf = (body: string) =>
      parseVersionPlanCommit({
        message: 'chore: add version plan',
        body,
        shortHash: 'abc123',
        author,
      }).authors;

    it('should read co-authors from Co-authored-by trailers', () => {
      expect(
        authorsOf(`Some description

Co-authored-by: John Doe <john@example.com>
co-authored-by:Jane Doe<jane@example.com>
  CO-AUTHORED-BY:   Indented Person   < indented@example.com >
Co-authored-by: <missing-name@example.com>
Co-authored-by: No Email
Co-authored-by: Jim <Jimbo> Doe <jim@example.com>`)
      ).toEqual([
        author,
        { name: 'John Doe', email: 'john@example.com' },
        { name: 'Jane Doe', email: 'jane@example.com' },
        { name: 'Indented Person', email: 'indented@example.com' },
        { name: '', email: 'missing-name@example.com' },
        { name: 'Jim <Jimbo> Doe', email: 'jim@example.com' },
      ]);
    });

    it('should parse long malformed Co-authored-by trailers in linear time', () => {
      const n = 200_000;
      const start = performance.now();
      const authors = authorsOf(
        [
          `Co-authored-by: ${'<'.repeat(n)}`,
          `Co-authored-by:${' '.repeat(n)}x`,
          `Co-authored-by: ${'a'.repeat(n)}`,
          'co-authored-by:'.repeat(n / 10),
          `Co-authored-by: ${'<\r'.repeat(n / 2)}`,
          `Co-authored-by: ${'<\u2028'.repeat(n / 2)}`,
          'Co-authored-by: John Doe <john@example.com>',
        ].join('\n')
      );
      expect(performance.now() - start).toBeLessThan(1000);
      expect(authors).toEqual([
        author,
        { name: 'John Doe', email: 'john@example.com' },
      ]);
    });
  });

  describe('parseGitCommit', () => {
    it.each([
      ['BREAKING CHANGE: the old api is gone', true],
      ['BREAKING-CHANGE: the old api is gone', true],
      ['Refs: #123', false],
    ])('should read the footer "%s" as breaking: %s', (footer, isBreaking) => {
      const commit = parseGitCommit({
        message: 'feat(lib): drop the old api',
        body: `Some context.\n\n${footer}\n"\n\nM\tlibs/lib/src/index.ts\n`,
        shortHash: 'abc123',
        author: { name: 'Test Author', email: 'test@example.com' },
      });
      expect(commit?.isBreaking).toBe(isBreaking);
    });
  });

  describe('getLatestGitTagForPattern', () => {
    // Create a mock resolveTags function that uses the mocked execCommand
    const mockRepoGitTags = RepoGitTags.create();
    const mockResolveTags = mockRepoGitTags.resolveTags.bind(mockRepoGitTags);

    afterEach(() => {
      vi.clearAllMocks();
    });

    describe('when releaseTag.strictPreid is false', () => {
      const releaseTagPatternTestCases = [
        {
          pattern: 'v{version}',
          projectName: 'my-lib-1',
          expectedTag: 'v4.0.1',
          expectedVersion: '4.0.1',
          requireSemver: true,
        },
        {
          pattern: 'x{version}',
          projectName: 'my-lib-1',
          expectedTag: 'x5.0.0',
          expectedVersion: '5.0.0',
          requireSemver: true,
        },
        {
          pattern: 'release/{version}',
          projectName: 'my-lib-1',
          expectedTag: 'release/4.2.1',
          expectedVersion: '4.2.1',
          requireSemver: true,
        },
        {
          pattern: 'release/{projectName}@v{version}',
          projectName: 'my-lib-1',
          expectedTag: 'release/my-lib-1@v4.2.1',
          expectedVersion: '4.2.1',
          requireSemver: true,
        },
        {
          pattern: '{version}',
          projectName: 'my-lib-1',
          expectedTag: '4.0.0-rc.1+build.1',
          expectedVersion: '4.0.0-rc.1+build.1',
          requireSemver: true,
        },
        {
          pattern: '{projectName}@v{version}',
          projectName: 'my-lib-1',
          expectedTag: 'my-lib-1@v4.0.0-beta.1',
          expectedVersion: '4.0.0-beta.1',
          requireSemver: true,
        },
        {
          pattern: '{projectName}v{version}',
          projectName: 'my-lib-2',
          expectedTag: 'my-lib-2v4.0.0-beta.1',
          expectedVersion: '4.0.0-beta.1',
          requireSemver: true,
        },
        {
          pattern: '{projectName}{version}',
          projectName: 'my-lib-3',
          expectedTag: 'my-lib-34.0.0-beta.1',
          expectedVersion: '4.0.0-beta.1',
          requireSemver: true,
        },
        {
          pattern: '{version}-{projectName}',
          projectName: 'my-lib-1',
          expectedTag: '4.0.0-beta.0-my-lib-1',
          expectedVersion: '4.0.0-beta.0',
          requireSemver: true,
        },
        {
          pattern: '{version}-{projectName}',
          projectName: 'alpha',
          expectedTag: '3.0.0-beta.0-alpha',
          expectedVersion: '3.0.0-beta.0',
          requireSemver: true,
        },
        {
          // the newer 2.0.0-ui-kit belongs to another project
          pattern: '{version}-{projectName}',
          projectName: 'ui',
          expectedTag: '1.0.0-ui',
          expectedVersion: '1.0.0',
          requireSemver: true,
        },
        {
          pattern: 'hotfix/{projectName}/{version}',
          projectName: 'api',
          expectedTag: 'hotfix/api/2506.30.abcdef',
          expectedVersion: '2506.30.abcdef',
          requireSemver: false,
        },
        {
          pattern: 'release/{projectName}/{version}',
          projectName: 'api',
          expectedTag: 'release/api/2506.30.abcdef',
          expectedVersion: '2506.30.abcdef',
          requireSemver: false,
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'my-lib-4',
          expectedTag: 'my-lib-4@1.2.4-beta.1',
          expectedVersion: '1.2.4-beta.1',
          preid: 'beta',
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'my-lib-4',
          expectedTag: 'my-lib-4@1.2.4-beta.1',
          expectedVersion: '1.2.4-beta.1',
          preid: 'alpha',
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'alpha-lib',
          expectedTag: 'alpha-lib@1.2.4',
          expectedVersion: '1.2.4',
          preid: 'alpha',
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'alpha-lib',
          expectedTag: 'alpha-lib@1.2.4',
          expectedVersion: '1.2.4',
          preid: 'beta',
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'my-lib-4',
          expectedTag: 'my-lib-4@1.2.4-beta.1',
          expectedVersion: '1.2.4-beta.1',
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'lib-no-tags',
          expectedTag: undefined,
          expectedVersion: undefined,
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'lib-only-pre-release',
          expectedTag: 'lib-only-pre-release@1.2.4-beta.1',
          expectedVersion: '1.2.4-beta.1',
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'lib-only-pre-release',
          expectedTag: 'lib-only-pre-release@1.2.4-beta.1',
          expectedVersion: '1.2.4-beta.1',
          preid: 'beta',
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'lib-only-pre-release',
          expectedTag: 'lib-only-pre-release@1.2.4-beta.1',
          expectedVersion: '1.2.4-beta.1',
          preid: 'alpha',
        },
        {
          pattern: '{releaseGroupName}@{version}',
          releaseGroupName: 'my-group',
          projectName: 'my-project',
          expectedTag: 'my-group@1.5.0',
          expectedVersion: '1.5.0',
          requireSemver: true,
        },
        // Gradle-style project names (sanitized before being passed to this function)
        // The caller (e.g., release-graph.ts) is responsible for sanitizing project names
        {
          pattern: 'release/{projectName}/{version}',
          projectName: sanitizeProjectNameForGitTag(':common:iam-client'), // Sanitized from Gradle-style
          expectedTag: 'release/common/iam-client/1.0.0',
          expectedVersion: '1.0.0',
          requireSemver: true,
        },
        {
          pattern: 'release/{projectName}/{version}',
          projectName: sanitizeProjectNameForGitTag(':apps:backend:api'), // Sanitized from nested Gradle module
          expectedTag: 'release/apps/backend/api/2.0.0',
          expectedVersion: '2.0.0',
          requireSemver: true,
        },
        {
          pattern: 'gradle/{projectName}@{version}',
          projectName: sanitizeProjectNameForGitTag(':common:lib'), // Sanitized
          expectedTag: 'gradle/common/lib@1.5.0',
          expectedVersion: '1.5.0',
          requireSemver: true,
        },
      ];

      it.each(releaseTagPatternTestCases)(
        'should return tag $expectedTag for pattern $pattern and preid $preid',
        async ({
          pattern,
          projectName,
          releaseGroupName,
          expectedTag,
          expectedVersion,
          requireSemver,
          preid,
        }) => {
          const result = await getLatestGitTagForPattern(
            pattern,
            {
              projectName,
              releaseGroupName,
            },
            mockResolveTags,
            {
              requireSemver,
              preid: preid,
              strictPreid: false,
            }
          );

          expect(result?.tag).toEqual(expectedTag);
          expect(result?.extractedVersion).toEqual(expectedVersion);
        }
      );
    });

    describe('when releaseTag.strictPreid is true', () => {
      const releaseTagPatternTestCases = [
        {
          pattern: '{projectName}@{version}',
          projectName: 'my-lib-4',
          expectedTag: 'my-lib-4@1.2.4-beta.1',
          expectedVersion: '1.2.4-beta.1',
          preid: 'beta',
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'my-lib-4',
          expectedTag: 'my-lib-4@1.2.4-alpha.1',
          expectedVersion: '1.2.4-alpha.1',
          preid: 'alpha',
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'alpha-lib',
          expectedTag: 'alpha-lib@1.2.4',
          expectedVersion: '1.2.4',
          preid: 'alpha',
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'alpha-lib',
          // Alpha lib has a stable 1.2.4 release, so this should be returned regardless of preid
          expectedTag: 'alpha-lib@1.2.4',
          expectedVersion: '1.2.4',
          preid: 'beta',
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'my-lib-4',
          expectedTag: 'my-lib-4@1.2.3',
          expectedVersion: '1.2.3',
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'lib-no-tags',
          expectedTag: undefined,
          expectedVersion: undefined,
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'lib-only-pre-release',
          expectedTag: undefined,
          expectedVersion: undefined,
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'lib-only-pre-release',
          expectedTag: 'lib-only-pre-release@1.2.4-beta.1',
          expectedVersion: '1.2.4-beta.1',
          preid: 'beta',
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'lib-only-pre-release',
          expectedTag: undefined,
          expectedVersion: undefined,
          preid: 'alpha',
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'my-lib-5',
          expectedTag: 'my-lib-5@1.1.1',
          expectedVersion: '1.1.1',
          preid: 'alpha',
        },
        {
          pattern: '{projectName}@{version}',
          projectName: 'my-lib-6',
          expectedTag: 'my-lib-6@1.0.0-develop.0',
          expectedVersion: '1.0.0-develop.0',
          preid: 'develop',
        },
      ];

      it.each(releaseTagPatternTestCases)(
        'should return tag $expectedTag for pattern $pattern and preid $preid',
        async ({
          pattern,
          projectName,
          expectedTag,
          expectedVersion,
          preid,
        }) => {
          const result = await getLatestGitTagForPattern(
            pattern,
            {
              projectName,
            },
            mockResolveTags,
            {
              preid: preid,
              requireSemver: true,
              strictPreid: true,
            }
          );

          expect(result?.tag).toEqual(expectedTag);
          expect(result?.extractedVersion).toEqual(expectedVersion);
        }
      );
    });

    it('should return null if execCommand throws an error', async () => {
      // should return null if execCommand throws an error
      (
        (await import('./exec-command')).execCommand as Mock
      ).mockImplementationOnce(() => {
        throw new Error('error');
      });
      const result = await getLatestGitTagForPattern(
        '#{version}',
        {
          projectName: 'my-lib-1',
        },
        mockResolveTags,
        {
          requireSemver: true,
          strictPreid: false,
        }
      );
      expect(result).toEqual(null);
    });

    it('should return null if no tags match the pattern', async () => {
      const result = await getLatestGitTagForPattern(
        '#{version}',
        {
          projectName: 'my-lib-1',
        },
        mockResolveTags,
        {
          requireSemver: true,
          strictPreid: false,
        }
      );

      expect(result).toEqual(null);
    });

    it('should throw when the pattern reads an environment variable', async () => {
      await expect(
        getLatestGitTagForPattern(
          'v{version}-{env.CHANNEL}',
          {},
          mockResolveTags,
          {
            requireSemver: true,
            strictPreid: false,
          }
        )
      ).rejects.toThrow(
        "Release configuration 'v{version}-{env.CHANNEL}' is invalid. It can't read environment variables"
      );
    });
  });

  describe('sanitizeProjectNameForGitTag', () => {
    it('should replace colons with slashes for Gradle-style module paths', () => {
      expect(
        sanitizeProjectNameForGitTag(':common:iam-enterprise-directory-client')
      ).toBe('common/iam-enterprise-directory-client');
    });

    it('should handle leading colon (Gradle root module indicator)', () => {
      expect(sanitizeProjectNameForGitTag(':my-module')).toBe('my-module');
    });

    it('should handle multiple consecutive colons', () => {
      expect(sanitizeProjectNameForGitTag('a::b:::c')).toBe('a/b/c');
    });

    it('should replace space with hyphen', () => {
      expect(sanitizeProjectNameForGitTag('my project')).toBe('my-project');
    });

    it('should replace tilde with hyphen', () => {
      expect(sanitizeProjectNameForGitTag('my~project')).toBe('my-project');
    });

    it('should replace caret with hyphen', () => {
      expect(sanitizeProjectNameForGitTag('my^project')).toBe('my-project');
    });

    it('should replace question mark with hyphen', () => {
      expect(sanitizeProjectNameForGitTag('my?project')).toBe('my-project');
    });

    it('should replace asterisk with hyphen', () => {
      expect(sanitizeProjectNameForGitTag('my*project')).toBe('my-project');
    });

    it('should replace left bracket with hyphen', () => {
      expect(sanitizeProjectNameForGitTag('my[project')).toBe('my-project');
    });

    it('should replace backslash with hyphen', () => {
      expect(sanitizeProjectNameForGitTag('my\\project')).toBe('my-project');
    });

    it('should collapse consecutive dots', () => {
      expect(sanitizeProjectNameForGitTag('my..project')).toBe('my.project');
    });

    it('should pass through valid project names unchanged', () => {
      expect(sanitizeProjectNameForGitTag('my-valid-project')).toBe(
        'my-valid-project'
      );
      expect(sanitizeProjectNameForGitTag('my_valid_project')).toBe(
        'my_valid_project'
      );
      expect(sanitizeProjectNameForGitTag('my.valid.project')).toBe(
        'my.valid.project'
      );
    });

    it('should handle complex Gradle multi-module names', () => {
      expect(sanitizeProjectNameForGitTag(':apps:backend:api-service')).toBe(
        'apps/backend/api-service'
      );
    });
  });

  describe('gitPush', () => {
    const gitRemote =
      'https://x-access-token:s3cr3t-token@github.com/nrwl/nx.git';

    beforeEach(() => {
      (execCommand as Mock).mockReset();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('should redact remote URL credentials in the verbose command echo', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await gitPush({ gitRemote, dryRun: true, verbose: true });

      const printed = logSpy.mock.calls.flat().join('\n');
      expect(printed).toContain(
        'git push --follow-tags --no-verify --atomic https://***@github.com/nrwl/nx.git'
      );
      expect(printed).not.toContain('s3cr3t-token');
    });

    it('should redact remote URL credentials in a push error', async () => {
      (execCommand as Mock).mockImplementationOnce(() =>
        Promise.reject(
          `fatal: The current branch main has no upstream branch.\n    git push --set-upstream ${gitRemote} main\n`
        )
      );

      const error = await gitPush({ gitRemote }).catch((e) => e);

      expect(error.message).toContain(
        'git push --set-upstream https://***@github.com/nrwl/nx.git main'
      );
      expect(error.message).not.toContain('s3cr3t-token');
    });
  });
});
