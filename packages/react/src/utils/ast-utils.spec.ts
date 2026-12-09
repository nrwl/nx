import * as utils from './ast-utils';
import { ensureTypescript } from '@nx/devkit/internals/utils';
import type * as ts from 'typescript';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { applyChangesToString, Tree } from '@nx/devkit/generators';

const tsModule = ensureTypescript();

describe('findDefaultExport', () => {
  it('should find exported variable', () => {
    const sourceCode = `
        const main = () => {}; 
        export default main;
      `;
    const source = tsModule.createSourceFile(
      'test.ts',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = utils.findDefaultExport(source) as any;

    expect(result).toBeDefined();
    expect(result.name.text).toEqual('main');
  });

  it('should find exported function', () => {
    const sourceCode = `
        function main() {} 
        export default main;
      `;
    const source = tsModule.createSourceFile(
      'test.ts',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = utils.findDefaultExport(source) as any;

    expect(result).toBeDefined();
    expect(result.name.text).toEqual('main');
  });

  it('should find default export function', () => {
    const sourceCode = `
        export default function main() {};
      `;
    const source = tsModule.createSourceFile(
      'test.ts',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = utils.findDefaultExport(source) as any;

    expect(result).toBeDefined();
    expect(result.name.text).toEqual('main');
  });

  it('should find default class export', () => {
    const sourceCode = `
        export default class Main {};
      `;
    const source = tsModule.createSourceFile(
      'test.ts',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = utils.findDefaultExport(source) as any;

    expect(result).toBeDefined();
    expect(result.name.text).toEqual('Main');
  });

  it('should find exported class', () => {
    const sourceCode = `
        class Main {};
        export default Main;
      `;
    const source = tsModule.createSourceFile(
      'test.ts',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = utils.findDefaultExport(source) as any;

    expect(result).toBeDefined();
    expect(result.name.text).toEqual('Main');
  });
});

describe('addRoute', () => {
  let tree: Tree;
  let context: any;

  beforeEach(() => {
    context = {
      warn: vi.fn(),
    };
    tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
  });

  it('should add links and routes if they are not present', async () => {
    const sourceCode = `
import React from 'react';
const App = () => (
  <>
    <h1>Hello</h1>
  </>
);
export default App; 
      `;
    tree.write('/app.tsx', sourceCode);
    const source = tsModule.createSourceFile(
      '/app.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = applyChangesToString(
      sourceCode,
      utils.addInitialRoutes('/app.tsx', source)
    );

    expect(result).toMatch(/<nav>/);
    expect(result).toMatch(/<Link\s+to="\/page-2"/);
    expect(result).toMatch(/<Route\s+path="\/page-2"/);
  });

  it('should update existing routes', async () => {
    const sourceCode = `
import React from 'react';
import { Home } from '@example/home';
const App = () => (
  <>
    <header>
      <h1>Hello</h1>
      <div role="navigation">
        <ul>
          <li><Link to="/">Home</Link></li>
        </ul>
      </div>
    </header>
    <p>Hello World!</p>
    <Route path="/" element={<Home/>}/>
  </>
);
export default App; 
      `;
    tree.write('/app.tsx', sourceCode);
    const source = tsModule.createSourceFile(
      '/app.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = applyChangesToString(
      sourceCode,
      utils.addRoute('/app.tsx', source, {
        routePath: '/about',
        componentName: 'About',
        moduleName: '@example/about',
      })
    );

    expect(result).toMatch(/<li><Link\s+to="\/about"/);
    expect(result).toMatch(/<Route\s+path="\/about"\s+element={<About\/>}/);
  });
});

describe('addBrowserRouter', () => {
  let tree: Tree;
  let context: any;

  beforeEach(() => {
    context = {
      warn: vi.fn(),
    };
    tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
  });

  it('should wrap around App component', () => {
    const sourceCode = `
import React from 'react';
import ReactDOM from 'react-dom';
import { App } from '@example/my-app';
ReactDOM.render(<App/>, document.getElementById('root'));
      `;
    tree.write('/main.tsx', sourceCode);
    const source = tsModule.createSourceFile(
      '/main.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = applyChangesToString(
      sourceCode,
      utils.addBrowserRouter('/main.tsx', source)
    );
    expect(result).toContain('<BrowserRouter><App/></BrowserRouter>');
  });
});

describe('findMainRenderStatement', () => {
  let tree: Tree;
  let context: any;

  beforeEach(() => {
    context = {
      warn: vi.fn(),
    };
    tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
  });

  it('should return ReactDOM.render(...)', () => {
    const sourceCode = `
import React from 'react';
import ReactDOM from 'react-dom';
ReactDOM.render(<div/>, document.getElementById('root'));
      `;
    tree.write('/main.tsx', sourceCode);
    const source = tsModule.createSourceFile(
      '/main.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const node = utils.findMainRenderStatement(source);
    expect(node).toBeTruthy();
  });

  it('should return root.render(...)', () => {
    const sourceCode = `
import React from 'react';
import ReactDOM from 'react-dom/client';
const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(<div/>);
      `;
    tree.write('/main.tsx', sourceCode);
    const source = tsModule.createSourceFile(
      '/main.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const node = utils.findMainRenderStatement(source);
    expect(node).toBeTruthy();
  });

  it('should return render(...)', () => {
    const sourceCode = `
import React from 'react';
import { render } from 'react-dom';
render(<div/>, document.getElementById('root'));
      `;
    tree.write('/main.tsx', sourceCode);
    const source = tsModule.createSourceFile(
      '/main.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const node = utils.findMainRenderStatement(source);
    expect(node).toBeTruthy();
  });

  it('should return null when not found', () => {
    const sourceCode = ``;
    tree.write('/main.tsx', sourceCode);
    const source = tsModule.createSourceFile(
      '/main.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const node = utils.findMainRenderStatement(source);
    expect(node).toBe(null);
  });
});

describe('addReduxStoreToMain', () => {
  let tree: Tree;
  let context: any;

  beforeEach(() => {
    context = {
      warn: vi.fn(),
    };
    tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
  });

  it('should wrap around App component', () => {
    const sourceCode = `
import React from 'react';
import ReactDOM from 'react-dom';
import { App } from '@example/my-app';
ReactDOM.render(<App/>, document.getElementById('root'));
      `;
    tree.write('/main.tsx', sourceCode);
    const source = tsModule.createSourceFile(
      '/main.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = applyChangesToString(
      sourceCode,
      utils.addReduxStoreToMain('/main.tsx', source)
    );
    expect(result).toContain('@reduxjs/toolkit');
    expect(result).toContain('const store = configureStore');
    expect(result).toContain('<Provider store={store}>');
  });
});

describe('updateReduxStore', () => {
  let tree: Tree;
  let context: any;

  beforeEach(() => {
    context = {
      warn: vi.fn(),
    };
    tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
  });

  it('should update configureStore call', () => {
    const sourceCode = `
import { configureStore } from '@reduxjs/toolkit';
const store = configureStore({
  reducer: {}
});
      `;
    tree.write('/main.tsx', sourceCode);
    const source = tsModule.createSourceFile(
      '/main.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = applyChangesToString(
      sourceCode,
      utils.updateReduxStore('/main.tsx', source, {
        keyName: 'SLICE_KEY',
        reducerName: 'sliceReducer',
        modulePath: '@test/slice',
      })
    );
    expect(result).toContain(
      "import { SLICE_KEY, sliceReducer } from '@test/slice'"
    );
    expect(result).toContain('[SLICE_KEY]: sliceReducer');
  });

  it('should update combineReducer call', () => {
    const sourceCode = `
import { createStore, combineReducer } from 'redux';
const store = createStore(combineReducer({}));
      `;
    tree.write('/main.tsx', sourceCode);
    const source = tsModule.createSourceFile(
      '/main.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = applyChangesToString(
      sourceCode,
      utils.updateReduxStore('/main.tsx', source, {
        keyName: 'SLICE_KEY',
        reducerName: 'sliceReducer',
        modulePath: '@test/slice',
      })
    );
    expect(result).toContain(
      "import { SLICE_KEY, sliceReducer } from '@test/slice'"
    );
    expect(result).toContain('[SLICE_KEY]: sliceReducer');
  });
});

describe('findExportDeclarationsForJsx', () => {
  const testConfigs = [
    {
      testName: 'exporting a function',
      src: `export function Test(props: TestProps) {
        return (
          <div>
            <h1>Welcome to test component, {props.name}</h1>
          </div>
        );`,
      expectedName: 'Test',
    },
    {
      testName: 'exporting an arrow function',
      src: `
      export const Test = (props: TestProps) => {
        return (
          <div>
            <h1>Welcome to test component, {props.name}</h1>
          </div>
        );
      };
      `,
      expectedName: 'Test',
    },
    {
      testName: 'defining an arrow function that directly returns JSX',
      src: `
      export const Test = (props: TestProps) => <div><h1>Welcome to test component, {props.name}</h1></div>;
    `,
      expectedName: 'Test',
    },
    {
      testName: 'exporting a react class component',
      src: `
      export class Test extends React.Component<TestProps> {
        render() {
          return <div><h1>Welcome to test component, {this.props.name}</h1></div>;
        }
      }
      `,
      expectedName: 'Test',
    },
    {
      testName: 'exporting a react functional component',
      src: `
      export const Test: React.FC<TestProps> = (props) => {
        return (
          <div>
            <h1>Welcome to test component, {props.name}</h1>
          </div>
        );
      };
      `,
      expectedName: 'Test',
    },
    {
      testName: 'using a JSX self closing element',
      src: `
      export function Test(props: TestProps) {
        return <img src='something' />;
      };
      `,
      expectedName: 'Test',
    },
  ];

  it.each(testConfigs)(
    'should find the component when: $testName',
    ({ src, expectedName }) => {
      const source = tsModule.createSourceFile(
        'some-component.tsx',
        src,
        tsModule.ScriptTarget.Latest,
        true
      );

      const result: Array<
        ts.VariableDeclaration | ts.FunctionDeclaration | ts.ClassDeclaration
      > = utils.findExportDeclarationsForJsx(source) as any;

      expect(result).toBeDefined();
      expect(result[0]?.name.getText()).toEqual(expectedName);
    }
  );
});

describe('getComponentNode', () => {
  const testConfigs = [
    {
      testName: 'exporting a function',
      src: `export default function Test(props: TestProps) {
        return (
          <div>
            <h1>Welcome to test component, {props.name}</h1>
          </div>
        );`,
      expectedName: 'Test',
    },
    {
      testName: 'defining a function and then default exporting it',
      src: `
      function Test(props: TestProps) {
        return (
          <div>
            <h1>Welcome to test component, {props.name}</h1>
          </div>
        );
      };
      export default Test;
      `,
      expectedName: 'Test',
    },
    {
      testName: 'defining an arrow function and then exporting it',
      src: `
      const Test = (props: TestProps) => {
        return (
          <div>
            <h1>Welcome to test component, {props.name}</h1>
          </div>
        );
      };
      export default Test;
      `,
      expectedName: 'Test',
    },
    {
      testName: 'defining an arrow function that directly returns JSX',
      src: `
    const Test = (props: TestProps) => <div><h1>Welcome to test component, {props.name}</h1></div>;
    export default Test
    `,
      expectedName: 'Test',
    },
    {
      testName: 'exporting a react class component',
      src: `
      export default class Test extends React.Component<TestProps> {
        render() {
          return <div><h1>Welcome to test component, {this.props.name}</h1></div>;
        }
      }
      `,
      expectedName: 'Test',
    },
    {
      testName: 'defining a react class component & then default exporting it',
      src: `
      export default class Test extends React.Component<TestProps> {
        render() {
          return <div><h1>Welcome to test component, {this.props.name}</h1></div>;
        }
      }
      `,
      expectedName: 'Test',
    },
    {
      testName: 'using a JSX self closing element',
      src: `
      function Test(props: TestProps) {
        return <img src='something' />;
      };
      export default Test;
      `,
      expectedName: 'Test',
    },
  ];

  it.each(testConfigs)(
    'should find the component when: $testName',
    ({ src, expectedName }) => {
      const source = tsModule.createSourceFile(
        'some-component.tsx',
        src,
        tsModule.ScriptTarget.Latest,
        true
      );

      const result = utils.getComponentNode(source) as any;

      expect(result).toBeDefined();
      expect((result as any).name.text).toEqual(expectedName);
    }
  );

  it('should return null if there is no component', () => {
    const source = tsModule.createSourceFile(
      'some-component.tsx',
      `console.log('hi there');`,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = utils.getComponentNode(source) as any;

    expect(result).toBeNull();
  });
});

describe('parseComponentPropsInfo', () => {
  it('should parse props from a function with typed props using an interface', () => {
    const sourceCode = `export interface TestProps {
      name: string;
      age: number;
    }
    export function Test(props: TestProps) {}`;
    const source = tsModule.createSourceFile(
      'some-component.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = utils.parseComponentPropsInfo(source, source.statements[1]);

    expect(result.props.length).toBe(2);
    expect(result.props[0].name.getText()).toBe('name');
    expect((result.props[0] as ts.PropertySignature).type.getText()).toBe(
      'string'
    );
    expect(result.props[1].name.getText()).toBe('age');
    expect((result.props[1] as ts.PropertySignature).type.getText()).toBe(
      'number'
    );
    expect(result.propsTypeName).toBe('TestProps');
    expect(result.inlineTypeString).toBeNull();
  });

  it('should parse props from a function with destructured typed props using an interface', () => {
    const sourceCode = `export interface TestProps {
      name: string;
      age: number;
    }
    export function Test({ name, age }: TestProps) {}`;
    const source = tsModule.createSourceFile(
      'some-component.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = utils.parseComponentPropsInfo(source, source.statements[1]);

    expect(result.props.length).toBe(2);
    expect(result.props[0].name.getText()).toBe('name');
    expect((result.props[0] as ts.PropertySignature).type.getText()).toBe(
      'string'
    );
    expect(result.props[1].name.getText()).toBe('age');
    expect((result.props[1] as ts.PropertySignature).type.getText()).toBe(
      'number'
    );
    expect(result.propsTypeName).toBe('TestProps');
    expect(result.inlineTypeString).toBeNull();
  });

  it('should parse props from a function with typed props using a literal type', () => {
    const sourceCode = `export type TestProps = {
      name: string;
      age: number;
    }
    export function Test(props: TestProps) {}`;
    const source = tsModule.createSourceFile(
      'some-component.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = utils.parseComponentPropsInfo(source, source.statements[1]);

    expect(result.props.length).toBe(2);
    expect(result.props[0].name.getText()).toBe('name');
    expect((result.props[0] as ts.PropertySignature).type.getText()).toBe(
      'string'
    );
    expect(result.props[1].name.getText()).toBe('age');
    expect((result.props[1] as ts.PropertySignature).type.getText()).toBe(
      'number'
    );
    expect(result.propsTypeName).toBe('TestProps');
    expect(result.inlineTypeString).toBeNull();
  });

  it('should parse props from a function with destructured typed props using a literal type', () => {
    const sourceCode = `export type TestProps = {
      name: string;
      age: number;
    }
    export function Test({ name, age }: TestProps) {}`;
    const source = tsModule.createSourceFile(
      'some-component.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = utils.parseComponentPropsInfo(source, source.statements[1]);

    expect(result.props.length).toBe(2);
    expect(result.props[0].name.getText()).toBe('name');
    expect((result.props[0] as ts.PropertySignature).type.getText()).toBe(
      'string'
    );
    expect(result.props[1].name.getText()).toBe('age');
    expect((result.props[1] as ts.PropertySignature).type.getText()).toBe(
      'number'
    );
    expect(result.propsTypeName).toBe('TestProps');
    expect(result.inlineTypeString).toBeNull();
  });

  it('should parse props from a function with typed props using an inline type', () => {
    const sourceCode = `export function Test(props: { name: string; age: number }) {}`;
    const source = tsModule.createSourceFile(
      'some-component.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = utils.parseComponentPropsInfo(source, source.statements[0]);

    expect(result).toBeDefined();
    expect(result.props.length).toBe(2);
    expect(result.props[0].name.getText()).toBe('name');
    expect((result.props[0] as ts.PropertySignature).type.getText()).toBe(
      'string'
    );
    expect(result.props[1].name.getText()).toBe('age');
    expect((result.props[1] as ts.PropertySignature).type.getText()).toBe(
      'number'
    );
    expect(result.propsTypeName).toBeNull();
    expect(result.inlineTypeString).toMatchInlineSnapshot(
      `"{ name: string; age: number }"`
    );
  });

  it('should parse props from a function with destructured typed props using an inline type', () => {
    const sourceCode = `export function Test({ name, age }: { name: string; age: number }) {}`;
    const source = tsModule.createSourceFile(
      'some-component.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = utils.parseComponentPropsInfo(source, source.statements[0]);

    expect(result.props.length).toBe(2);
    expect(result.props[0].name.getText()).toBe('name');
    expect((result.props[0] as ts.PropertySignature).type.getText()).toBe(
      'string'
    );
    expect(result.props[1].name.getText()).toBe('age');
    expect((result.props[1] as ts.PropertySignature).type.getText()).toBe(
      'number'
    );
    expect(result.propsTypeName).toBeNull();
    expect(result.inlineTypeString).toMatchInlineSnapshot(
      `"{ name: string; age: number }"`
    );
  });

  it('should parse props from a function with no type', () => {
    const sourceCode = `export function Test({ name, age }) {}`;
    const source = tsModule.createSourceFile(
      'some-component.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = utils.parseComponentPropsInfo(source, source.statements[0]);

    expect(result.props.length).toBe(2);
    expect(result.props[0].name.getText()).toBe('name');
    expect(result.props[1].name.getText()).toBe('age');
    expect(result.propsTypeName).toBeNull();
    expect(result.inlineTypeString).toMatchInlineSnapshot(`
      "{
      name: unknown;
      age: unknown;
      }"
    `);
  });

  it('should return null when the props are not destructured and have not type', () => {
    const sourceCode = `export function Test(props) {}`;
    const source = tsModule.createSourceFile(
      'some-component.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = utils.parseComponentPropsInfo(source, source.statements[0]);

    expect(result).toBeNull();
  });

  it('should return null when there are no props', () => {
    const sourceCode = `export function Test() {}`;
    const source = tsModule.createSourceFile(
      'some-component.tsx',
      sourceCode,
      tsModule.ScriptTarget.Latest,
      true
    );

    const result = utils.parseComponentPropsInfo(source, source.statements[0]);

    expect(result).toBeNull();
  });
});
