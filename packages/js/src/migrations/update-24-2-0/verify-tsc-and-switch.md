# Switch `@nx/js/typescript` from the deprecated `tsgo` compiler

The `compiler: 'tsgo'` option of `@nx/js/typescript` makes the plugin's tasks run `tsgo` from
`@typescript/native-preview`, the preview build of the TypeScript 7 compiler. Nx 25 removes the
option. Without it, the tasks run `tsc`. The switch is safe only when the `tsc` each project's tasks
run is TypeScript 7 or later, and that depends on how the workspace installs TypeScript. Check it on
this machine, then switch each registration that passes.

The migration's generator ran before this prompt. When the advisory context says it updated the
TypeScript dependency declarations, Nx installs them before this step unless the run skips
installs. The advisory context also lists
anything the generator couldn't change.

## First, check whether there is anything to do

Confirm this before changing anything. If it fails, make no changes and stop:

1. `nx.json` has an `@nx/js/typescript` registration whose `options.compiler` is `tsgo`. The
   advisory context lists the indexes of these registrations in `plugins`, counted after Nx merges
   any config that `nx.json` extends.

## Scope

- Change only the `compiler` option of those registrations in `nx.json`. If a registration comes
  from a config that `nx.json` extends, don't edit that config. Report the registration instead.
- Don't install, remove or upgrade dependencies. Don't edit `package.json` files, lockfiles,
  `pnpm-workspace.yaml` or tsconfig files. If a project needs TypeScript 7 installed, report it
  instead. Report each dependency change the advisory context leaves to the user without making it.
- Leave `@nx/vite/plugin` alone. Its own migration replaces its `tsgo` value.
- Run Nx through the workspace's package manager, for example `npx nx`.

## On Windows, report the registrations without switching them

Run `node -p process.platform`. When it prints `win32`, change nothing and skip steps 1 and 2. On
Windows, `cmd.exe` runs the tasks and can pick a different `tsc` than the one this check finds.
Report the registrations the advisory context lists. Tell the user to switch them by hand once their
projects' tasks run TypeScript 7: https://nx.dev/docs/kb/typescript-7#switch-from-the-tsgo-compiler.

## Step 1: Find the `tsc` each project's tasks run

For each registration:

1. List the projects it creates tasks for. Run `nx show projects --with-target <name>` for its
   typecheck target unless its `typecheck` option is `false`, and for its build target when its
   `build` option is set. The names come from `typecheck.targetName` (default `typecheck`) and
   `build.targetName` (default `build`). When the registration sets `include` or `exclude`, keep
   only the projects whose tsconfig files match them. Other plugins can create targets with the same
   names, so the list can still include extra projects. Checking them is fine.
2. For each project, list the directories its tasks run in. Run `nx show project <name> --json`
   and check the typecheck target and the build target separately. For each target, take the `cwd`
   of its `options` and the `cwd` of each entry in its `configurations`. A configuration without a
   `cwd` runs in the one from `options`, and a target without any `cwd` runs in the workspace root.
   Resolve every relative `cwd`, a configuration's included, against the workspace root, not the
   project root. If a directory is outside the workspace root, the project fails the check.
3. For each of those directories, look for `node_modules/.bin/tsc` in it, then in each parent
   directory up to the workspace root. The tasks run the first one found. Other binaries, such as
   TypeScript 6's `tsc6`, don't count. If there is none, the
   tasks run a `tsc` from outside the workspace, so the project fails the check.
4. Run that file with `--version` from the directory the tasks run in. The project passes when the
   `tsc` of every directory prints a major version of 7 or higher, prereleases included, such as
   `7.0.2` or `7.1.1-rc`.

## Step 2: Switch the registrations that pass

When every project of a registration passes, remove `compiler` from its `options` and keep the
other options. Otherwise, leave the registration unchanged.

**Before:**

```json
{
  "plugin": "@nx/js/typescript",
  "options": { "compiler": "tsgo", "typecheck": true }
}
```

**After:**

```json
{ "plugin": "@nx/js/typescript", "options": { "typecheck": true } }
```

## Post-migration validation

1. Confirm the switched tasks pass. How depends on where you run:
   - When your instructions forbid `nx run-many`, don't run the tasks. Report the typecheck and
     build targets of each registration you switched, with their projects, as not validated.
   - Otherwise, for each registration you switched, run its typecheck target, and its build target
     when it has one, for its projects: `nx run-many -t <targets> -p <projects>`. If a task fails,
     restore `compiler: 'tsgo'` on that registration and run the task again. If it passes with
     `tsgo`, keep the option. If it fails both ways, the switch didn't cause it, so keep the
     switch.
2. Report the registrations you switched, and the ones you kept with each failing project, the
   directory that failed, and the `tsc` version it found or the reason it failed. Report any task
   failure from step 1.
3. For a registration you kept, tell the user to switch it by hand once its projects' tasks run
   TypeScript 7: https://nx.dev/docs/kb/typescript-7#switch-from-the-tsgo-compiler. When you
   switched every registration, tell the user they can uninstall `@typescript/native-preview` if
   nothing else in the workspace uses `tsgo`. Don't uninstall it yourself.
