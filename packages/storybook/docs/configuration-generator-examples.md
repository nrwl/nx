---
title: Storybook configuration generator examples
description: This page contains examples for the @nx/storybook:configuration generator.
---

This is a framework-agnostic generator for setting up Storybook configuration for a project.

```bash
nx g @nx/storybook:configuration
```

:::tip[Storybook version]
New setups use Storybook 11. Workspaces with a dependency below what Storybook 11 supports, such as Angular 20 or Next.js 14, get Storybook 10. A workspace that already has Storybook keeps its major version. To upgrade it, follow the [Storybook 11 migration generator](/docs/technologies/test-tools/storybook/generators#migrate-11) guide.
:::

If you are using Angular, React, Next.js, Vue or React Native in your project, it's best to use the framework specific Storybook configuration generator:

- [React Storybook Configuration Generator](/nx-api/react/generators/storybook-configuration) (React and Next.js projects)

- [Angular Storybook Configuration Generator](/nx-api/angular/generators/storybook-configuration)

- [React Native Storybook Configuration Generator](/nx-api/react-native/generators/storybook-configuration)

- [Vue Storybook Configuration Generator](/nx-api/vue/generators/storybook-configuration)

If you are not using one of the framework-specific generators mentioned above, when running this generator you will be prompted to provide the following:

- The `name` of the project you want to generate the configuration for.
- The `uiFramework` you want to use. Supported values are:
  - `@storybook/angular`
  - `@storybook/html-webpack5`
  - `@storybook/nextjs`
  - `@storybook/preact-webpack5`
  - `@storybook/react-webpack5`
  - `@storybook/react-vite`
  - `@storybook/server-webpack5`
  - `@storybook/svelte-webpack5`
  - `@storybook/svelte-vite`
  - `@storybook/sveltekit`
  - `@storybook/vue-webpack5`
  - `@storybook/vue-vite`
  - `@storybook/vue3-webpack5`
  - `@storybook/vue3-vite`
  - `@storybook/web-components-webpack5`
  - `@storybook/web-components-vite`
- Whether you want to set up [Storybook interaction tests](https://storybook.js.org/docs/angular/writing-tests/interaction-testing) (`interactionTests`). If you choose `yes`, Nx sets up [`@storybook/addon-vitest`](https://storybook.js.org/docs/writing-tests/integrations/vitest-addon) on Storybook 11 for frameworks that use the Vite builder, and the [Storybook test runner](https://storybook.js.org/docs/writing-tests/integrations/test-runner) on Storybook 10 and earlier. `@nx/storybook/plugin` then infers a `test-storybook` target that runs them. You can read more about this in the [Nx Storybook interaction tests documentation page](/docs/kb/storybook-interaction-tests).

You must provide a `name` and a `uiFramework` for the generator to work.

You can read more about how this generator works, in the [Storybook package overview page](/nx-api/storybook#generating-storybook-configuration).

## Examples

### Generate Storybook configuration using JavaScript

```bash
nx g @nx/storybook:configuration ui --uiFramework=@storybook/web-components-vite --tsConfiguration=false
```

By default, our generator generates TypeScript Storybook configuration files. You can choose to use JavaScript for the Storybook configuration files of your project (the files inside the `.storybook` directory, eg. `.storybook/main.js`).
