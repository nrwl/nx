#### Upgrade Angular to 22.2

Updates the Angular packages of an Angular 22.1 workspace to 22.2, unless the workspace uses Cypress component testing on a Cypress version below 16.4.

Angular 22.2 installs webpack-dev-server 6 through `@angular-devkit/build-angular`. Cypress runs Angular component tests with that webpack-dev-server from version 16.4, and earlier versions reject it ([cypress-io/cypress#34259](https://github.com/cypress-io/cypress/issues/34259)). The migration keeps the workspace on Angular 22.1 and reports why when a file in the workspace imports from `cypress/angular`, `@cypress/angular` or one of their variants, or from `@nx/angular/plugins/component-testing`, and the root `package.json` doesn't declare `cypress` or declares a Cypress below 16.4. The installed Cypress decides when it satisfies the declared range. Without a matching install, the declared range keeps Angular 22.1 only when it can't resolve to 16.4 or higher.

Module Federation builds that use `@module-federation/enhanced` need version 2.9.4 or higher with Angular 22.2, because earlier versions fail with the webpack versions Angular 22.2 installs. When the root `package.json` declares `@module-federation/enhanced` and the installed version is 0.21 or higher but below 2.9.4, the same `nx migrate` run updates it to 2.9.4 or higher. It also updates `@module-federation/runtime`, `@module-federation/sdk`, and `@module-federation/node` when the root `package.json` declares them. Update a version declared in another `package.json` by hand.

The migration updates only the packages that the root `package.json` declares, and a catalog reference is updated in the catalog. `@angular/core` is added to `dependencies` when the root doesn't declare it.

Nx 24.2 runs this migration again for workspaces that an earlier Nx version kept on Angular 22.1, including the ones it kept for Module Federation. For a workspace kept for its Cypress version, update Cypress to 16.4 or higher, then update the Angular packages to 22.2.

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
