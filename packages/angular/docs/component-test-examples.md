:::caution[Can I use component testing?]
Angular component testing with Nx requires **Cypress 13.0.0** or higher. Some projects need a later one:

- Projects without Zone.js need Cypress 15.8.0 or higher.
- Angular 22.1 and higher need Cypress 15.20.1 or higher.
- `@angular-devkit/build-angular` 22.2 and higher need Cypress 16.4.0 or higher.

Cypress runs Angular component tests through `@angular-devkit/build-angular`, so the workspace needs it installed.
:::

This generator is used to create a Cypress component test file for a given Angular component.

```shell
nx g @nx/angular:component-test --project=my-cool-angular-project --componentName=CoolBtnComponent --componentDir=src/cool-btn --componentFileName=cool-btn.component
```

Test file are generated with the `.cy.ts` suffix. this is to prevent colliding with any existing `.spec.` files contained in the project.

It's currently expected the generated `.cy.ts` file will live side by side with the component. It is also assumed the project is already setup for component testing. If it isn't, then you can run the [cypress-component-project generator](/nx-api/angular/generators/cypress-component-configuration) to set up the project for component testing.
