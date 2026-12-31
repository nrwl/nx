# Turn on the Playwright browser install when it is safe

## Overview

`@nx/playwright/plugin` can infer a `playwright-install` task on the workspace root. The task runs `playwright install` from the workspace root, and the Playwright targets the plugin infers depend on it. The generator step of this migration turned the task off: it wrote `"installBrowsers": false` into the plugin entries that didn't configure the option.

Find out how this workspace installs the browsers today. Turn the task on only when it would install the same things. Leaving it off is a correct result. When a check fails, or you can't tell, keep `false` and report the reason.

Edit only `installBrowsers` in `nx.json`, in the entries the advisory context lists. Don't edit CI configuration, scripts, Dockerfiles, Playwright configs, environment files or dependencies. Don't run `playwright install`, the `playwright-install` task or the tests.

Run `nx` through the workspace's package manager, such as `pnpm exec nx` or `npx nx`.

## Before you start

1. Confirm that `nx.json` still has `"installBrowsers": false` in the entries the advisory context lists. Otherwise, make no changes and stop.
2. Save the project graph to a folder outside the workspace. If the graph doesn't build, make no changes and stop.

   ```sh
   NX_DAEMON=false NX_CACHE_PROJECT_GRAPH=false npx nx graph --file=<temp folder>/before.json
   ```

## Step 1: check the workspace

Keep `false` when any of these checks fails.

1. **One Playwright copy, at the root.** Run this command at the workspace root and in each folder that has a Playwright config. It must print the same path everywhere.

   ```sh
   node -p "require('fs').realpathSync(require.resolve('@playwright/test/package.json'))"
   ```

2. **The task name is free.** The root `package.json` and `project.json` have no `playwright-install` script or target, and `targetDefaults` in `nx.json` has no `playwright-install` entry.
3. **The tests run browsers that Playwright downloads.** No Playwright config, or file it imports, sets:
   - `channel` to a Chrome or Edge channel, such as `chrome` or `msedge`
   - `executablePath`
   - `connectOptions`

   Nothing sets `PW_TEST_CONNECT_WS_ENDPOINT` either.

4. **The task gets the same environment as the tests.** The task reads the shell's environment and the `.env` files at the workspace root. Look for these variables:
   - `PLAYWRIGHT_BROWSERS_PATH`
   - `PLAYWRIGHT_DOWNLOAD_HOST`, and the same name for one browser, such as `PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST`
   - `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD`
   - `PLAYWRIGHT_HOST_PLATFORM_OVERRIDE`
   - `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` and `NODE_EXTRA_CA_CERTS`, in either case

   The check fails when one of them is set in any of these places:
   - an environment file in an e2e project's folder
   - a root environment file for a Playwright target, such as `.env.e2e`
   - `env` or `envFile` of a Playwright target, in the project or in `targetDefaults`
   - a Playwright config
   - the CI step that installs the browsers, when the step that runs the Nx tasks doesn't have it too

   It also fails when `PLAYWRIGHT_BROWSERS_PATH` is a relative path, because that path depends on the folder a task runs from. The value `0` isn't a path and passes.

## Step 2: find out how CI installs the browsers

Read everything that can run the Nx tasks in CI: workflow files, the actions, templates and scripts they use, `package.json` scripts, Dockerfiles, and the Nx Cloud files in `.nx/pipelines` and `.nx/workflows`. List every job or machine that runs a Playwright target, and how it gets its browsers and system packages.

Nx Cloud machines use the launch template that CI names, such as `linux-medium-js` in `--distribute-on="3 linux-medium-js"`, or in `runs-on`, `workers` and `worker-templates` in `.nx/pipelines`. Nx Cloud looks for that name in `.nx/pipelines` and `.nx/workflows` first, so read the template there when the workspace defines it. Otherwise Nx Cloud uses its built-in template. A built-in template whose name ends in `-js` runs `playwright install` from the workspace root before any task, without system packages, when both of these hold:

- The root `package.json` lists `@playwright/test` in `dependencies` or `devDependencies`.
- The workspace root has a `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml` or `pnpm-lock.yml`.

Otherwise, and with every other built-in template, the machine installs no Playwright browsers.

Pick the value that matches all of them:

| What CI does today                                                                                                                    | What to do with `installBrowsers` |
| ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Runs `playwright install --with-deps`, or both `playwright install` and `playwright install-deps`                                     | Remove it                         |
| Runs `playwright install` and doesn't install system packages with Playwright                                                         | Set it to `{ "withDeps": false }` |
| Runs in the `mcr.microsoft.com/playwright` image, and the version in the image tag is the version of the installed `@playwright/test` | Set it to `{ "withDeps": false }` |
| The workspace has no CI configuration                                                                                                 | Remove it                         |
| No CI job or machine runs a Playwright target                                                                                         | Remove it                         |

When the jobs or machines match rows with different values, set it to `{ "withDeps": false }`.

When the install commands name browsers, also list those names. For example, `playwright install --with-deps chromium webkit` becomes `{ "browsers": ["chromium", "webkit"] }`. When jobs name different browsers, list all of them. When a job names none, leave `browsers` out.

When every install command uses `--only-shell`, also set `"onlyShell": true`. For example, `playwright install --only-shell chromium` becomes `{ "withDeps": false, "browsers": ["chromium"], "onlyShell": true }`. When only some of them use it, leave `onlyShell` out.

Keep `false` in every other case, including these:

- CI runs Playwright targets, and at least one of the jobs or machines has no install you can find.
- The image tag has another version than the installed `@playwright/test`.
- An install command names `chrome`, `msedge` or another Chrome or Edge channel.
- An install command uses a flag other than `--with-deps` or `--only-shell`.
- You can't read the browser names from the files, for example because they come from a variable that is set elsewhere.

## Step 3: turn the task on

Apply the value from step 2 to every entry the advisory context lists. Use the same value in all of them, because they share one task. Keep the entries' other options, `include` and `exclude`.

**Before:**

```json
{
  "plugin": "@nx/playwright/plugin",
  "options": { "targetName": "e2e", "installBrowsers": false }
}
```

**After**, when CI runs `playwright install --with-deps chromium`:

```json
{
  "plugin": "@nx/playwright/plugin",
  "options": {
    "targetName": "e2e",
    "installBrowsers": { "browsers": ["chromium"] }
  }
}
```

## Step 4: validate the project graph

Save the graph again, as `after.json`, and compare `graph.nodes` in both files. All of these must be true:

- The graph builds.
- Every project in `before.json` is in `after.json`, with the same name and root.
- The project whose root is `.` has the `playwright-install` target. A new project for the root is expected when the root wasn't a project before.
- The plugin's `targetName` target, such as `e2e`, and every target for a single test file, such as `e2e-ci--src/app.spec.ts`, have `{ "projects": ["directory:."], "target": "playwright-install" }` in their `dependsOn`. The `ciTargetName` target and its `--merge-reports` target run no tests and don't get it.
- Nothing else changed in any project. Ignore changed line numbers that point into `nx.json`. Editing `nx.json` moves the lines below the edit, and `@nx/owners` records some of those lines in each project's metadata.
- When the root is a new project and `nx.json` has a `release` section, the release doesn't include the root. It does when `release.projects`, or `projects` in a release group, matches the root's name. Without `release.projects` and groups, it does when the root `package.json` doesn't have `"private": true`.

Otherwise, write `"installBrowsers": false` back into every entry you changed, and confirm that the graph matches `before.json`.

Delete the graph files you saved when you finish.

## Step 5: report

- When you kept `false`, name the check that failed and what you found.
- When you turned the task on, show the value and where in CI it comes from.
- Name the CI steps and Nx Cloud templates that install the browsers, and say that you didn't change them.
- Name the steps that install the system packages and have to stay, because the task skips the packages in these cases:
  - The value has `"withDeps": false`.
  - `@playwright/test` is older than 1.60.
  - The job runs on Windows.
  - The job runs on Linux as a user that isn't root and can't run `sudo` without a password.

  When you can't tell how a job runs, say that its step has to stay.

- Say that the user can remove the other steps once the Playwright tests run and pass in every CI job without them. A result from the cache doesn't count, because it doesn't start a browser:
  - In a job that runs the tests itself, tell them to add `--skip-nx-cache`.
  - In a job that sends the tests to Nx Cloud workers, `--skip-nx-cache` stops the run or runs the tests on the main job instead of the workers. Tell them to check that the Playwright tasks ran on the workers without a cache hit. When they didn't, a change to a file the tasks use makes them run again.
