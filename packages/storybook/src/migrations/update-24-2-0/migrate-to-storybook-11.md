#### Migrate to Storybook 11

In workspaces on Storybook 10, this migration runs the `@nx/storybook:migrate-11` generator.

Storybook 11 removed `@storybook/test-runner`. When the workspace uses it, the generator first moves every Storybook project's interaction tests to `@storybook/addon-vitest`, as `nx g @nx/storybook:convert-to-vitest-addon` does. It points the `test-storybook` targets Nx generated for the test runner at the new Vitest config. It then removes `@storybook/test-runner` from the root `package.json` and the Storybook projects' `package.json` files, and installs. It lists the targets and `package.json` scripts that still mention `test-storybook`. The ones that run the test runner fail until you update them. Commands outside project configurations, `nx.json` and `package.json`, such as CI configuration, aren't listed.

The generator then runs the Storybook upgrade command (`storybook@11 upgrade --yes`), which updates the Storybook packages to version 11, installs them, and applies the automigrations Storybook selects by default. Outside CI, one of them can add Storybook's skills for AI agents and a Storybook section to `AGENTS.md`.

It then fixes two things that make Nx tasks fail on Storybook 11:

- Storybook 11 no longer accepts `--preview-url`. The migration removes the `preview-url` option that `convert-to-inferred` wrote: on the inferred Storybook targets of projects that `@nx/storybook/plugin` covers, and in `targetDefaults` entries filtered to that plugin. It also removes the `previewUrl` option of `@storybook/angular:start-storybook` and `@storybook/angular:build-storybook` targets. It lists every command, `args` value, `package.json` script and other option that still passes it, and leaves them unchanged.
- It turns off the `storybook/no-uninstalled-addons` ESLint rule for `.storybook/main.*` files in each ESLint config that the upgrade added `eslint-plugin-storybook` to. The rule reads the `package.json` in the directory ESLint runs from, and fails in projects that don't have one.

The migration leaves Storybook on version 10 and lists what to fix in these cases:

- A Storybook project can't move to `@storybook/addon-vitest`. The migration changes no files. This happens when the project's framework uses webpack. Move it to a framework that uses the Vite builder, or stop using the test runner and remove `@storybook/test-runner`. It also happens when Nx can't read the `addons` list in the project's `.storybook/main.*`. Nx reads `export default {...}`, `const config = {...}; export default config;` and `export default defineMain({...})` with `defineMain` imported from the framework's `/node` entry. Register `@storybook/addon-vitest` as a string in that list, or convert the project by hand. Then run `nx g @nx/storybook:migrate-11`. To keep the test runner, stay on Storybook 10.
- The install after the test runner's removal fails, or another package still installs `@storybook/test-runner`.
- Storybook refuses the upgrade, for example because an installed package is older than it supports, such as React 17, or on Node.js older than 22.12. If the migration replaced the test runner first, the conversion stays in place on Storybook 10. The interaction tests run with `@storybook/addon-vitest` once you finish the steps the migration lists, such as installing the Playwright browser. Fix the problems Storybook reports, then run `nx g @nx/storybook:migrate-11`.

#### Sample code changes

##### Before

The workspace registers `@nx/storybook/plugin` in `nx.json` with its default target names.

```json title="apps/app1/project.json"
{
  "targets": {
    "storybook": {
      "options": {
        "port": 4400,
        "preview-url": "http://localhost:4400/iframe.html"
      }
    },
    "test-storybook": {
      "executor": "nx:run-commands",
      "options": {
        "command": "test-storybook -c apps/app1/.storybook --url=http://localhost:4400"
      }
    }
  }
}
```

```js title="apps/app1/eslint.config.mjs"
import baseConfig from '../../eslint.config.mjs';

export default [...baseConfig];
```

##### After

Because the workspace uses the test runner, the migration also adds `@storybook/addon-vitest` to the `addons` list in `apps/app1/.storybook/main.ts` and writes `apps/app1/vitest.storybook.config.mts`. The Storybook upgrade adds the `eslint-plugin-storybook` import and its recommended config. The migration adds the override after them.

```json title="apps/app1/project.json"
{
  "targets": {
    "storybook": {
      "options": {
        "port": 4400
      }
    },
    "test-storybook": {
      "command": "vitest run --config vitest.storybook.config.mts --passWithNoTests",
      "options": {
        "cwd": "apps/app1"
      }
    }
  }
}
```

```js title="apps/app1/eslint.config.mjs"
import storybook from 'eslint-plugin-storybook';
import baseConfig from '../../eslint.config.mjs';

export default [
  ...baseConfig,
  ...storybook.configs['flat/recommended'],
  {
    files: ['**/.storybook/main.@(js|cjs|mjs|ts)'],
    rules: {
      'storybook/no-uninstalled-addons': 'off',
    },
  },
];
```
