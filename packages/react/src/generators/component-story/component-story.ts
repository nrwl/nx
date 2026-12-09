import {
  formatFiles,
  generateFiles,
  readProjectConfiguration,
  Tree,
} from '@nx/devkit/generators';
import { joinPathFragments, normalizePath } from '@nx/devkit/utils';
import { assertSupportedReactVersion } from '../../utils/assert-supported-react-version';
import { ensureTypescript, getProjectSourceRoot } from '@nx/js/internal';
import type * as ts from 'typescript';
import {
  findExportDeclarationsForJsx,
  getComponentNode,
} from '../../utils/ast-utils';
import { getComponentPropDefaults } from '../../utils/component-props';
import { getUiFramework } from '../../utils/framework';
import { join } from 'path';
import type { TypescriptAst } from '@nx/devkit/internals/js';

let tsModule: TypescriptAst;

export interface CreateComponentStoriesFileSchema {
  project: string;
  componentPath: string;
  interactionTests?: boolean;
  uiFramework?: string;
  skipFormat?: boolean;
}

export function createComponentStoriesFile(
  host: Tree,
  {
    project,
    componentPath,
    interactionTests,
    uiFramework,
  }: CreateComponentStoriesFileSchema
) {
  if (!tsModule) {
    tsModule = ensureTypescript();
  }
  const proj = readProjectConfiguration(host, project);

  const componentFilePath = joinPathFragments(
    getProjectSourceRoot(proj, host),
    componentPath
  );

  const componentDirectory = componentFilePath.replace(
    componentFilePath.slice(componentFilePath.lastIndexOf('/')),
    ''
  );

  const isPlainJs =
    componentFilePath.endsWith('.jsx') || componentFilePath.endsWith('.js');

  const componentFileName = componentFilePath
    .slice(componentFilePath.lastIndexOf('/') + 1)
    .replace('.tsx', '')
    .replace('.jsx', '')
    .replace('.js', '');

  const name = componentFileName;

  const contents = host.read(componentFilePath, 'utf-8');
  if (contents === null) {
    throw new Error(`Failed to read ${componentFilePath}`);
  }

  const sourceFile = tsModule.createSourceFile(
    componentFilePath,
    contents,
    tsModule.ScriptTarget.Latest,
    true
  );

  const cmpDeclaration = getComponentNode(sourceFile);

  if (!cmpDeclaration) {
    const componentNodes = findExportDeclarationsForJsx(sourceFile);
    if (componentNodes?.length) {
      componentNodes.forEach((declaration) => {
        findPropsAndGenerateFile(
          host,
          sourceFile,
          declaration,
          componentDirectory,
          name,
          interactionTests,
          uiFramework,
          isPlainJs,
          componentNodes.length > 1
        );
      });
    } else {
      throw new Error(
        `Could not find any React component in file ${componentFilePath}`
      );
    }
  } else {
    findPropsAndGenerateFile(
      host,
      sourceFile,
      cmpDeclaration,
      componentDirectory,
      name,
      interactionTests,
      uiFramework,
      isPlainJs
    );
  }
}

export function findPropsAndGenerateFile(
  host: Tree,
  sourceFile: ts.SourceFile,
  cmpDeclaration: ts.Node,
  componentDirectory: string,
  name: string,
  interactionTests: boolean | undefined,
  uiFramework: string | undefined,
  isPlainJs: boolean,
  fromNodeArray?: boolean
) {
  const { props, argTypes } = getComponentPropDefaults(
    sourceFile,
    cmpDeclaration
  );

  generateFiles(
    host,
    join(__dirname, `./files${isPlainJs ? '/jsx' : '/tsx'}`),
    normalizePath(componentDirectory),
    {
      tmpl: '',
      componentFileName: fromNodeArray
        ? `${name}--${(cmpDeclaration as any).name.text}`
        : name,
      componentImportFileName: name,
      props,
      argTypes,
      componentName: (cmpDeclaration as any).name.text,
      interactionTests,
      uiFramework,
    }
  );
}

export async function componentStoryGenerator(
  host: Tree,
  schema: CreateComponentStoriesFileSchema
) {
  assertSupportedReactVersion(host);

  createComponentStoriesFile(host, {
    ...schema,
    interactionTests: schema.interactionTests ?? true,
    uiFramework: schema.uiFramework ?? getUiFramework(host, schema.project),
  });

  if (!schema.skipFormat) {
    await formatFiles(host);
  }
}

export default componentStoryGenerator;
