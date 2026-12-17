# Turn on the Cypress binary install when it is safe

## Overview

`@nx/cypress/plugin` can infer a `cypress-install` task on the workspace root. The task runs `cypress install` from the workspace root, and the Cypress targets the plugin infers depend on it. The generator step of this migration turned the task off: it wrote `"installBinary": false` into the plugin entries that didn't configure the option.

Find out how this workspace installs the Cypress binary today. Turn the task on only when it would install the same binary in the same place. Leaving it off is a correct result. When a check fails, or you can't tell, keep `false` and report the reason.

Edit only `installBinary` in `nx.json`, in the entries the advisory context lists. Don't edit CI configuration, scripts, Dockerfiles, Cypress configs, environment files or dependencies. Don't run `cypress install`, the `cypress-install` task or the tests.

Run `nx` through the workspace's package manager, such as `pnpm exec nx` or `npx nx`.

## Before you start

1. Confirm that `nx.json` still has `"installBinary": false` in the entries the advisory context lists. Otherwise, make no changes and stop.
2. Save the project graph to a folder outside the workspace. If the graph doesn't build, make no changes and stop.

   ```sh
   NX_DAEMON=false NX_CACHE_PROJECT_GRAPH=false npx nx graph --file=<temp folder>/before.json
   ```

## Step 1: check the workspace

Keep `false` when any of these checks fails.

1. **One Cypress copy, at the root.** Run this command at the workspace root and in each folder that has a Cypress config. It must print the same path everywhere. The check fails when the command fails at the root, which happens when only project `package.json` files list `cypress`.

   ```sh
   node -p "require('fs').realpathSync(require.resolve('cypress/package.json'))"
   ```

2. **The task name is free.** The root `package.json` and `project.json` have no `cypress-install` script or target, and `targetDefaults` in `nx.json` has no `cypress-install` entry.
3. **The tests run the binary that `cypress install` downloads.** Nothing sets `CYPRESS_RUN_BINARY`: no environment file, no `env` or `envFile` of a target, no `package.json` script, and no CI file. The task skips the install when that variable is set, so the binary comes from somewhere else.
4. **The task gets the same environment as the tests.** The task reads the environment of the process that runs Nx and the `.env` files at the workspace root. It doesn't read the environment of another CI step. Look for these variables:
   - `CYPRESS_CACHE_FOLDER`
   - `CYPRESS_INSTALL_BINARY`
   - `CYPRESS_DOWNLOAD_MIRROR` and `CYPRESS_DOWNLOAD_PATH_TEMPLATE`
   - `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`, in either case, and `npm_config_proxy` and `npm_config_https_proxy`
   - `npm_config_cafile`, `npm_config_ca` and `NODE_EXTRA_CA_CERTS`

   The check fails when one of them is set in any of these places:
   - an environment file in a Cypress project's folder
   - a root environment file for a Cypress target, such as `.env.e2e`
   - `env` or `envFile` of a Cypress target, in the project or in `targetDefaults`
   - the CI step that installs the binary, when the step that runs the Nx tasks doesn't have the same value
   - `.npmrc`, or `config` in a `package.json`, under the name of one of the `CYPRESS_` variables

   It also fails in these cases:
   - `CYPRESS_CACHE_FOLDER` is a relative path. That path depends on the folder a command runs from. The task runs from the workspace root, and the tests run from their project's folder.
   - `CYPRESS_INSTALL_BINARY` has a value other than `0`, such as a version, a URL or a path to a ZIP file, and the step that runs the Nx tasks doesn't have the same value.
   - `CYPRESS_INSTALL_BINARY` is `0` where the step that runs the Nx tasks sees it. `cypress install` then installs nothing, in the task too.

   `CYPRESS_INSTALL_BINARY=0` on a step that only installs the packages passes. It stops the download during the package install, and a later `cypress install` step still installs the binary.

## Step 2: find out how CI installs the binary

Read everything that can run the Nx tasks in CI: workflow files, the actions, templates and scripts they use, `package.json` scripts, Dockerfiles, and the Nx Cloud files in `.nx/pipelines` and `.nx/workflows`. List every job or machine that runs a Cypress target, and how it gets the Cypress binary.

Nx Cloud machines use the launch template that CI names, such as `linux-medium-js` in `--distribute-on="3 linux-medium-js"`, or in `runs-on`, `workers` and `worker-templates` in `.nx/pipelines`. Read the template in `.nx/pipelines` or `.nx/workflows` when the workspace defines it there. Otherwise you can't read how the machine installs the binary.

Remove `installBinary` when every job or machine matches one of these rows:

| What CI does today                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------ |
| Runs `cypress install` or `cypress install --force` through the package manager, such as `npx cypress install`                 |
| Installs the packages without `CYPRESS_INSTALL_BINARY=0` and runs no `cypress install`, so the package install gets the binary |
| Runs in a `cypress/included` image, or another image that ships Cypress, with the same version as the installed `cypress`      |

Also remove it when the workspace has no CI configuration, or when no CI job or machine runs a Cypress target.

`--force` installs the same version again, so it counts as the same install when `CYPRESS_INSTALL_BINARY` isn't a URL or a file path. With a URL or a file path, `cypress install` keeps a binary that's already in the Cypress cache, and `--force` replaces it. In an image with the same version, the task finds the binary in the image and downloads nothing.

When the package install is the only thing that gets the binary and the workspace uses pnpm, confirm that pnpm runs the build script of `cypress`. Read the pnpm settings that allow or block build scripts, such as `onlyBuiltDependencies`, `allowBuilds`, `neverBuiltDependencies` and `ignoredBuiltDependencies`, in `pnpm-workspace.yaml`, `.npmrc` and the `pnpm` section of the root `package.json`. When you can't confirm it, keep `false`.

Keep `false` in every other case, including these:

- CI runs Cypress targets, and at least one of the jobs or machines has no install you can find or read.
- A `cypress install` command uses a flag other than `--force`.
- A `cypress install --force` command runs with `CYPRESS_INSTALL_BINARY` set to a URL or a file path.
- The image has another Cypress version than the installed `cypress`, or you can't tell its version.
- The install runs from a folder other than the workspace root, or installs a `cypress` package other than the root one.

## Step 3: turn the task on

Remove `installBinary` from every entry the advisory context lists. Change all of them or none, because they share one task. Keep the entries' other options, `include` and `exclude`. When an entry has no other options, remove its empty `options` too.

**Before:**

```json
{
  "plugin": "@nx/cypress/plugin",
  "options": { "targetName": "e2e", "installBinary": false }
}
```

**After:**

```json
{
  "plugin": "@nx/cypress/plugin",
  "options": { "targetName": "e2e" }
}
```

## Step 4: validate the project graph

Save the graph again, as `after.json`, and compare `graph.nodes` in both files. All of these must be true:

- The graph builds.
- Every project in `before.json` is in `after.json`, with the same name and root.
- The project whose root is `.` has the `cypress-install` target. A new project for the root is expected when the root wasn't a project before.
- These targets have `{ "projects": ["directory:."], "target": "cypress-install" }` in their `dependsOn`:
  - the plugin's `targetName` target, such as `e2e`
  - its `componentTestingTargetName` target, such as `component-test`
  - its `openTargetName` target, such as `open-cypress`
  - every target for a single spec file, such as `e2e-ci--src/e2e/app.cy.ts`

  The `ciTargetName` and `ciComponentTestingTargetName` targets run no tests and don't get it.

- Nothing else changed in any project. Ignore changed line numbers that point into `nx.json`. Editing `nx.json` moves the lines below the edit, and `@nx/owners` records some of those lines in each project's metadata.
- When the root is a new project and `nx.json` has a `release` section, the release doesn't include the root. It does when `release.projects`, or `projects` in a release group, matches the root's name. Without `release.projects` and groups, it does when the root `package.json` doesn't have `"private": true`.

Otherwise, write `"installBinary": false` back into every entry you changed, and confirm that the graph matches `before.json`.

Delete the graph files you saved when you finish.

## Step 5: report

- When you kept `false`, name the check that failed and what you found.
- When you turned the task on, say which row of step 2 each job or machine matches, and where in CI you found it.
- Name the CI steps that run `cypress install`, and say that you didn't change them. The task makes them redundant.
- Say that the user can remove those steps once the Cypress tests run and pass in every CI job without them. A result from the cache doesn't count, because it doesn't start Cypress:
  - In a job that runs the tests itself, tell them to add `--skip-nx-cache`.
  - In a job that sends the tests to Nx Cloud workers, `--skip-nx-cache` stops the run or runs the tests on the main job instead of the workers. Tell them to check that the Cypress tasks ran on the workers without a cache hit. When they didn't, a change to a file the tasks use makes them run again.
