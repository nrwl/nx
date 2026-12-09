---
title: Storybook 11 Migration Generator Examples
description: This page contains examples for the @nx/storybook:migrate-11 generator.
---

The `@nx/storybook:migrate-11` generator upgrades the Storybook packages in your workspace to version 11. Read the [Storybook 11 migration guide](https://storybook.js.org/docs/releases/migration-guide) for the breaking changes.

## How to use it

Commit your changes first, so you can review what the generator changes. Then run:

```bash
npx nx g @nx/storybook:migrate-11
```

The generator runs the Storybook upgrade command (`storybook@11 upgrade`), which updates your Storybook packages and runs Storybook's automigrations. It asks you which automigrations to run.

After the upgrade, the generator fixes these configuration issues that would make Nx tasks fail on Storybook 11:

- It removes the `preview-url` option that `convert-to-inferred` wrote to Storybook targets, and the `previewUrl` option of `@storybook/angular` builder targets. Storybook 11 fails on both. It lists every command, `args` value, `package.json` script and other option that still passes `--preview-url`, and leaves them unchanged.
- It turns off the `storybook/no-uninstalled-addons` ESLint rule for `.storybook/main.*` files in the ESLint configs where the upgrade added `eslint-plugin-storybook`. The rule fails in projects that don't have their own `package.json`.

## Before you migrate

The generator upgrades from Storybook 10. On Storybook 8 or 9, it changes nothing and tells you to run `migrate-10` first, after `migrate-9` on Storybook 8.

Storybook 11 removed the test runner (`@storybook/test-runner`). If your workspace uses it, the generator first moves your interaction tests to `@storybook/addon-vitest`, as the `@nx/storybook:convert-to-vitest-addon` generator does, then runs the upgrade.

The Vitest addon needs a framework that uses the Vite builder. When a project uses a webpack framework, the generator leaves Storybook on version 10 and changes no files. Move the project to a framework that uses the Vite builder, or stop using the test runner and remove `@storybook/test-runner`. To keep the test runner, stay on Storybook 10. The generator also skips a project when it can't read the `addons` list in its `.storybook/main.*`. Register `@storybook/addon-vitest` there as a string, then run the generator again.

Storybook 11 also needs Node.js 22.12 or later, TypeScript 5.9 or later, and Vite 6.3 or later when you use the Vite builder. Angular projects need Angular 21 or later. When an installed package is too old, or Node.js is older, Storybook reports it and stays on version 10. If the generator already moved your interaction tests, that change stays in place, and the tests run with the Vitest addon once you finish the steps the generator lists.

## Skip the prompts

Pass `--autoAcceptAllPrompts` to run the automigrations Storybook selects by default without prompting, for example in CI:

```bash
npx nx g @nx/storybook:migrate-11 --autoAcceptAllPrompts
```

## Check the result

Run Storybook to check that the upgrade worked:

```bash
npx nx storybook PROJECT_NAME
npx nx build-storybook PROJECT_NAME
```

Report any issues [on the Nx GitHub page](https://github.com/nrwl/nx/issues/new/choose) or [on the Storybook GitHub page](https://github.com/storybookjs/storybook/issues/new/choose).
