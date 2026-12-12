import {
  generateFiles,
  readProjectConfiguration,
  Tree,
} from '@nx/devkit/generators';
import { joinPathFragments, normalizePath } from '@nx/devkit/utils';
import { ensureTypescript, getProjectSourceRoot } from '@nx/js/internal';
import { StorybookStoriesSchema } from '../stories';
import {
  camelCase,
  createDefautPropsObject,
  getDefinePropsObject,
} from './utils';
import { join } from 'path';
import type { TypescriptAst } from '@nx/devkit/internals/js';

let tsModule: TypescriptAst;

export function createComponentStories(
  host: Tree,
  { project, js, interactionTests }: StorybookStoriesSchema,
  componentPath: string
) {
  if (!tsModule) {
    tsModule = ensureTypescript();
  }
  const proj = readProjectConfiguration(host, project);
  const sourceRoot = getProjectSourceRoot(proj);

  const componentFilePath = joinPathFragments(sourceRoot, componentPath);

  const componentDirectory = componentFilePath.replace(
    componentFilePath.slice(componentFilePath.lastIndexOf('/')),
    ''
  );

  const componentFileName = componentFilePath
    .slice(componentFilePath.lastIndexOf('/') + 1)
    .replace('.vue', '');

  const name = componentFileName;
  const contents = host.read(componentFilePath, 'utf-8');
  const propsObject = getDefinePropsObject(contents);

  generateFiles(
    host,
    join(__dirname, `./files${js ? '/js' : '/ts'}`),
    normalizePath(componentDirectory),
    {
      tmpl: '',
      componentFileName: name,
      componentImportFileName: `${name}.vue`,
      props: createDefautPropsObject(propsObject),
      componentName: camelCase(name),
      interactionTests,
    }
  );
  if (contents === null) {
    throw new Error(`Failed to read ${componentFilePath}`);
  }
}
