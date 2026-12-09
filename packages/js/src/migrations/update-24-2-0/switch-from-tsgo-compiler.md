#### Switch from the deprecated `tsgo` compiler to TypeScript 7

The `compiler: 'tsgo'` option of `@nx/js/typescript` runs the `tsgo` binary from
`@typescript/native-preview`, the preview build of the TypeScript 7 compiler.
`@typescript/native-preview` published its last build in July 2026, and TypeScript 7 ships that
compiler as `tsc`.
The `tsgo` value is deprecated, and Nx 25 removes it.

When an `@nx/js/typescript` registration in `nx.json` sets `compiler: 'tsgo'`, the migration's
generator installs TypeScript 7 next to TypeScript 6, as the
[TypeScript 7 guide](https://nx.dev/docs/kb/typescript-7#install-typescript-60-and-typescript-70)
describes:

- `typescript` installs `@typescript/typescript6`, which keeps the TypeScript 6 API and exposes its
  compiler as `tsc6`.
- `@typescript/native` installs TypeScript 7, whose compiler is `tsc`.

The generator rewrites the TypeScript 6 `typescript` dependencies of the root `package.json`, its
catalog entries, its `overrides` and `resolutions`, and the workspace packages' `package.json` files.
It finds the workspace packages through Nx, so it skips `package.json` files that `.gitignore` or
`.nxignore` hide.
Update `typescript` in those files by hand, as the TypeScript 7 guide shows.
It doesn't change peer dependencies.
With pnpm, a workspace package that declares `typescript` only as a peer dependency also gets the
TypeScript 6 package as a dev dependency.
Otherwise pnpm installs TypeScript 6 in that package's `node_modules`, and its tasks run that
`tsc`.
The generator keeps `@typescript/native-preview` and doesn't change `nx.json`.

The generator installs nothing and lists the reason in its next steps when:

- The root `package.json` doesn't declare TypeScript 6 as `typescript`.
- The root `package.json` declares `@typescript/native` as something other than TypeScript 7.
- The workspace uses npm, or pnpm with `strictPeerDependencies`, and a dependency declares a peer
  dependency on `@typescript/native` whose range doesn't cover every `^7.0.2` version. The install
  fails when the installed version falls outside it.

Tasks look for `tsc` in the project's `node_modules/.bin` first, then in the `node_modules/.bin` of
each parent directory, so the `tsc` each project's tasks run depends on what the package manager
installed.
In agentic runs, an AI prompt checks which `tsc` each project's tasks run after Nx installs the
dependencies.
It removes the option from each registration whose projects all run TypeScript 7.
On Windows, the prompt keeps the option and lists the registrations for you to switch by hand.
In other runs, the next steps tell you to remove the option once your projects' tasks run TypeScript 7.
`nx migrate` installs only when the root `package.json` dependencies, devDependencies, or catalogs
change.
When the generator changes only other files, such as a workspace package's `package.json`, it skips
the prompt, and the next steps tell you to install before you remove the option.

To switch by hand, see
[Switch from the `tsgo` compiler](https://nx.dev/docs/kb/typescript-7#switch-from-the-tsgo-compiler).

#### Sample code changes

The generator installs TypeScript 7 next to TypeScript 6.
The prompt removes the option from the registration.

##### Before

```json title="package.json"
{
  "devDependencies": {
    "@typescript/native-preview": "7.0.0-dev.20260707.2",
    "typescript": "~6.0.3"
  }
}
```

```json title="nx.json"
{
  "plugins": [
    {
      "plugin": "@nx/js/typescript",
      "options": { "compiler": "tsgo", "typecheck": true }
    }
  ]
}
```

##### After

```json title="package.json"
{
  "devDependencies": {
    "@typescript/native": "npm:typescript@^7.0.2",
    "@typescript/native-preview": "7.0.0-dev.20260707.2",
    "typescript": "npm:@typescript/typescript6@^6.0.2"
  }
}
```

```json title="nx.json"
{
  "plugins": [
    {
      "plugin": "@nx/js/typescript",
      "options": { "typecheck": true }
    }
  ]
}
```
