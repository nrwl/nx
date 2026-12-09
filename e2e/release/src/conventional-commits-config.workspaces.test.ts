import { NxJsonConfiguration } from '@nx/devkit/workspace';
import {
  normalizePerformanceReport,
  cleanupProject,
  detectPackageManager,
  getPackageManagerCommand,
  newProject,
  readFile,
  runCLI,
  runCommandAsync,
  uniq,
  updateJson,
} from '@nx/e2e-utils';
import {
  setupWorkspaces,
  type GitBaseline,
  recordGitBaseline,
  restoreGitBaseline,
} from './utils';

expect.addSnapshotSerializer({
  serialize(str: string) {
    return (
      normalizePerformanceReport(str)
        // Remove all output unique to specific projects to ensure deterministic snapshots
        .replaceAll(/my-pkg-\d+/g, '{project-name}')
        .replaceAll(
          /integrity:\s*.*/g,
          'integrity: XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX'
        )
        .replaceAll(/\b[0-9a-f]{40}\b/g, '{SHASUM}')
        .replaceAll(/\d*B  index\.js/g, 'XXB  index.js')
        .replaceAll(/\d*B  project\.json/g, 'XXB  project.json')
        .replaceAll(/\d*B package\.json/g, 'XXXB package.json')
        .replaceAll(/size:\s*\d*\s?B/g, 'size: XXXB')
        .replaceAll(/\d*\.\d*\s?kB/g, 'XXX.XXX kb')
        .replaceAll(/\b[a-fA-F0-9]{7}\b/g, '{COMMIT_SHA}')
        .replaceAll(/Test @[\w\d]+/g, 'Test @{COMMIT_AUTHOR}')
        // Normalize the version title date.
        .replaceAll(/\(\d{4}-\d{2}-\d{2}\)/g, '(YYYY-MM-DD)')
        // We trim each line to reduce the chances of snapshot flakiness
        .split('\n')
        .map((r) => r.trim())
        .join('\n')
    );
  },
  test(val: string) {
    return val != null && typeof val === 'string';
  },
});

describe('nx release conventional commits config', () => {
  let pkg1: string;
  let pkg2: string;
  let pkg3: string;
  let pkg4: string;
  let pkg5: string;
  let pkg6: string;
  let baseline: GitBaseline;

  beforeAll(async () => {
    newProject({
      packages: ['@nx/js'],
    });

    pkg1 = uniq('my-pkg-1');
    runCLI(`generate @nx/workspace:npm-package ${pkg1}`);

    pkg2 = uniq('my-pkg-2');
    runCLI(`generate @nx/workspace:npm-package ${pkg2}`);

    pkg3 = uniq('my-pkg-3');
    runCLI(`generate @nx/workspace:npm-package ${pkg3}`);

    pkg4 = uniq('my-pkg-4');
    runCLI(`generate @nx/workspace:npm-package ${pkg4}`);

    pkg5 = uniq('my-pkg-5');
    runCLI(`generate @nx/workspace:npm-package ${pkg5}`);

    pkg6 = uniq('my-pkg-6');
    runCLI(`generate @nx/workspace:npm-package ${pkg6}`);

    // Update pkg2 to depend on pkg1
    updateJson(`${pkg2}/package.json`, (json) => {
      json.dependencies ??= {};
      json.dependencies[`@proj/${pkg1}`] = '0.0.0';
      return json;
    });

    // no git config so that the test ensures git operations happen by default
    updateJson<NxJsonConfiguration>('nx.json', (nxJson) => {
      nxJson.release = {
        projectsRelationship: 'independent',
      };
      return nxJson;
    });

    setupWorkspaces(detectPackageManager(), pkg1, pkg2, pkg3, pkg4, pkg5, pkg6);
    const pmc = getPackageManagerCommand();
    await runCommandAsync(pmc.install);

    await runCommandAsync(`git add .`);
    await runCommandAsync(`git commit -m "chore: initial commit"`);
    await runCommandAsync(`git tag -a ${pkg1}@0.0.1 -m "${pkg1}@0.0.1"`);
    await runCommandAsync(`git tag -a ${pkg2}@0.0.1 -m "${pkg2}@0.0.1"`);
    await runCommandAsync(`git tag -a ${pkg3}@0.0.1 -m "${pkg3}@0.0.1"`);
    await runCommandAsync(`git tag -a ${pkg4}@0.0.1 -m "${pkg4}@0.0.1"`);
    await runCommandAsync(`git tag -a ${pkg5}@0.0.1 -m "${pkg5}@0.0.1"`);
    await runCommandAsync(`git tag -a ${pkg6}@0.0.1 -m "${pkg6}@0.0.1"`);
    baseline = recordGitBaseline();
  }, 180_000);

  beforeEach(() => restoreGitBaseline(baseline));

  afterAll(() => cleanupProject());

  it('should respect custom conventional commits configuration', async () => {
    updateJson<NxJsonConfiguration>('nx.json', (json) => {
      json.release = {
        ...json.release,
        version: {
          conventionalCommits: true,
          adjustSemverBumpsForZeroMajorVersion: false,
        },
        changelog: {
          projectChangelogs: {
            renderOptions: {
              authors: false, // do not show authors in the e2e snapshots
            },
          },
        },
        conventionalCommits: {
          types: {
            fix: false,
            docs: {
              semverBump: 'patch',
              // no hidden property set, but the user has explicitly overridden the `docs` type, so we assume they want it to appear
              changelog: {
                title: 'Custom Docs Header',
              },
            },
            customType: {
              semverBump: 'minor',
              changelog: {
                title: 'Custom Type',
              },
            },
            // unspecified semverBump will default to "patch"
            chore: {
              // "changelog.hidden" defaults to true, but setting changelog: false
              // is a shortcut for setting "changelog.hidden" to false.
              changelog: false,
            },
            perf: {},
            // true should be the same as specifying {}
            refactor: true,
            build: {
              semverBump: 'none',
              // true should be the same as specifying {}
              changelog: true,
            },
          },
        },
      };
      return json;
    });

    // update my-pkg-1 with a fix commit
    updateJson(`${pkg1}/package.json`, (json) => ({
      ...json,
      license: 'MIT',
    }));
    await runCommandAsync(`git add ${pkg1}/package.json`);
    await runCommandAsync(`git commit -m "fix: this is a fix"`);

    updateJson(`${pkg6}/package.json`, (json) => ({
      ...json,
      license: 'MIT',
    }));
    await runCommandAsync(`git add ${pkg6}/package.json`);
    await runCommandAsync(`git commit -m "build: this is a build"`);

    const versionResultNoChanges = runCLI(`release version -d`);

    expect(versionResultNoChanges).toContain(
      `${pkg1} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultNoChanges).toContain(
      `${pkg2} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultNoChanges).toContain(
      `${pkg3} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultNoChanges).toContain(
      `${pkg4} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultNoChanges).toContain(
      `${pkg5} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultNoChanges).toContain(
      `${pkg6} 🚫 No changes were detected using git history and the conventional commits standard`
    );

    // Do an invalid conventional commit to ensure that it is not included in the changelog
    updateJson(`${pkg6}/package.json`, (json) => ({
      ...json,
      license: 'ISC',
    }));
    await runCommandAsync(`git add ${pkg6}/package.json`);
    await runCommandAsync(`git commit -m "This is not a conventional commit"`);

    const versionResultInvalidConventionalCommit = runCLI(`release version -d`);

    expect(versionResultInvalidConventionalCommit).toContain(
      `${pkg1} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultInvalidConventionalCommit).toContain(
      `${pkg2} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultInvalidConventionalCommit).toContain(
      `${pkg3} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultInvalidConventionalCommit).toContain(
      `${pkg4} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultInvalidConventionalCommit).toContain(
      `${pkg5} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultInvalidConventionalCommit).toContain(
      `${pkg6} 🚫 No changes were detected using git history and the conventional commits standard`
    );

    // update my-pkg-3 with a fix commit
    updateJson(`${pkg3}/package.json`, (json) => ({
      ...json,
      license: 'MIT',
    }));
    await runCommandAsync(`git add ${pkg3}/package.json`);
    await runCommandAsync(`git commit -m "docs: this is a doc"`);

    const versionResultDocsChanges = runCLI(`release version -d`);

    expect(versionResultDocsChanges).toContain(
      `${pkg1} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultDocsChanges).toContain(
      `${pkg2} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultDocsChanges).toContain(
      `${pkg3} ✍️  New version 0.0.2 written to manifest: ${pkg3}/package.json`
    );
    expect(versionResultDocsChanges).toContain(
      `${pkg4} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultDocsChanges).toContain(
      `${pkg5} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultDocsChanges).toContain(
      `${pkg6} 🚫 No changes were detected using git history and the conventional commits standard`
    );

    // update my-pkg-2 with a fix commit
    updateJson(`${pkg2}/package.json`, (json) => ({
      ...json,
      license: 'MIT',
    }));
    await runCommandAsync(`git add ${pkg2}/package.json`);
    await runCommandAsync(
      `git commit -m "customType(${pkg2}): this is a custom type"`
    );

    const versionResultCustomTypeChanges = runCLI(`release version -d`);
    expect(versionResultCustomTypeChanges).toContain(
      `${pkg1} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultCustomTypeChanges).toContain(
      `${pkg2} ✍️  New version 0.1.0 written to manifest: ${pkg2}/package.json`
    );
    expect(versionResultCustomTypeChanges).toContain(
      `${pkg3} ✍️  New version 0.0.2 written to manifest: ${pkg3}/package.json`
    );
    expect(versionResultCustomTypeChanges).toContain(
      `${pkg4} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultCustomTypeChanges).toContain(
      `${pkg5} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultCustomTypeChanges).toContain(
      `${pkg6} 🚫 No changes were detected using git history and the conventional commits standard`
    );

    updateJson(`${pkg1}/package.json`, (json) => ({
      ...json,
      license: 'UNLICENSED',
    }));
    await runCommandAsync(`git add ${pkg1}/package.json`);
    await runCommandAsync(
      `git commit -m "customType(${pkg1})!: this is a breaking change"`
    );

    const versionResultCustomTypeBreakingChanges = runCLI(`release version -d`);
    expect(versionResultCustomTypeBreakingChanges).toContain(
      `${pkg1} ✍️  New version 1.0.0 written to manifest: ${pkg1}/package.json`
    );
    expect(versionResultCustomTypeBreakingChanges).toContain(
      `${pkg2} ✍️  New version 0.1.0 written to manifest: ${pkg2}/package.json`
    );
    expect(versionResultCustomTypeBreakingChanges).toContain(
      `${pkg3} ✍️  New version 0.0.2 written to manifest: ${pkg3}/package.json`
    );
    expect(versionResultCustomTypeBreakingChanges).toContain(
      `${pkg4} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultCustomTypeBreakingChanges).toContain(
      `${pkg5} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultCustomTypeBreakingChanges).toContain(
      `${pkg6} 🚫 No changes were detected using git history and the conventional commits standard`
    );

    updateJson(`${pkg4}/package.json`, (json) => ({
      ...json,
      license: 'MIT',
    }));
    await runCommandAsync(`git add ${pkg4}/package.json`);
    await runCommandAsync(`git commit -m "chore: this is a chore"`);

    const versionResultChoreChanges = runCLI(`release version -d`);
    expect(versionResultChoreChanges).toContain(
      `${pkg1} ✍️  New version 1.0.0 written to manifest: ${pkg1}/package.json`
    );
    expect(versionResultChoreChanges).toContain(
      `${pkg2} ✍️  New version 0.1.0 written to manifest: ${pkg2}/package.json`
    );
    expect(versionResultChoreChanges).toContain(
      `${pkg3} ✍️  New version 0.0.2 written to manifest: ${pkg3}/package.json`
    );
    expect(versionResultChoreChanges).toContain(
      `${pkg4} ✍️  New version 0.0.2 written to manifest: ${pkg4}/package.json`
    );
    expect(versionResultChoreChanges).toContain(
      `${pkg5} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultChoreChanges).toContain(
      `${pkg6} 🚫 No changes were detected using git history and the conventional commits standard`
    );

    updateJson(`${pkg5}/package.json`, (json) => ({
      ...json,
      license: 'MIT',
    }));
    await runCommandAsync(`git add ${pkg5}/package.json`);
    await runCommandAsync(
      `git commit -m "perf: this is a performance improvement"`
    );

    const versionResultPerfChanges = runCLI(`release version -d`);
    expect(versionResultPerfChanges).toContain(
      `${pkg1} ✍️  New version 1.0.0 written to manifest: ${pkg1}/package.json`
    );
    expect(versionResultPerfChanges).toContain(
      `${pkg2} ✍️  New version 0.1.0 written to manifest: ${pkg2}/package.json`
    );
    expect(versionResultPerfChanges).toContain(
      `${pkg3} ✍️  New version 0.0.2 written to manifest: ${pkg3}/package.json`
    );
    expect(versionResultPerfChanges).toContain(
      `${pkg4} ✍️  New version 0.0.2 written to manifest: ${pkg4}/package.json`
    );
    expect(versionResultPerfChanges).toContain(
      `${pkg5} ✍️  New version 0.0.2 written to manifest: ${pkg5}/package.json`
    );
    expect(versionResultPerfChanges).toContain(
      `${pkg6} 🚫 No changes were detected using git history and the conventional commits standard`
    );

    updateJson(`${pkg6}/package.json`, (json) => ({
      ...json,
      license: 'GNU GPLv3',
    }));
    await runCommandAsync(`git add ${pkg6}/package.json`);
    await runCommandAsync(`git commit -m "refactor: this is refactor"`);

    const versionResultRefactorChanges = runCLI(`release version -d`);
    expect(versionResultRefactorChanges).toContain(
      `${pkg1} ✍️  New version 1.0.0 written to manifest: ${pkg1}/package.json`
    );
    expect(versionResultRefactorChanges).toContain(
      `${pkg2} ✍️  New version 0.1.0 written to manifest: ${pkg2}/package.json`
    );
    expect(versionResultRefactorChanges).toContain(
      `${pkg3} ✍️  New version 0.0.2 written to manifest: ${pkg3}/package.json`
    );
    expect(versionResultRefactorChanges).toContain(
      `${pkg4} ✍️  New version 0.0.2 written to manifest: ${pkg4}/package.json`
    );
    expect(versionResultRefactorChanges).toContain(
      `${pkg5} ✍️  New version 0.0.2 written to manifest: ${pkg5}/package.json`
    );
    expect(versionResultRefactorChanges).toContain(
      `${pkg6} ✍️  New version 0.0.2 written to manifest: ${pkg6}/package.json`
    );

    // Normally, users would use `nx release` or the programmatic api to ensure that
    // changelogs are generated for the above version bumps, but for the sake of this
    // test, we just want to ensure that each commit is included/excluded as expected.
    // Therefore, any version number will work - in this case it's 1.0.0.
    runCLI(`release changelog 1.0.0`);

    const pkg1Changelog = readFile(`${pkg1}/CHANGELOG.md`);
    expect(pkg1Changelog).toMatchInlineSnapshot(`
      # 1.0.0 (YYYY-MM-DD)

      ### Custom Type

      - ⚠️  **{project-name}:** this is a breaking change

      ### ⚠️  Breaking Changes

      - **{project-name}:** this is a breaking change
    `);

    const pkg2Changelog = readFile(`${pkg2}/CHANGELOG.md`);
    expect(pkg2Changelog).toMatchInlineSnapshot(`
      # 1.0.0 (YYYY-MM-DD)

      ### Custom Type

      - **{project-name}:** this is a custom type
    `);

    const pkg3Changelog = readFile(`${pkg3}/CHANGELOG.md`);
    expect(pkg3Changelog).toMatchInlineSnapshot(`
      # 1.0.0 (YYYY-MM-DD)

      ### Custom Docs Header

      - this is a doc
    `);

    // NOTE: pkg4 should not have changes here, since its only commit is a chore.
    // Chore commits are hidden from changelogs in the above config via `changelog: false`.
    const pkg4Changelog = readFile(`${pkg4}/CHANGELOG.md`);
    expect(pkg4Changelog).toMatchInlineSnapshot(`
      # 1.0.0 (YYYY-MM-DD)

      This was a version bump only for {project-name} to align it with other projects, there were no code changes.
    `);

    const pkg5Changelog = readFile(`${pkg5}/CHANGELOG.md`);
    expect(pkg5Changelog).toMatchInlineSnapshot(`
      # 1.0.0 (YYYY-MM-DD)

      ### 🔥 Performance

      - this is a performance improvement
    `);

    const pkg6Changelog = readFile(`${pkg6}/CHANGELOG.md`);
    expect(pkg6Changelog).toMatchInlineSnapshot(`
      # 1.0.0 (YYYY-MM-DD)

      ### 💅 Refactors

      - this is refactor

      ### 📦 Build

      - this is a build
    `);
  });

  it('should allow invalid commits with custom conventional commits configuration', async () => {
    updateJson<NxJsonConfiguration>('nx.json', (json) => {
      json.release = {
        ...json.release,
        version: {
          conventionalCommits: true,
          adjustSemverBumpsForZeroMajorVersion: false,
        },
        changelog: {
          projectChangelogs: {
            renderOptions: {
              authors: false, // do not show authors in the e2e snapshots
            },
          },
        },
        conventionalCommits: {
          types: {
            __INVALID__: {
              semverBump: 'patch',
              changelog: {
                title: 'Uncategorised changes',
              },
            },
          },
        },
      };
      return json;
    });

    // The invalid conventional commit should result in a patch bump
    updateJson(`${pkg1}/package.json`, (json) => ({
      ...json,
      license: 'Apache',
    }));
    await runCommandAsync(`git add ${pkg1}/package.json`);
    await runCommandAsync(
      `git commit -m "This is an invalid conventional commit"`
    );

    const versionResultInvalidConventionalCommit = runCLI(`release version -d`);

    expect(versionResultInvalidConventionalCommit).toContain(
      `${pkg1} ✍️  New version 0.0.2 written to manifest: ${pkg1}/package.json`
    );
    expect(versionResultInvalidConventionalCommit).toContain(
      `${pkg2} ✍️  New version 0.0.2 written to manifest: ${pkg2}/package.json`
    );
    expect(versionResultInvalidConventionalCommit).toContain(
      `${pkg3} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultInvalidConventionalCommit).toContain(
      `${pkg4} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultInvalidConventionalCommit).toContain(
      `${pkg5} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultInvalidConventionalCommit).toContain(
      `${pkg6} 🚫 No changes were detected using git history and the conventional commits standard`
    );

    // update my-pkg-1 with a feature commit
    updateJson(`${pkg1}/package.json`, (json) => ({
      ...json,
      license: 'MIT',
    }));
    await runCommandAsync(`git add ${pkg1}/package.json`);
    await runCommandAsync(`git commit -m "feat: This is a feature"`);

    const versionResultFixCommit = runCLI(`release version -d`);

    expect(versionResultFixCommit).toContain(
      `${pkg1} ✍️  New version 0.1.0 written to manifest: ${pkg1}/package.json`
    );
    expect(versionResultFixCommit).toContain(
      `${pkg2} ✍️  New version 0.0.2 written to manifest: ${pkg2}/package.json`
    );
    expect(versionResultFixCommit).toContain(
      `${pkg3} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultFixCommit).toContain(
      `${pkg4} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultFixCommit).toContain(
      `${pkg5} 🚫 No changes were detected using git history and the conventional commits standard`
    );
    expect(versionResultFixCommit).toContain(
      `${pkg6} 🚫 No changes were detected using git history and the conventional commits standard`
    );

    // Normally, users would use `nx release` or the programmatic api to ensure that
    // changelogs are generated for the above version bumps, but for the sake of this
    // test, we just want to ensure that each commit is included/excluded as expected.
    // Therefore, any version number will work - in this case it's 1.0.0.
    runCLI(`release changelog 1.0.0`);

    const pkg1Changelog = readFile(`${pkg1}/CHANGELOG.md`);
    expect(pkg1Changelog).toMatchInlineSnapshot(`
      # 1.0.0 (YYYY-MM-DD)

      ### 🚀 Features

      - This is a feature

      ### Uncategorised changes

      - This is an invalid conventional commit
    `);

    const pkg2Changelog = readFile(`${pkg2}/CHANGELOG.md`);
    expect(pkg2Changelog).toMatchInlineSnapshot(`
      # 1.0.0 (YYYY-MM-DD)

      This was a version bump only for {project-name} to align it with other projects, there were no code changes.
    `);

    const pkg3Changelog = readFile(`${pkg3}/CHANGELOG.md`);
    expect(pkg3Changelog).toMatchInlineSnapshot(`
      # 1.0.0 (YYYY-MM-DD)

      This was a version bump only for {project-name} to align it with other projects, there were no code changes.
    `);

    const pkg4Changelog = readFile(`${pkg4}/CHANGELOG.md`);
    expect(pkg4Changelog).toMatchInlineSnapshot(`
      # 1.0.0 (YYYY-MM-DD)

      This was a version bump only for {project-name} to align it with other projects, there were no code changes.
    `);

    const pkg5Changelog = readFile(`${pkg5}/CHANGELOG.md`);
    expect(pkg5Changelog).toMatchInlineSnapshot(`
      # 1.0.0 (YYYY-MM-DD)

      This was a version bump only for {project-name} to align it with other projects, there were no code changes.
    `);

    const pkg6Changelog = readFile(`${pkg6}/CHANGELOG.md`);
    expect(pkg6Changelog).toMatchInlineSnapshot(`
      # 1.0.0 (YYYY-MM-DD)

      This was a version bump only for {project-name} to align it with other projects, there were no code changes.
    `);
  });
});
