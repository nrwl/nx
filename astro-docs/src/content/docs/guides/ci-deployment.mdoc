---
title: 'Prepare Applications for Deployment via CI'
description: 'Learn how to generate package.json and pruned lock files for your Nx applications to optimize container-based deployments in CI environments.'
filter: 'type:Guides'
---

{% aside type="note" title="Using TS Solution Setup?" %}
If your workspace uses TS project references (the default for new workspaces), use the [prune workflow](/docs/kb/deploying-node-projects) instead. The `generatePackageJson` approach below applies to workspaces without TS Solution Setup.
{% /aside %}

A common approach to deploying applications is via docker containers. Some applications can be built into bundles that are environment agnostic, while others depend on OS-specific packages being installed. For these situations, having just bundled code is not enough, we also need to have `package.json`.

Nx supports the generation of the project's `package.json` by identifying all the project's dependencies. The generated `package.json` is created next to the built artifacts (usually at `dist/apps/name-of-the-app`).

Additionally, we should generate pruned lock file according to the generated `package.json`. This makes the installation in the container significantly faster as we only need to install a subset of the packages.

Nx offers two varieties of Webpack plugin which can be used to generate `package.json`.

## Basic plugin configuration

`@nx/webpack/plugin` plugin is compatible with a conventional webpack configuration setup which offers a smooth integration with the Webpack CLI.
It is configured in the `plugins` array in `nx.json`.

```json
// nx.json
{
  "plugins": [
    {
      "plugin": "@nx/webpack/plugin",
      "options": {
        "buildTargetName": "build",
        "serveTargetName": "serve",
        "serveStaticTargetName": "serve-static",
        "previewTargetName": "preview"
      }
    }
  ]
}
```

Where `build`, `serve`, `serve-static` and `preview` in conjunction with your `webpack.config.js` are the names of the targets that are used to _build_, _serve_, and _preview_ the application respectively.

### NxAppWebpackPlugin

The [`NxAppWebpackPlugin`](/docs/kb/webpack-plugins#nxappwebpackplugin) plugin takes a `main` entry file and produces a bundle in the output directory as defined in `output.path`. You can also pass the `index` option if it is a web app, which will handle outputting scripts and stylesheets in the output file.

To generate a `package.json` we would declare it in the plugin options.

```js
// apps/acme/app/webpack.config.js
const { NxAppWebpackPlugin } = require('@nx/webpack/app-plugin');
const { join } = require('path');

module.exports = {
  output: {
    path: join(__dirname, '../../dist/apps/acme'),
  },
  devServer: {
    port: 4200,
  },
  plugins: [
    new NxAppWebpackPlugin({
      tsConfig: './tsconfig.app.json',
      compiler: 'swc',
      main: './src/main.tsx',
      index: '.src/index.html',
      styles: ['./src/styles.css'],
      generatePackageJson: true,
    }),
  ],
};
```

## Programmatic usage

If you are using a custom setup that does not support the creation of a `package.json` or a lock
file, you can still use Nx to generate them with functions exported from `@nx/js`:

{% tabs syncKey="nx-version" %}

{% tabitem label="Nx >= 23.2" %}

Use the `createPackageJson` and `generatePrunedDeployOutput` functions:

{% tabs %}

{% tabitem label="Custom script" %}

If you need to use a custom script, to build your application it should look similar to the
following:

```javascript
// scripts/create-package-json.js
const {
  createProjectGraphAsync,
  detectPackageManager,
  writeJsonFile,
} = require('@nx/devkit');
const { createPackageJson, generatePrunedDeployOutput } = require('@nx/js');

async function main() {
  const outputDir = 'dist'; // You can replace this with the output directory you want to use
  // Detect the package manager you are using (npm, yarn, pnpm, bun)
  const pm = detectPackageManager();
  const projectGraph = await createProjectGraphAsync();
  const projectName = '<project-name>';
  const packageJson = createPackageJson(projectName, projectGraph, {
    isProduction: true, // Used to strip any non-prod dependencies
  });

  // Writes the pruned lock file and any install-time artifacts it needs.
  // Mutates "packageJson", so write the manifest after it.
  generatePrunedDeployOutput(
    packageJson,
    projectGraph,
    projectGraph.nodes[projectName].data.root,
    { outputDirectory: outputDir, packageManager: pm }
  );

  writeJsonFile(`${outputDir}/package.json`, packageJson);

  //... Any additional steps you want to run
}

main();
```

Then to run the script, update your `package.json` to include the following:

```json
// package.json
{
  "scripts": {
    "copy-package-json": "node scripts/create-package-json.js",
    "custom-build": "nx build && npm run copy-package-json"
  }
}
```

Now, you can run `npm run custom-build` to build your application and generate the `package.json`
and lock file.

You can replace _npm_ with _yarn_, _pnpm_, or _bun_ if you are using those package managers.

{% /tabitem %}

{% tabitem label="Custom executor" %}

```typescript
// Custom executor
import { Schema } from './schema';
import { createPackageJson, generatePrunedDeployOutput } from '@nx/js';
import {
  detectPackageManager,
  ExecutorContext,
  writeJsonFile,
} from '@nx/devkit';

export default async function buildExecutor(
  options: Schema,
  context: ExecutorContext
) {
  // ...your executor code
  const packageManager = detectPackageManager();

  const packageJson = createPackageJson(
    context.projectName,
    context.projectGraph,
    {
      root: context.root,
      isProduction: true, // We want to strip any non-prod dependencies
    }
  );

  // do any additional manipulations to "package.json" here

  // Writes the pruned lock file and any install-time artifacts it needs.
  // Mutates "packageJson", so write the manifest after it.
  generatePrunedDeployOutput(
    packageJson,
    context.projectGraph,
    context.projectGraph.nodes[context.projectName].data.root,
    {
      outputDirectory: options.outputPath,
      packageManager,
      workspaceRoot: context.root,
    }
  );

  writeJsonFile(`${options.outputPath}/package.json`, packageJson);

  // any subsequent executor code
}
```

{% /tabitem %}
{% /tabs %}

`generatePrunedDeployOutput` supports npm, yarn, and pnpm.
Since Nx 24.1, it also supports Bun workspaces on the text `bun.lock`.
Before Nx 24.1, or with the binary `bun.lockb`, the function warns and the output keeps
only the `package.json`.

`generatePrunedDeployOutput` doesn't rewrite `workspace:` dependencies or copy workspace libraries
into the output.
Use the `@nx/js:prune-lockfile` and `@nx/js:copy-workspace-modules` executors for that.

{% /tabitem %}

{% tabitem label="Nx < 23.2" %}

Use the `createPackageJson` and `createLockFile` functions:

{% tabs %}

{% tabitem label="Custom script" %}

If you need to use a custom script, to build your application it should look similar to the following:

```javascript
// scripts/create-package-json.js
const {
  createProjectGraphAsync,
  detectPackageManager,
  writeJsonFile,
} = require('@nx/devkit');
const {
  createLockFile,
  createPackageJson,
  getLockFileName,
} = require('@nx/js');
const { writeFileSync } = require('fs');

async function main() {
  const outputDir = 'dist'; // You can replace this with the output directory you want to use
  // Detect the package manager you are using (npm, yarn, pnpm, bun)
  const pm = detectPackageManager();
  const projectGraph = await createProjectGraphAsync();
  const projectName = '<project-name>';
  const packageJson = createPackageJson(projectName, projectGraph, {
    isProduction: true, // Used to strip any non-prod dependencies
  });

  const lockFile = createLockFile(
    packageJson,
    projectGraph,
    detectPackageManager()
  );

  const lockFileName = getLockFileName(pm);

  writeJsonFile(`${outputDir}/package.json`, packageJson);
  writeFileSync(`${outputDir}/${lockFileName}`, lockFile, {
    encoding: 'utf8',
  });

  //... Any additional steps you want to run
}

main();
```

Then to run the script, update your `package.json` to include the following:

```json
// package.json
{
  "scripts": {
    "copy-package-json": "node scripts/create-package-json.js",
    "custom-build": "nx build && npm run copy-package-json"
  }
}
```

Now, you can run `npm run custom-build` to build your application and generate the `package.json` and lock file.

You can replace _npm_ with _yarn_, _pnpm_, or _bun_ if you are using those package managers.

{% /tabitem %}

{% tabitem label="Custom executor" %}

```typescript
// Custom executor
import { Schema } from './schema';
import { createPackageJson, createLockFile, getLockFileName } from '@nx/js';
import { writeFileSync } from 'fs';
import {
  detectPackageManager,
  ExecutorContext,
  writeJsonFile,
} from '@nx/devkit';

export default async function buildExecutor(
  options: Schema,
  context: ExecutorContext
) {
  // ...your executor code
  const packageManager = detectPackageManager();

  const packageJson = createPackageJson(
    context.projectName,
    context.projectGraph,
    {
      root: context.root,
      isProduction: true, // We want to strip any non-prod dependencies
    }
  );

  // do any additional manipulations to "package.json" here

  const lockFile = createLockFile(
    packageJson,
    context.projectGraph,
    packageManager
  );
  const lockFileName = getLockFileName(packageManager);
  writeJsonFile(`${options.outputPath}/package.json`, packageJson);
  writeFileSync(`${options.outputPath}/${lockFileName}`, lockFile, {
    encoding: 'utf-8',
  });

  // any subsequent executor code
}
```

{% /tabitem %}
{% /tabs %}

`createLockFile` supports npm, yarn, and pnpm.
For Bun, it logs a message and returns an empty string, so skip the lock file write and run
`bun install` in the output directory instead.

{% /tabitem %}
{% /tabs %}

{% aside type="note" %}
**What about Vite?**

Vite is a build tool that is great for development, and we want to make sure that it is also great for production. We are working on an `NxVitePlugin` plugin for Vite that will have parity with the `NxWebpackPlugin`. Stay tuned for updates.
{% /aside %}
