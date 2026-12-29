import {
  checkFilesExist,
  configureCypressComponentTesting,
  cleanupProject,
  createFile,
  newProject,
  runCLI,
  uniq,
  updateFile,
  updateJson,
  cypressTaskEnv,
  shouldRunCypressTests,
} from '@nx/e2e-utils';

describe('React Cypress Component Tests', () => {
  let projectName: string;
  const appName = uniq('cy-react-app');
  const usedInAppLibName = uniq('cy-react-lib');
  const buildableLibName = uniq('cy-react-buildable-lib');

  beforeAll(async () => {
    projectName = newProject({
      name: uniq('cy-react'),
      packages: ['@nx/react', '@nx/webpack', '@nx/jest', '@nx/cypress'],
    });

    runCLI(
      `generate @nx/react:app apps/${appName} --bundler=webpack --no-interactive`
    );

    updateJson('nx.json', (json) => ({
      ...json,
      generators: {
        ...json.generators,
        '@nx/react': {
          library: {
            unitTestRunner: 'jest',
          },
        },
      },
    }));

    runCLI(
      `generate @nx/react:component apps/${appName}/src/app/fancy-cmp/fancy-cmp --no-interactive`
    );
    runCLI(
      `generate @nx/react:lib libs/${usedInAppLibName} --no-interactive --unitTestRunner=jest`
    );
    runCLI(
      `generate @nx/react:component libs/${usedInAppLibName}/src/lib/btn/btn --export --no-interactive`
    );
    // makes sure custom webpack is loading
    createFile(
      `apps/${appName}/src/assets/demo.svg`,
      `
<svg version="1.1"
     width="300" height="200"
     xmlns="http://www.w3.org/2000/svg">
  <rect width="100%" height="100%" fill="aliceblue" />
  <circle cx="150" cy="100" r="80" fill="blue" />
  <text x="150" y="125" font-size="60" text-anchor="middle" fill="white">nrwl</text>
</svg>
`
    );
    updateFile(
      `libs/${usedInAppLibName}/src/lib/btn/btn.tsx`,
      `
import styles from './btn.module.css';

/* eslint-disable-next-line */
export interface BtnProps {
    text: string
}

export function Btn(props: BtnProps) {
  return (
    <div className={styles['container']}>
      <h1>Welcome to Btn!</h1>
      <button className="text-green-500">{props.text}</button>
    </div>
  );
}

export default Btn;
`
    );

    updateFile(
      `apps/${appName}/src/app/app.tsx`,
      `
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import styles from './app.module.css';
import logo from '../assets/demo.svg';
import { Btn } from '@${projectName}/${usedInAppLibName}';

export function App() {
  return (
    <>
      <Btn  text={'I am the app'}/>
      <img src={logo} alt="logo" />
    </>
  );
}

export default App;`
    );

    runCLI(
      `generate @nx/react:lib libs/${buildableLibName} --buildable --no-interactive --unitTestRunner=jest`
    );
    runCLI(
      `generate @nx/react:component libs/${buildableLibName}/src/lib/input/input --export --no-interactive`
    );

    checkFilesExist(`libs/${buildableLibName}/src/lib/input/input.tsx`);
    updateFile(
      `libs/${buildableLibName}/src/lib/input/input.tsx`,
      `
    import styles from './input.module.css';

/* eslint-disable-next-line */
export interface InputProps {
    readOnly: boolean
}

export function Input(props: InputProps) {
  return (
      <label className="text-green-500">Email:
        <input className="border-blue-500" type="email" readOnly={props.readOnly}/>
      </label>
  );
}

export default Input;
`
    );
    createFile('libs/assets/data.json', JSON.stringify({ data: 'data' }));
    updateFile(`apps/${appName}/webpack.config.js`, (content) =>
      content.replace(
        'assets: [',
        `assets: [{ glob: '**/*', input: 'libs/assets', output: 'assets' }, `
      )
    );
  });

  afterAll(() => {
    cleanupProject();
  });

  it('should test app', async () => {
    runCLI(
      `generate @nx/react:cypress-component-configuration --project=${appName} --generate-tests`
    );
    if (await shouldRunCypressTests()) {
      const componentTestArgs = await configureCypressComponentTesting(
        `apps/${appName}/cypress.config.ts`
      );
      expect(
        runCLI(`component-test ${appName} ${componentTestArgs}`, {
          env: cypressTaskEnv(),
        })
      ).toContain('All specs passed!');
    }
  }, 300_000);

  it('should successfully component test lib being used in app', async () => {
    runCLI(
      `generate @nx/react:cypress-component-configuration --project=${usedInAppLibName} --generate-tests`
    );
    if (await shouldRunCypressTests()) {
      const componentTestArgs = await configureCypressComponentTesting(
        `libs/${usedInAppLibName}/cypress.config.ts`
      );
      expect(
        runCLI(`component-test ${usedInAppLibName} ${componentTestArgs}`, {
          env: cypressTaskEnv(),
        })
      ).toContain('All specs passed!');
    }
  }, 300_000);

  it('should successfully component test lib being used in app using babel compiler', async () => {
    runCLI(
      `generate @nx/react:cypress-component-configuration --project=${usedInAppLibName} --generate-tests`
    );
    updateFile(`libs/${usedInAppLibName}/cypress.config.ts`, (content) => {
      // apply babel compiler
      return content.replace(
        'nxComponentTestingPreset(__filename)',
        'nxComponentTestingPreset(__filename, {compiler: "babel"})'
      );
    });
    if (await shouldRunCypressTests()) {
      const componentTestArgs = await configureCypressComponentTesting(
        `libs/${usedInAppLibName}/cypress.config.ts`
      );
      expect(
        runCLI(`component-test ${usedInAppLibName} ${componentTestArgs}`, {
          env: cypressTaskEnv(),
        })
      ).toContain('All specs passed!');
    }
  }, 300_000);

  it('should test buildable lib not being used in app', async () => {
    createFile(
      `libs/${buildableLibName}/src/lib/input/input.cy.tsx`,
      `
import * as React from 'react'
import Input from './input'


describe(Input.name, () => {
  it('renders', () => {
    cy.mount(<Input readOnly={false} />)
    cy.get('label').should('have.css', 'color', 'rgb(0, 0, 0)');
  })
  it('should be read only', async () => {
    cy.mount(<Input readOnly={true}/>)
    cy.get('input').should('have.attr', 'readonly');
  })
});
`
    );

    runCLI(
      `generate @nx/react:cypress-component-configuration --project=${buildableLibName} --generate-tests --build-target=${appName}:build`
    );

    if (await shouldRunCypressTests()) {
      const componentTestArgs = await configureCypressComponentTesting(
        `libs/${buildableLibName}/cypress.config.ts`
      );
      expect(
        runCLI(`component-test ${buildableLibName} ${componentTestArgs}`, {
          env: cypressTaskEnv(),
        })
      ).toContain('All specs passed!');
    }
  }, 300_000);

  it('should work with async webpack config', async () => {
    createFile(
      `apps/${appName}/webpack.config.js`,
      `
        const { NxAppWebpackPlugin } = require('@nx/webpack/app-plugin');
        const { NxReactWebpackPlugin } = require('@nx/react/webpack-plugin');

        module.exports = async function () {
            await new Promise((res) => {
              setTimeout(() => {
                console.log('I am from the custom async Webpack config');
                res();
              }, 1000);
            });
            return {
              plugins: [
                new NxAppWebpackPlugin({
                  tsConfig: './tsconfig.app.json',
                  compiler: 'babel',
                  main: './src/main.tsx',
                  index: './src/index.html',
                  assets: ['./src/favicon.ico', './src/assets'],
                  styles: [],
                }),
                new NxReactWebpackPlugin(),
              ],
            };
        };
      `
    );
    if (await shouldRunCypressTests()) {
      const componentTestArgs = await configureCypressComponentTesting(
        `apps/${appName}/cypress.config.ts`
      );
      const results = runCLI(`component-test ${appName} ${componentTestArgs}`, {
        env: cypressTaskEnv(),
      });
      expect(results).toContain('I am from the custom async Webpack config');
      expect(results).toContain('All specs passed!');
    }
  });

  // flaky bc of upstream issue https://github.com/cypress-io/cypress/issues/25913
  it.skip('should CT vite projects importing other projects', async () => {
    const viteLibName = uniq('vite-lib');
    runCLI(
      `generate @nx/react:lib ${viteLibName} --bundler=vite --no-interactive`
    );

    updateFile(`libs/${viteLibName}/src/lib/${viteLibName}.tsx`, () => {
      return `import { Btn } from '@${projectName}/${usedInAppLibName}';

export function MyComponent() {
  return (
    <>
      <Btn text={'I am the app'}/>
      <p>hello</p>
    </>
  );
}
export default MyComponent;`;
    });

    runCLI(
      `generate @nx/react:cypress-component-configuration --project=${viteLibName} --generate-tests --bundler=vite --build-target=${appName}:build`
    );
    if (await shouldRunCypressTests()) {
      expect(
        runCLI(`component-test ${viteLibName}`, { env: cypressTaskEnv() })
      ).toContain('All specs passed!');
    }
  });
});
