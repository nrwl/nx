#### Switch from the deprecated `tsgo` compiler

The `compiler: 'tsgo'` option of `@nx/js/typescript` runs the `tsgo` binary from
`@typescript/native-preview`, the preview build of the TypeScript 7 compiler.
`@typescript/native-preview` published its last build in July 2026, and TypeScript 7 ships that
compiler as `tsc`.
The `tsgo` value is deprecated, and Nx 25 removes it.

Without the option, the inferred tasks run `tsc`.
The switch is safe only when the `tsc` each project's tasks run is TypeScript 7 or later.
Tasks look for `tsc` in the project's `node_modules/.bin` first, then in the `node_modules/.bin` of
each parent directory, so the result depends on how the workspace installs TypeScript.

The migration's generator doesn't change files.
When an `@nx/js/typescript` registration in `nx.json` sets `compiler: 'tsgo'`, the migration lists
the switch in its next steps.
In agentic runs, an AI prompt checks which `tsc` each project's tasks run.
It removes the option from each registration whose projects all run TypeScript 7.
On Windows, the prompt keeps the option and lists the registrations for you to switch by hand.
The prompt doesn't install or remove dependencies.

To switch by hand, see
[Switch from the `tsgo` compiler](https://nx.dev/docs/kb/typescript-7#switch-from-the-tsgo-compiler).

#### Sample code changes

The switch removes the option from the registration.

##### Before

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
