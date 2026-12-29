#### Turn off the Playwright browser install in existing workspaces

`@nx/playwright/plugin` now infers a `playwright-install` task on the workspace root. The `e2e` tasks depend on it, so Nx installs the browsers before the tests run. It downloads all the default Playwright browsers unless you list the ones you need.

Existing workspaces already install the browsers another way, such as a step in the CI workflow. The migration sets `"installBrowsers": false` in each `@nx/playwright/plugin` entry in `nx.json` that doesn't configure the option, so nothing changes for them.

In agentic runs, an AI prompt then checks how the workspace installs the browsers today, in CI workflows and Nx Cloud launch templates. It turns the task back on only when the workspace has no CI configuration, when CI runs no Playwright targets, or when the task would install the same browsers. In the last case, it also sets `browsers` and `withDeps` to match. Otherwise it keeps `false` and reports why. It doesn't edit your CI configuration, and it lists the CI steps you have to keep.

To turn the task on yourself, remove `installBrowsers` or set it to an object. For the available options, see [Installing browsers](https://nx.dev/docs/technologies/test-tools/playwright/introduction#installing-browsers).

#### Sample code changes

##### Before

```json title="nx.json"
{
  "plugins": [
    {
      "plugin": "@nx/playwright/plugin",
      "options": {
        "targetName": "e2e"
      }
    }
  ]
}
```

##### After

```json title="nx.json"
{
  "plugins": [
    {
      "plugin": "@nx/playwright/plugin",
      "options": {
        "targetName": "e2e",
        "installBrowsers": false
      }
    }
  ]
}
```
