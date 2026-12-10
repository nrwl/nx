---
title: Pruning Projects for Deployment
description: Generate a pruned package.json and lockfile so Docker installs only production dependencies. Replaces the deprecated generatePackageJson option.
sidebar:
  label: Pruning for Deployment
filter: 'type:Guides'
topics:
  - 'Node'
---

When deploying Node.js applications to containers, you typically need only production dependencies, not your entire workspace `node_modules`.
Pruning generates a standalone `package.json`, a pruned lockfile, and copies any workspace libraries your app depends on.
The result is everything you need to run `npm ci` inside a Docker image with only the packages your application uses.

To bundle your app into a single file instead (no `node_modules` needed),
see [Bundling projects for deployment](/docs/kb/bundling-node-projects).

## When to prune instead of bundle

| Approach                                    | Best for                                | Trade-off                                     |
| ------------------------------------------- | --------------------------------------- | --------------------------------------------- |
| [Bundling](/docs/kb/bundling-node-projects) | Serverless functions, simple APIs       | Single file output, no `node_modules` needed  |
| Pruning                                     | Docker deployments, native dependencies | Keeps `node_modules` but only production deps |

Use pruning when:

- Your app has native dependencies (e.g. `bcrypt`, `sharp`) that can't be bundled
- You want Docker layer caching, where dependency layers rebuild only when `package.json` changes
- You consume workspace libraries as packages rather than bundling them

{% aside type="tip" %}
New Node applications include prune targets by default.
Pass `--docker` to also generate an example Dockerfile: `nx g @nx/node:app --docker`.
{% /aside %}

## How pruning works

Pruning uses four Nx targets that run in sequence:

1. `build` compiles your application (esbuild, webpack, tsc, etc.).
1. `prune-lockfile` (`@nx/js:prune-lockfile`) reads your project `package.json`, generates a minimal `package.json`, and creates a pruned lockfile containing only production dependencies.
1. `copy-workspace-modules` (`@nx/js:copy-workspace-modules`) copies workspace libraries referenced via `workspace:*` into a `workspace_modules/` directory and rewrites their dependency references to `file:` paths.
1. `prune` (`nx:noop`) depends on both `prune-lockfile` and `copy-workspace-modules`, giving you a single command to run.

After running `nx prune my-app`, the build output directory contains:

```text
apps/my-app/dist/
├── main.js                          # Compiled application
├── package.json                     # Pruned production dependencies
├── package-lock.json                # Pruned lockfile (or yarn.lock / pnpm-lock.yaml / bun.lock)
├── pnpm-workspace.yaml              # pnpm only, carries the install settings
├── patches/                         # pnpm and Bun, if the workspace uses `pnpm patch` or `bun patch`
├── local_path_modules/              # pnpm and Bun, non-workspace file:/link: dependencies
└── workspace_modules/               # Only present if you have workspace deps
    └── @my-org/
        └── my-lib/
            ├── package.json
            └── ...
```

## Set up prune targets

Add the following targets to your project's `package.json` or `project.json`:

{% tabs syncKey="config" %}

{% tabitem label="package.json" %}

```json
// apps/my-app/package.json
{
  "name": "@my-org/my-app",
  "nx": {
    "targets": {
      "prune-lockfile": {
        "dependsOn": ["build"],
        "cache": true,
        "executor": "@nx/js:prune-lockfile",
        "outputs": [
          "{workspaceRoot}/apps/my-app/dist/package.json",
          "{workspaceRoot}/apps/my-app/dist/package-lock.json"
        ],
        "options": {
          "buildTarget": "build"
        }
      },
      "copy-workspace-modules": {
        "dependsOn": ["build"],
        "cache": true,
        "outputs": ["{workspaceRoot}/apps/my-app/dist/workspace_modules"],
        "executor": "@nx/js:copy-workspace-modules",
        "options": {
          "buildTarget": "build"
        }
      },
      "prune": {
        "dependsOn": ["prune-lockfile", "copy-workspace-modules"],
        "executor": "nx:noop"
      }
    }
  }
}
```

{% /tabitem %}

{% tabitem label="project.json" %}

```json
// apps/my-app/project.json
{
  "name": "@my-org/my-app",
  "targets": {
    "prune-lockfile": {
      "dependsOn": ["build"],
      "cache": true,
      "executor": "@nx/js:prune-lockfile",
      "outputs": [
        "{workspaceRoot}/apps/my-app/dist/package.json",
        "{workspaceRoot}/apps/my-app/dist/package-lock.json"
      ],
      "options": {
        "buildTarget": "build"
      }
    },
    "copy-workspace-modules": {
      "dependsOn": ["build"],
      "cache": true,
      "outputs": ["{workspaceRoot}/apps/my-app/dist/workspace_modules"],
      "executor": "@nx/js:copy-workspace-modules",
      "options": {
        "buildTarget": "build"
      }
    },
    "prune": {
      "dependsOn": ["prune-lockfile", "copy-workspace-modules"],
      "executor": "nx:noop"
    }
  }
}
```

{% /tabitem %}

{% /tabs %}

Replace `package-lock.json` in the `outputs` array with `yarn.lock`, `pnpm-lock.yaml`, or
`bun.lock` to match your package manager.

{% aside type="note" title="Available since Nx 23.2" %}
Nx 23.2 and later emit `pnpm-workspace.yaml` and, when needed, `patches/` and `local_path_modules/`.
On older versions, `prune-lockfile` emits only the pruned `package.json` and the pruned lockfile, so
the pnpm-specific guidance below does not apply.
{% /aside %}

On pnpm 11 and above, the emitted `pnpm-workspace.yaml` carries build-script approvals
(`allowBuilds`), `supportedArchitectures`, declared release-age settings (`minimumReleaseAge`,
`minimumReleaseAgeExclude`, and `minimumReleaseAgeStrict`), and any applicable
`patchedDependencies`.
On pnpm 10 and below, the file contains only `packages: []`.
Nx writes build approvals as `onlyBuiltDependencies` and `neverBuiltDependencies` in the emitted
`package.json`, along with `supportedArchitectures` and any applicable `patchedDependencies`.
The workspace file still ships on every run so that it overwrites any stale copy.
Copied `.patch` files keep their original subpath under `patches/`.
Resolution-time config such as `pnpm.overrides` is dropped from the emitted manifest, because the
pruned lockfile already bakes it into its resolutions.
A re-resolve inside the deploy directory, such as an install without the lockfile or adding a
dependency there, loses those pins.

For pnpm, the complete `prune-lockfile` target declares the extra artifacts in `outputs` so a cached
run restores them, and the workspace root settings files in `inputs` so revoking a build-script
approval does not replay a cached output that still grants it.
The approvals and `supportedArchitectures` live only in those two files, and nothing records them in
the lockfile.
The `runtime` input hashes the pnpm major, which decides whether the settings land in the emitted
`pnpm-workspace.yaml` or the emitted `package.json` when the root manifest has no `packageManager`
field:

```json
// apps/my-app/project.json
{
  "targets": {
    "prune-lockfile": {
      "dependsOn": ["build"],
      "cache": true,
      "executor": "@nx/js:prune-lockfile",
      "inputs": [
        "default",
        "^default",
        "{workspaceRoot}/pnpm-workspace.yaml",
        "{workspaceRoot}/package.json",
        {
          "runtime": "node -e \"try{console.log('pnpm major '+require('child_process').execSync('pnpm --version',{stdio:['ignore','pipe','ignore']}).toString().trim().split('.')[0])}catch{console.log('pnpm major unavailable')}\""
        }
      ],
      "outputs": [
        "{workspaceRoot}/apps/my-app/dist/package.json",
        "{workspaceRoot}/apps/my-app/dist/pnpm-lock.yaml",
        "{workspaceRoot}/apps/my-app/dist/pnpm-workspace.yaml",
        "{workspaceRoot}/apps/my-app/dist/patches",
        "{workspaceRoot}/apps/my-app/dist/local_path_modules"
      ],
      "options": {
        "buildTarget": "build"
      }
    }
  }
}
```

{% aside type="caution" title="Installing the output with --ignore-workspace" %}
`pnpm install --ignore-workspace` skips a `pnpm-workspace.yaml` sitting beside the output, so the
settings in it never apply.
On pnpm 11 and above, a workspace using `pnpm patch` therefore gets an output that installs cleanly
without the flag and fails with it, because the lockfile declares patches the install no longer
sees:

```text
ERR_PNPM_LOCKFILE_CONFIG_MISMATCH  Cannot proceed with the frozen installation. The current "patchedDependencies" configuration doesn't match the value found in the lockfile
```

Install pruned outputs without `--ignore-workspace`.
The emitted `pnpm-workspace.yaml` makes the output its own workspace root, excludes sibling packages
through `packages: []`, and keeps the emitted install settings active.
{% /aside %}

{% aside type="note" title="Bun lockfile available since Nx 24.1" %}
Nx 24.1 and later emit a pruned `bun.lock` and, when needed, `patches/` and `local_path_modules/`.
On older versions, `prune-lockfile` in a Bun workspace emits only the pruned `package.json`.
{% /aside %}

In a Bun workspace on the text `bun.lock`, `bun install --frozen-lockfile` accepts the pruned
`bun.lock` in the output directory.
An app without dependencies ships no `bun.lock`, because Bun writes none for it.
Its output needs no install step.
If the build doesn't clear the output directory, a cached run of `prune-lockfile` doesn't remove a
`bun.lock` that an earlier run left there.
A frozen install fails on that file, and `bun install` without `--frozen-lockfile` removes it.
The emitted `package.json` carries the root `trustedDependencies` list and the
`patchedDependencies` of the packages the pruned lockfile keeps, with their `.patch` files copied
under `patches/`.
Bun applies `overrides` and `resolutions` only from the workspace root.
The emitted `package.json` drops them, and the pruned `bun.lock` keeps the versions they installed.
A non-optional direct dependency that the root overrides to a version outside its declared range
declares that version instead.
A direct `file:` or `link:` dependency that the root overrides to a registry version declares that
version in any dependency field.
Bun doesn't install the dependencies of a `file:` dependency that another `file:` dependency
declares, and workspace libraries ship as `file:` dependencies.
The emitted `package.json` therefore also lists every workspace library the app reaches through
other workspace libraries.
It also lists each non-workspace `file:` dependency of a workspace library the app reaches, unless a
dependency with that name is already listed.
One that the libraries declare only as optional is listed as optional.
An optional one isn't listed when only the app's `devDependencies` reach its library.
The non-workspace `file:` and `link:` dependencies the output installs are copied under
`local_path_modules/`, and the emitted `package.json` and `bun.lock` point at the copies.
A `link:` dependency ships without its own dependencies, so the prune fails unless the app declares
every package in the `dependencies` of the linked package.
A workspace on the binary `bun.lockb` gets only the pruned `package.json`.
Run `bun install --save-text-lockfile` at the workspace root to switch to `bun.lock`.

For Bun, the complete `prune-lockfile` target declares `patches` and `local_path_modules` in
`outputs` so a cached run restores the patch files and the vendored packages, and the root
`package.json` in `inputs` so removing a package from `trustedDependencies` doesn't replay a cached
output that still trusts it:

```json
// apps/my-app/project.json
{
  "targets": {
    "prune-lockfile": {
      "dependsOn": ["build"],
      "cache": true,
      "executor": "@nx/js:prune-lockfile",
      "inputs": ["default", "^default", "{workspaceRoot}/package.json"],
      "outputs": [
        "{workspaceRoot}/apps/my-app/dist/package.json",
        "{workspaceRoot}/apps/my-app/dist/bun.lock",
        "{workspaceRoot}/apps/my-app/dist/patches",
        "{workspaceRoot}/apps/my-app/dist/local_path_modules"
      ],
      "options": {
        "buildTarget": "build"
      }
    }
  }
}
```

An edit to the `.patch` file of a dependency or to a vendored package changes the task hash through
the project graph, so neither needs an input.
A change to a file that git or `.nxignore` ignores in a vendored package, such as its build output,
doesn't change the task hash.
After you change only such files, run `nx prune my-app --skip-nx-cache` so the output ships the new
contents.

Then run:

```shell
nx prune my-app
```

Both `prune-lockfile` and `copy-workspace-modules` set `cache: true`,
so subsequent runs are instant when nothing changes.

## Use pruned output in Docker

The generated Dockerfile copies the build output and runs `npm install`:

```dockerfile
# apps/my-app/Dockerfile
FROM docker.io/node:lts-alpine

ENV HOST=0.0.0.0
ENV PORT=3000

WORKDIR /app

COPY dist .

# You can remove this install step if you build with `--bundle` option.
# The bundled output will include external dependencies.
RUN npm --omit=dev -f install

CMD ["node", "main.js"]
```

The `COPY dist .` line works because the Dockerfile lives inside the project directory (`apps/my-app/`),
and the build output goes to `apps/my-app/dist/`.
The pruned `package.json`, lockfile, and `workspace_modules/` are all inside `dist/`.

Build and run:

```shell
# Build the app and prune dependencies
nx prune my-app

# Build the Docker image
npx nx docker:build my-app

# Run the container
nx docker:run my-app -p 3000:3000
```

## Legacy build targets that emit deploy output

In a pnpm or Bun workspace, an explicit build target that enables `generatePackageJson` (esbuild)
or `generateLockfile` (tsc and swc) emits the pruned deploy output next to the deployable
`package.json`.
The Nx 23.2 migration adds the pnpm settings inputs to the targets that enable one of those options
at the time it runs, and the Nx 24.1 migration adds the Bun settings input the same way.
Neither migration revisits targets that enable either option later.
Check the effective inputs of such a target and add any missing entries yourself.

Add them to the layer that supplies the target's effective `inputs`.
A target-level `inputs` array replaces the `targetDefaults` array instead of merging with it, so
append to the target's own array when it declares one, and otherwise to the `targetDefaults` entry
it inherits from.
A target that inherits nothing needs the Nx defaults spelled out first:

```json
// apps/my-app/project.json
{
  "targets": {
    "build": {
      "executor": "@nx/esbuild:esbuild",
      "options": {
        "generatePackageJson": true
      },
      "inputs": [
        "default",
        "^default",
        "{workspaceRoot}/pnpm-workspace.yaml",
        {
          "json": "{workspaceRoot}/package.json",
          "fields": [
            "packageManager",
            "pnpm.onlyBuiltDependencies",
            "pnpm.neverBuiltDependencies",
            "pnpm.allowBuilds",
            "pnpm.supportedArchitectures",
            "pnpm.patchedDependencies"
          ]
        },
        {
          "runtime": "node -e \"try{console.log('pnpm major '+require('child_process').execSync('pnpm --version',{stdio:['ignore','pipe','ignore']}).toString().trim().split('.')[0])}catch{console.log('pnpm major unavailable')}\""
        }
      ]
    }
  }
}
```

The `json` input hashes only the fields the deploy output is built from, so dependency bumps in the
root `package.json` don't invalidate every build.
In a Bun workspace on `bun.lock`, the target needs a single `json` input in place of the pnpm ones:

```json
{
  "json": "{workspaceRoot}/package.json",
  "fields": ["trustedDependencies", "patchedDependencies"]
}
```

This doesn't apply to the `prune-lockfile` target above, or to build targets inferred by the
`@nx/webpack` and `@nx/rspack` plugins, which declare these inputs themselves unless a
project-level or `targetDefaults` entry replaces their `inputs` array.
TS Solution Setup rejects `generatePackageJson`, so use the prune workflow instead of re-enabling it.

## Migrate from `generatePackageJson`

If your workspace uses TS Solution Setup (the default for new workspaces),
the `generatePackageJson` option is no longer supported.
You'll see this error:

{% aside type="caution" title="Error: generatePackageJson not supported" %}
`Setting 'generatePackageJson: true' is not supported with the current TypeScript setup. Update the 'package.json' file at the project root as needed and unset the 'generatePackageJson' option.`
{% /aside %}

Follow these steps to migrate to the prune workflow:

### Step 1: Move dependencies to your project package.json

With TS Solution Setup, each project has its own `package.json`.
List all runtime dependencies there:

```json
// apps/my-app/package.json
{
  "name": "@my-org/my-app",
  "dependencies": {
    "express": "^4.18.0",
    "@my-org/shared-utils": "workspace:*"
  }
}
```

Use the `workspace:*` protocol for workspace libraries.

### Step 2: Remove `generatePackageJson` from your build configuration

{% tabs syncKey="bundler" %}

{% tabitem label="esbuild" %}

Remove `generatePackageJson` from your esbuild target options:

```json
// apps/my-app/package.json
{
  "nx": {
    "targets": {
      "build": {
        "executor": "@nx/esbuild:esbuild",
        "options": {
          "platform": "node",
          "outputPath": "dist/apps/my-app",
          "format": ["cjs"],
          "main": "apps/my-app/src/main.ts",
          "tsConfig": "apps/my-app/tsconfig.app.json"
        }
      }
    }
  }
}
```

{% /tabitem %}

{% tabitem label="Webpack" %}

Remove `generatePackageJson` from your webpack config:

```js
// apps/my-app/webpack.config.js
const { NxAppWebpackPlugin } = require('@nx/webpack/app-plugin');
const { join } = require('path');

module.exports = {
  output: {
    path: join(__dirname, '../../dist/apps/my-app'),
  },
  plugins: [
    new NxAppWebpackPlugin({
      target: 'node',
      compiler: 'tsc',
      main: './src/main.ts',
      tsConfig: './tsconfig.app.json',
    }),
  ],
};
```

{% /tabitem %}

{% tabitem label="Rollup / Vite" %}

Remove `generatePackageJson` from your rollup or vite build options.
With TS Solution Setup, the project `package.json` is used directly.

{% /tabitem %}

{% /tabs %}

### Step 3: Add prune targets

Add the `prune-lockfile`, `copy-workspace-modules`, and `prune` targets
to your project `package.json` as shown in the [set up prune targets](#set-up-prune-targets) section.

### Step 4: Update your Dockerfile

Replace references to the old generated `package.json` with the pruned output.
See the [use pruned output in Docker](#use-pruned-output-in-docker) section for a recommended Dockerfile structure.
