import { applyChangesToString, ChangeType, Tree } from '@nx/devkit/generators';
import { ensureTypescript } from '../../utilities/typescript';
import type { TypescriptAst } from '@nx/devkit/internals/js';

let tsModule: TypescriptAst;

/**
 * Insert a statement after the last import statement in a file
 */
export function insertStatement(tree: Tree, path: string, statement: string) {
  if (!tsModule) {
    tsModule = ensureTypescript();
  }
  const { createSourceFile, isImportDeclaration, ScriptTarget } = tsModule;

  const contents = tree.read(path, 'utf-8');
  if (contents === null) {
    throw new Error(`Cannot find ${path}`);
  }

  const sourceFile = createSourceFile(path, contents, ScriptTarget.ESNext);

  const importStatements = sourceFile.statements.filter(isImportDeclaration);
  const index =
    importStatements.length > 0
      ? importStatements[importStatements.length - 1].getEnd()
      : 0;

  if (importStatements.length > 0) {
    statement = `\n${statement}`;
  }

  const newContents = applyChangesToString(contents, [
    {
      type: ChangeType.Insert,
      index,
      text: statement,
    },
  ]);

  tree.write(path, newContents);
}
