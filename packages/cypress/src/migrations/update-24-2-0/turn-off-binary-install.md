#### Turn off the Cypress binary install in existing workspaces

`@nx/cypress/plugin` now infers a `cypress-install` task on the workspace root. The `e2e`, `component-test` and `open-cypress` tasks depend on it, so Nx runs `cypress install` before they start.

Existing workspaces already install the Cypress binary another way, such as the package install or a step in the CI workflow. The migration sets `"installBinary": false` in each `@nx/cypress/plugin` entry in `nx.json` that doesn't configure the option, so nothing changes for them.

In agentic runs, an AI prompt then checks how the workspace installs the binary today, in CI workflows and Nx Cloud launch templates. It turns the task back on only when the workspace has no CI configuration, when CI runs no Cypress targets, or when the task would install the same binary in the same place. Otherwise it keeps `false` and reports why. It doesn't edit your CI configuration, and it lists the CI steps that the task makes redundant.

To turn the task on yourself, remove `installBinary`.

#### Sample code changes

##### Before

```json title="nx.json"
{
  "plugins": [
    {
      "plugin": "@nx/cypress/plugin",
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
      "plugin": "@nx/cypress/plugin",
      "options": {
        "targetName": "e2e",
        "installBinary": false
      }
    }
  ]
}
```
