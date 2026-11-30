:::caution[Can I use component testing?]
Cypress officially supports these Angular versions for component testing:

- Angular 20: Cypress 15.0.0 or higher, below 16. Cypress 16 runs Angular 20 with a warning but doesn't support it.
- Angular 21: Cypress 15.8.0 or higher.
- Angular 22: Cypress 16.0.0 or higher. With `@angular-devkit/build-angular` 22.2 and higher, Cypress 16.4.0 or higher.

Projects without Zone.js need Cypress 15.8.0 or higher.

Cypress runs Angular component tests through `@angular-devkit/build-angular`, so the workspace needs it installed.
:::

This generator is used to create a Cypress component test file for a given Angular component.

```shell
nx g @nx/angular:component-test --project=my-cool-angular-project --componentName=CoolBtnComponent --componentDir=src/cool-btn --componentFileName=cool-btn.component
```

Test file are generated with the `.cy.ts` suffix. this is to prevent colliding with any existing `.spec.` files contained in the project.

It's currently expected the generated `.cy.ts` file will live side by side with the component. It is also assumed the project is already setup for component testing. If it isn't, then you can run the [cypress-component-project generator](/nx-api/angular/generators/cypress-component-configuration) to set up the project for component testing.
