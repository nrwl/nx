import { updateJson, writeJson, type Tree } from '@nx/devkit/generators';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { assertCypressComponentTestingSupport } from './assert-cypress-component-testing-support';

describe('assertCypressComponentTestingSupport', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  function setVersions(versions: Record<string, string>) {
    updateJson(tree, 'package.json', (json) => ({
      ...json,
      dependencies: { ...json.dependencies, ...versions },
    }));
  }

  it('throws when Angular is 22.1 and Cypress is below 15.20.1', () => {
    setVersions({ '@angular/core': '~22.1.0', cypress: '15.20.0' });

    expect(() => assertCypressComponentTestingSupport(tree)).toThrow(
      /requires Cypress 15\.20\.1 or higher.*Found Cypress 15\.20\.0/
    );
  });

  it.each([
    ['~22.2.0', '~16.3.0'],
    ['~23.0.0', '^15.20.1'],
    ['~22.2.0', 'npm:cypress@~16.3.0'],
  ])(
    'throws when Angular is `%s` and the Cypress range `%s` can only resolve below 16.4.0',
    (angular, cypress) => {
      setVersions({ '@angular/core': angular, cypress });

      expect(() => assertCypressComponentTestingSupport(tree)).toThrow(
        `Cypress Component Testing with Angular 22.2 and higher requires Cypress 16.4.0 or higher. Found Cypress ${cypress}.`
      );
    }
  );

  it('throws when Angular is 22.2 and the installed Cypress is below 16.4.0', () => {
    setVersions({ '@angular/core': '~22.2.0', cypress: '^16.0.0' });
    installCypress('16.3.0');

    expect(() => assertCypressComponentTestingSupport(tree)).toThrow(
      /requires Cypress 16\.4\.0 or higher\. Found Cypress 16\.3\.0\./
    );
  });

  it('does not throw when Angular is 22.2 and the installed Cypress is 16.4.0', () => {
    setVersions({ '@angular/core': '~22.2.0', cypress: '^16.0.0' });
    installCypress('16.4.0');

    expect(() => assertCypressComponentTestingSupport(tree)).not.toThrow();
  });

  it('does not throw when Angular is 22.2 and Cypress is not declared', () => {
    setVersions({ '@angular/core': '~22.2.0' });

    expect(() => assertCypressComponentTestingSupport(tree)).not.toThrow();
  });

  it.each([
    ['~22.0.0', '~22.2.0'],
    ['~22.1.0', '~22.2.0'],
  ])(
    'throws when Angular is `%s`, build-angular is `%s` and Cypress is below 16.4.0',
    (angular, buildAngular) => {
      setVersions({
        '@angular/core': angular,
        '@angular-devkit/build-angular': buildAngular,
        cypress: '~16.3.0',
      });

      expect(() => assertCypressComponentTestingSupport(tree)).toThrow(
        /requires Cypress 16\.4\.0 or higher/
      );
    }
  );

  it('does not throw when Angular is 22.2, build-angular is 22.1 and Cypress is below 16.4.0', () => {
    setVersions({
      '@angular/core': '~22.2.0',
      '@angular-devkit/build-angular': '~22.1.0',
      cypress: '~16.3.0',
    });

    expect(() => assertCypressComponentTestingSupport(tree)).not.toThrow();
  });

  it.each(['~15.17.0', '^14.0.0'])(
    'throws when the Cypress range `%s` can only resolve below 15.20.1',
    (cypress) => {
      setVersions({ '@angular/core': '~22.1.0', cypress });

      expect(() => assertCypressComponentTestingSupport(tree)).toThrow(
        /requires Cypress 15\.20\.1 or higher/
      );
    }
  );

  it.each(['^15.17.0', '^15.20.0', '^15.20.1', '^16.0.0'])(
    'does not throw when the Cypress range `%s` can resolve 15.20.1 or higher',
    (cypress) => {
      setVersions({ '@angular/core': '~22.1.0', cypress });

      expect(() => assertCypressComponentTestingSupport(tree)).not.toThrow();
    }
  );

  function installCypress(version: string) {
    writeJson(tree, 'node_modules/cypress/package.json', {
      name: 'cypress',
      version,
    });
  }

  it.each(['15.17.0', '15.20.0'])(
    'throws when the installed Cypress %s satisfies a range spanning the floor',
    (installed) => {
      setVersions({ '@angular/core': '~22.1.0', cypress: '>=15.0.0 <17' });
      installCypress(installed);

      expect(() => assertCypressComponentTestingSupport(tree)).toThrow(
        new RegExp(
          `requires Cypress 15\\.20\\.1 or higher.*Found Cypress ${installed}`
        )
      );
    }
  );

  it.each(['15.20.1', '16.0.0'])(
    'does not throw when the installed Cypress %s satisfies a range spanning the floor',
    (installed) => {
      setVersions({ '@angular/core': '~22.1.0', cypress: '>=15.0.0 <17' });
      installCypress(installed);

      expect(() => assertCypressComponentTestingSupport(tree)).not.toThrow();
    }
  );

  it('does not throw for a range spanning the floor when Cypress is not installed', () => {
    setVersions({ '@angular/core': '~22.1.0', cypress: '>=15.0.0 <17' });

    expect(() => assertCypressComponentTestingSupport(tree)).not.toThrow();
  });

  it('ignores an installed Cypress that does not satisfy the declared range', () => {
    setVersions({ '@angular/core': '~22.1.0', cypress: '^15.20.1' });
    installCypress('15.17.0');

    expect(() => assertCypressComponentTestingSupport(tree)).not.toThrow();
  });

  it('does not throw when Cypress is not installed and the version to install is supported', () => {
    setVersions({ '@angular/core': '~22.1.0' });

    expect(() => assertCypressComponentTestingSupport(tree)).not.toThrow();
  });

  it('does not throw when Angular is below 22.1', () => {
    setVersions({ '@angular/core': '~22.0.0', cypress: '15.20.0' });

    expect(() => assertCypressComponentTestingSupport(tree)).not.toThrow();
  });

  it('does not throw when the Angular range lists its upper bound first and is capped below 22.1', () => {
    setVersions({ '@angular/core': '<22.1 >=22.0', cypress: '15.20.0' });

    expect(() => assertCypressComponentTestingSupport(tree)).not.toThrow();
  });

  it.each([
    ['22.0.5', false],
    ['22.1.0', true],
    ['22.1.0-next.1', true],
  ])(
    'reads the installed Angular %s when it satisfies a range spanning 22.1 (throws: %s)',
    (installed, throws) => {
      setVersions({ '@angular/core': '>=22.0.0 <23', cypress: '15.20.0' });
      writeJson(tree, 'node_modules/@angular/core/package.json', {
        name: '@angular/core',
        version: installed,
      });

      if (throws) {
        expect(() => assertCypressComponentTestingSupport(tree)).toThrow(
          /requires Cypress 15\.20\.1 or higher/
        );
      } else {
        expect(() => assertCypressComponentTestingSupport(tree)).not.toThrow();
      }
    }
  );

  it('does not throw when Angular is not installed', () => {
    setVersions({ cypress: '15.20.0' });

    expect(() => assertCypressComponentTestingSupport(tree)).not.toThrow();
  });

  it.each(['latest', 'next'])(
    'does not throw when Angular is `%s`',
    (distTag) => {
      setVersions({ '@angular/core': distTag, cypress: '15.20.0' });

      expect(() => assertCypressComponentTestingSupport(tree)).not.toThrow();
    }
  );

  it.each(['latest', 'next', 'file:../cypress'])(
    'does not throw when Cypress is `%s` and not installed',
    (declared) => {
      setVersions({ '@angular/core': '~22.1.0', cypress: declared });

      expect(() => assertCypressComponentTestingSupport(tree)).not.toThrow();
    }
  );

  it.each(['latest', 'next', 'file:../cypress'])(
    'throws when Cypress is `%s` and the installed version is below 15.20.1',
    (declared) => {
      setVersions({ '@angular/core': '~22.1.0', cypress: declared });
      installCypress('15.17.0');

      expect(() => assertCypressComponentTestingSupport(tree)).toThrow(
        /requires Cypress 15\.20\.1 or higher.*Found Cypress 15\.17\.0/
      );
    }
  );

  it.each(['latest', 'next', 'file:../cypress'])(
    'does not throw when Cypress is `%s` and the installed version meets 15.20.1',
    (declared) => {
      setVersions({ '@angular/core': '~22.1.0', cypress: declared });
      installCypress('16.0.0');

      expect(() => assertCypressComponentTestingSupport(tree)).not.toThrow();
    }
  );
});
