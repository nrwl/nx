#### Add the pnpm version to the inputs of `@nx/js:copy-workspace-modules` targets

The `@nx/js:copy-workspace-modules` executor rewrites a copied library's `link:` dependencies that point outside the workspace packages. pnpm versions disagree on which directory those paths are relative to, so the executor picks the form from the workspace's pnpm version. The boundaries are pnpm 11.28.7 and 12.8.0.

Nothing in the target's default hash covers that version. After a pnpm upgrade, a cache replay could restore the form the new version rejects.

In pnpm workspaces, the migration adds two inputs: the root `packageManager` field, and a `runtime` probe of the installed pnpm version, which covers workspaces that don't pin one. Both are added even under a pin, because the migration runs once and the pin can be removed later. They go on the target's own `inputs` when it declares them, otherwise on the `targetDefaults` entry it inherits `inputs` from. A target with neither gets the Nx defaults spelled out first. Inputs the target already hashes aren't added again.

#### Sample code changes

##### Before

```json title="apps/app1/project.json"
{
  "targets": {
    "copy-workspace-modules": {
      "executor": "@nx/js:copy-workspace-modules"
    }
  }
}
```

##### After

```json title="apps/app1/project.json"
{
  "targets": {
    "copy-workspace-modules": {
      "executor": "@nx/js:copy-workspace-modules",
      "inputs": [
        "default",
        "^default",
        {
          "json": "{workspaceRoot}/package.json",
          "fields": ["packageManager"]
        },
        {
          "runtime": "node -e \"try{console.log('pnpm '+require('child_process').execSync('pnpm --version',{stdio:['ignore','pipe','ignore'],env:{...process.env,PNPM_CONFIG_STORE_DIR:require('os').homedir()+'/.cache/nx-pnpm-store'}}).toString().trim())}catch{console.log('pnpm unavailable')}\""
        }
      ]
    }
  }
}
```
