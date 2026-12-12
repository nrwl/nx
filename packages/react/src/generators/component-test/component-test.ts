import {
  ensurePackage,
  generateFiles,
  readProjectConfiguration,
  Tree,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { assertSupportedReactVersion } from '../../utils/assert-supported-react-version';
import { ensureTypescript, getProjectSourceRoot } from '@nx/js/internal';
import { basename, dirname, extname, join, relative } from 'path';
import {
  findExportDeclarationsForJsx,
  getComponentNode,
} from '../../utils/ast-utils';
import { getComponentPropDefaults } from '../../utils/component-props';
import { nxVersion } from '../../utils/versions';
import { ComponentTestSchema } from './schema';
import type { TypescriptAst } from '@nx/devkit/internals/js';

let tsModule: TypescriptAst;

export async function componentTestGenerator(
  tree: Tree,
  options: ComponentTestSchema
) {
  assertSupportedReactVersion(tree);
  ensurePackage('@nx/cypress', nxVersion);
  // normalize any windows paths
  options.componentPath = options.componentPath.replace(/\\/g, '/');

  const projectConfig = readProjectConfiguration(tree, options.project);
  const sourceRoot = getProjectSourceRoot(projectConfig, tree);

  const normalizedPath = options.componentPath.startsWith(sourceRoot)
    ? relative(sourceRoot, options.componentPath)
    : options.componentPath;

  const componentPath = joinPathFragments(sourceRoot, normalizedPath);

  if (tree.exists(componentPath)) {
    generateSpecsForComponents(tree, componentPath);
  }
}

function generateSpecsForComponents(tree: Tree, filePath: string) {
  if (!tsModule) {
    tsModule = ensureTypescript();
  }

  const content = tree.read(filePath, 'utf-8');
  if (content === null) {
    throw new Error(`Could not find ${filePath}.`);
  }
  const sourceFile = tsModule.createSourceFile(
    filePath,
    content,
    tsModule.ScriptTarget.Latest,
    true
  );

  const cmpNodes = findExportDeclarationsForJsx(sourceFile);
  const componentDir = dirname(filePath);
  const ext = extname(filePath);
  const fileName = basename(filePath, ext);

  if (tree.exists(joinPathFragments(componentDir, `${fileName}.cy${ext}`))) {
    return;
  }

  const defaultExport = getComponentNode(sourceFile);

  if (cmpNodes?.length) {
    const components = cmpNodes.map((cmp) => {
      const defaults = getComponentPropDefaults(sourceFile, cmp);
      const isDefaultExport = defaultExport
        ? (defaultExport as any).name.text === (cmp as any).name.text
        : false;
      return {
        isDefaultExport,
        props: [...defaults.props, ...defaults.argTypes],
        name: (cmp as any).name.text as string,
        typeName: defaults.propsTypeName,
        inlineTypeString: defaults.inlineTypeString,
      };
    });
    const namedImports = components
      .reduce<string[]>((imports, cmp) => {
        if (cmp.typeName) {
          imports.push(cmp.typeName);
        }
        if (cmp.isDefaultExport) {
          return imports;
        }

        imports.push(cmp.name);
        return imports;
      }, [])
      .join(', ');

    const namedImportStatement =
      namedImports.length > 0 ? `, { ${namedImports} }` : '';

    generateFiles(tree, join(__dirname, 'files'), componentDir, {
      fileName,
      components,
      importStatement: defaultExport
        ? `import ${
            (defaultExport as any).name.text
          }${namedImportStatement} from './${fileName}'`
        : `import { ${namedImports} } from './${fileName}'`,
      ext,
    });
  }
}

export default componentTestGenerator;
