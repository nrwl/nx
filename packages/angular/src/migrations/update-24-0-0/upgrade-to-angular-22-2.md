#### Upgrade Angular to 22.2

Updates the Angular packages of an Angular 22.1 workspace to 22.2, unless the workspace uses webpack Module Federation in an Angular project, or Cypress component testing on a Cypress version below 16.4.

Angular 22.2 installs webpack 5.111 and webpack-dev-server 6 through `@angular-devkit/build-angular`. Cypress runs Angular component tests with that webpack-dev-server from version 16.4, and earlier versions reject it ([cypress-io/cypress#34259](https://github.com/cypress-io/cypress/issues/34259)). Module Federation builds fail on that webpack ([module-federation/core#5077](https://github.com/module-federation/core/issues/5077)). The migration keeps the workspace on Angular 22.1 and reports why when it finds either of these:

- An import from `cypress/angular`, `@cypress/angular` or one of their variants, or from `@nx/angular/plugins/component-testing`, in any file of the workspace, when the root `package.json` doesn't declare `cypress` or the Cypress it declares is below 16.4. The installed Cypress decides when it satisfies the declared range. Without a matching install, the declared range keeps Angular 22.1 only when it can't resolve to 16.4 or higher.
- An import from `@module-federation/enhanced`, `@module-federation/node`, `@nx/module-federation`, `@nx/angular/mf` or `@nx/angular/module-federation` in the webpack config of an Angular project.

An Angular project is one with an `@nx/angular` webpack or Module Federation executor, an `@angular-builders/custom-webpack` builder or an `ngx-build-plus` builder. Targets are read from `project.json`, including executors inherited from `targetDefaults`, and from every `angular.json`. The migration reads the webpack configs these targets reference, the `webpack*` and `module-federation.config` files in the project root, and every file they import through a relative path. When a config imports something the migration cannot follow, such as a path alias or a workspace package, a Module Federation import anywhere in the workspace also keeps Angular 22.1.

Rspack builds, Native Federation and `@angular-architects/module-federation` don't hold the update. The last one uses the container plugin built into webpack, which works with webpack 5.111.

The migration updates only the packages that the root `package.json` declares, and a catalog reference is updated in the catalog. `@angular/core` is added to `dependencies` when the root doesn't declare it.

Nx 24.2 runs this migration again for workspaces that an earlier Nx version kept on Angular 22.1. For a workspace kept for its Cypress version, update Cypress to 16.4 or higher, then update the Angular packages to 22.2. A later Nx migration updates a workspace kept for Module Federation once the upstream issue is fixed.

#### Examples

##### Before

```jsonc title="package.json"
{
  "dependencies": {
    "@angular/common": "~22.1.0",
    "@angular/core": "~22.1.0",
  },
  "devDependencies": {
    "@angular/cli": "~22.1.0",
    "@angular-devkit/build-angular": "~22.1.0",
  },
}
```

##### After

```jsonc title="package.json"
{
  "dependencies": {
    "@angular/common": "~22.2.0",
    "@angular/core": "~22.2.0",
  },
  "devDependencies": {
    "@angular/cli": "~22.2.0",
    "@angular-devkit/build-angular": "~22.2.0",
  },
}
```
