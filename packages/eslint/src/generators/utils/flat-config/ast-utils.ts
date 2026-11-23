import {
  applyChangesToString,
  ChangeType,
  names,
  parseJson,
  StringChange,
} from '@nx/devkit';
import { Linter } from 'eslint';
import * as ts from 'typescript';
import { mapFilePath } from './path-utils';

/**
 * Supports direct identifiers, and those nested within an object (of arbitrary depth)
 * E.g. `...foo` and `...foo.bar.baz.qux` etc
 */
const SPREAD_ELEMENTS_REGEXP = /\s*\.\.\.[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)*,?\n?/g;

/**
 * Remove all overrides from the config file
 */
export function removeOverridesFromLintConfig(content: string): string {
  const source = ts.createSourceFile(
    '',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );

  const format = isEsmExport(source) ? 'mjs' : 'cjs';

  const exportsArray =
    format === 'mjs' ? findExportDefault(source) : findModuleExports(source);
  if (!exportsArray) {
    return content;
  }

  const changes: StringChange[] = [];
  exportsArray.forEach((node, i) => {
    if (isOverride(node)) {
      const commaOffset =
        i < exportsArray.length - 1 || exportsArray.hasTrailingComma ? 1 : 0;
      changes.push({
        type: ChangeType.Delete,
        start: node.pos,
        length: node.end - node.pos + commaOffset,
      });
    }
  });

  return applyChangesToString(content, changes);
}

// TODO Change name
export function findExportDefault(
  source: ts.SourceFile
): ts.NodeArray<ts.Node> | undefined {
  return findExportedArray(source)?.elements;
}

/**
 * The array an ESM flat config exports, either directly (`export default [...]`)
 * or through a top-level `const` (`const eslintConfig = [...]; export default eslintConfig;`).
 */
function findExportedArray(
  source: ts.SourceFile
): ts.ArrayLiteralExpression | undefined {
  const exportDefault = findExportDefaultStatement(source);
  if (!exportDefault) {
    return undefined;
  }
  const value =
    findExportedDeclaration(source, exportDefault)?.initializer ??
    exportDefault.expression;

  return ts.isArrayLiteralExpression(value) ? value : undefined;
}

function findExportDefaultStatement(
  source: ts.SourceFile
): ts.ExportAssignment | undefined {
  return source.statements.find(
    (statement): statement is ts.ExportAssignment =>
      ts.isExportAssignment(statement) && !statement.isExportEquals
  );
}

/**
 * The top-level `const` declaration of the binding an `export default <name>` exports.
 * A `let` or `var` is skipped because a later assignment can replace its value.
 */
function findExportedDeclaration(
  source: ts.SourceFile,
  exportDefault: ts.ExportAssignment
): ts.VariableDeclaration | undefined {
  if (!ts.isIdentifier(exportDefault.expression)) {
    return undefined;
  }
  const name = exportDefault.expression.text;
  for (const statement of source.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      (statement.declarationList.flags & ts.NodeFlags.BlockScoped) !==
        ts.NodeFlags.Const
    ) {
      continue;
    }
    const declaration = statement.declarationList.declarations.find(
      (declaration) =>
        ts.isIdentifier(declaration.name) && declaration.name.text === name
    );
    if (declaration) {
      return declaration;
    }
  }
  return undefined;
}

export function findModuleExports(
  source: ts.SourceFile
): ts.NodeArray<ts.Node> | undefined {
  return ts.forEachChild(source, function analyze(node) {
    if (
      ts.isExpressionStatement(node) &&
      ts.isBinaryExpression(node.expression) &&
      node.expression.left.getText() === 'module.exports' &&
      ts.isArrayLiteralExpression(node.expression.right)
    ) {
      return node.expression.right.elements;
    }
  });
}

export function addPatternsToFlatConfigIgnoresBlock(
  content: string,
  ignorePatterns: string[]
): string {
  const source = ts.createSourceFile(
    '',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  const format = isEsmExport(source) ? 'mjs' : 'cjs';
  const exportsArray =
    format === 'mjs' ? findExportDefault(source) : findModuleExports(source);
  if (!exportsArray) {
    return content;
  }
  const changes: StringChange[] = [];
  for (const node of exportsArray) {
    if (!isFlatConfigIgnoresBlock(node)) {
      continue;
    }

    const start = node.properties.pos + 1; // keep leading line break
    const data = parseTextToJson(node.getFullText());
    changes.push({
      type: ChangeType.Delete,
      start,
      length: node.properties.end - start,
    });
    data.ignores = Array.from(
      new Set([...(data.ignores ?? []), ...ignorePatterns])
    );
    changes.push({
      type: ChangeType.Insert,
      index: start,
      text:
        '    ' +
        JSON.stringify(data, null, 2)
          .slice(2, -2) // Remove curly braces and start/end line breaks
          .replaceAll(/\n/g, '\n    '), // Maintain indentation
    });
    break;
  }
  return applyChangesToString(content, changes);
}

export function hasFlatConfigIgnoresBlock(content: string): boolean {
  const source = ts.createSourceFile(
    '',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  const format = isEsmExport(source) ? 'mjs' : 'cjs';
  const exportsArray =
    format === 'mjs' ? findExportDefault(source) : findModuleExports(source);
  if (!exportsArray) {
    return false;
  }

  return exportsArray.some(isFlatConfigIgnoresBlock);
}

function isFlatConfigIgnoresBlock(
  node: ts.Node
): node is ts.ObjectLiteralExpression {
  return (
    ts.isObjectLiteralExpression(node) &&
    node.properties.length === 1 &&
    ts.isPropertyAssignment(node.properties[0]) &&
    (node.properties[0].name.getText() === 'ignores' ||
      node.properties[0].name.getText() === '"ignores"') &&
    ts.isArrayLiteralExpression(node.properties[0].initializer)
  );
}

function isOverride(node: ts.Node): boolean {
  return (
    (ts.isObjectLiteralExpression(node) &&
      node.properties.some(
        (p) =>
          p.name !== undefined &&
          (p.name.getText() === 'files' || p.name.getText() === '"files"')
      )) ||
    // detect ...compat.config(...).map(...)
    getCompatConfigMapBody(node) !== undefined
  );
}

function getCompatConfigMapBody(node: ts.Node): ts.Expression | undefined {
  if (
    ts.isSpreadElement(node) &&
    ts.isCallExpression(node.expression) &&
    ts.isPropertyAccessExpression(node.expression.expression) &&
    ts.isArrowFunction(node.expression.arguments[0]) &&
    ts.isParenthesizedExpression(node.expression.arguments[0].body)
  ) {
    return node.expression.arguments[0].body.expression;
  }
  return undefined;
}

export function hasOverride(
  content: string,
  lookup: (override: Linter.ConfigOverride<Linter.RulesRecord>) => boolean
): boolean {
  const source = ts.createSourceFile(
    '',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  const format = isEsmExport(source) ? 'mjs' : 'cjs';
  const exportsArray =
    format === 'mjs' ? findExportDefault(source) : findModuleExports(source);
  if (!exportsArray) {
    return false;
  }
  for (const node of exportsArray) {
    if (isOverride(node)) {
      let data: Partial<Linter.ConfigOverride<Linter.RulesRecord>>;

      if (ts.isObjectLiteralExpression(node)) {
        data = extractPropertiesFromObjectLiteral(node);
      } else {
        // Handle compat.config(...).map(...) pattern
        const arrowBody = getCompatConfigMapBody(node);
        if (arrowBody && ts.isObjectLiteralExpression(arrowBody)) {
          data = extractPropertiesFromObjectLiteral(arrowBody);
        } else {
          continue;
        }
      }

      if (lookup(data as Linter.ConfigOverride<Linter.RulesRecord>)) {
        return true;
      }
    }
  }
  return false;
}

function parseTextToJson(text: string): any {
  return parseJson(
    text
      // ensure property names have double quotes so that JSON.parse works
      .replace(/'/g, '"')
      .replace(/\s([a-zA-Z0-9_]+)\s*:/g, ' "$1": ')
      // stringify any require calls to avoid JSON parsing errors, turn them into just the string value being required
      .replace(/require\(['"]([^'"]+)['"]\)/g, '"$1"')
      .replace(/\(?await import\(['"]([^'"]+)['"]\)\)?/g, '"$1"')
  );
}

/**
 * Extracts literal values from AST nodes.
 * Returns undefined for complex expressions that can't be statically evaluated.
 */
function extractLiteralValue(node: ts.Node): unknown {
  if (ts.isStringLiteral(node)) {
    return node.text;
  }
  if (ts.isNumericLiteral(node)) {
    return Number(node.text);
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;

  if (ts.isArrayLiteralExpression(node)) {
    const arr: unknown[] = [];
    for (const element of node.elements) {
      const value = extractLiteralValue(element);
      if (value === undefined) return undefined;
      arr.push(value);
    }
    return arr;
  }

  if (ts.isObjectLiteralExpression(node)) {
    const obj: Record<string, unknown> = {};
    for (const prop of node.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const name = prop.name.getText().replace(/['"]/g, '');
        const value = extractLiteralValue(prop.initializer);
        if (value === undefined) {
          // Skip properties with non-extractable values (like variable references)
          continue;
        }
        obj[name] = value;
      } else if (ts.isSpreadAssignment(prop)) {
        // Cannot extract spread assignments statically, skip them
        continue;
      } else {
        // Skip other property types (shorthand, method, etc.)
        continue;
      }
    }
    return obj;
  }

  // For complex expressions (identifiers, function calls, etc.), return undefined
  return undefined;
}

/**
 * Extracts property values from an ObjectLiteralExpression using AST.
 * Only extracts properties that have simple literal values.
 * Returns a partial object suitable for the lookup function.
 */
function extractPropertiesFromObjectLiteral(
  node: ts.ObjectLiteralExpression
): Partial<Linter.ConfigOverride<Linter.RulesRecord>> {
  const result: Record<string, unknown> = {};
  for (const prop of node.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = prop.name.getText().replace(/['"]/g, '');
      const value = extractLiteralValue(prop.initializer);
      if (value !== undefined) {
        result[name] = value;
      }
    }
  }

  return result as Partial<Linter.ConfigOverride<Linter.RulesRecord>>;
}

/**
 * Find a property assignment node by name in an object literal.
 */
function findPropertyNode(
  node: ts.ObjectLiteralExpression,
  propertyName: string
): ts.PropertyAssignment | undefined {
  for (const prop of node.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = prop.name.getText().replace(/['"]/g, '');
      if (name === propertyName) {
        return prop;
      }
    }
  }
  return undefined;
}

/**
 * Find properties that are added, changed, or removed.
 */
function findChangedProperties(
  original: Record<string, unknown>,
  updated: Record<string, unknown>
): string[] {
  const changed: string[] = [];
  // Check modified/added properties
  for (const key of Object.keys(updated)) {
    if (JSON.stringify(original[key]) !== JSON.stringify(updated[key])) {
      changed.push(key);
    }
  }
  // Check removed properties
  for (const key of Object.keys(original)) {
    if (!(key in updated)) {
      changed.push(key);
    }
  }
  return changed;
}

/**
 * Serialize a value to JavaScript source code. Handles converting eslintrc parser format to flat config format.
 */
function serializeValue(value: unknown, format: 'mjs' | 'cjs'): string {
  const parserReplacement =
    format === 'mjs'
      ? (parser: string) => `(await import('${parser}'))`
      : (parser: string) => `require('${parser}')`;

  return JSON.stringify(value, null, 2)
    .replace(
      /"parser": "([^"]+)"/g,
      (_, parser) => `"parser": ${parserReplacement(parser)}`
    )
    .replaceAll(/\n/g, '\n    '); // Maintain indentation
}

/**
 * Finds an override matching the lookup function and applies the update function to it.
 * Uses property-level AST updates to preserve properties with variable references.
 */
export function replaceOverride(
  content: string,
  root: string,
  lookup: (override: Linter.ConfigOverride<Linter.RulesRecord>) => boolean,
  update?: (
    override: Linter.ConfigOverride<Linter.RulesRecord>
  ) => Linter.ConfigOverride<Linter.RulesRecord> | undefined
): string {
  const source = ts.createSourceFile(
    '',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  const format = isEsmExport(source) ? 'mjs' : 'cjs';
  const exportsArray =
    format === 'mjs' ? findExportDefault(source) : findModuleExports(source);
  if (!exportsArray) {
    return content;
  }
  const changes: StringChange[] = [];
  exportsArray.forEach((node) => {
    if (!isOverride(node)) {
      return;
    }

    let objectLiteralNode: ts.ObjectLiteralExpression;
    if (ts.isObjectLiteralExpression(node)) {
      objectLiteralNode = node;
    } else {
      // Handle compat.config(...).map(...) pattern
      const arrowBody = getCompatConfigMapBody(node);
      if (arrowBody && ts.isObjectLiteralExpression(arrowBody)) {
        objectLiteralNode = arrowBody;
      } else {
        return;
      }
    }

    // Use AST-based extraction to handle variable references (e.g., plugins: { 'abc': abc })
    const data = extractPropertiesFromObjectLiteral(objectLiteralNode);
    if (lookup(data as Linter.ConfigOverride<Linter.RulesRecord>)) {
      // Deep clone before update (update functions may mutate nested objects)
      const originalData = structuredClone(data);

      const updatedData = update?.(
        data as Linter.ConfigOverride<Linter.RulesRecord>
      );

      // If update function was provided and returns undefined, delete the entire override block
      if (update && updatedData === undefined) {
        changes.push({
          type: ChangeType.Delete,
          start: node.pos,
          length: node.end - node.pos + 1, // +1 for trailing comma
        });
      } else if (updatedData) {
        const mappedData: Record<string, unknown> =
          mapFilePaths<Partial<Linter.ConfigOverride<Linter.RulesRecord>>>(
            updatedData
          );

        const changedProps = findChangedProperties(
          originalData as Record<string, unknown>,
          mappedData
        );

        for (const propName of changedProps) {
          const originalNode = findPropertyNode(objectLiteralNode, propName);
          const updatedValue = mappedData[propName];

          if (originalNode && !(propName in mappedData)) {
            // Delete property that was removed
            changes.push({
              type: ChangeType.Delete,
              start: originalNode.pos,
              length: originalNode.end - originalNode.pos,
            });
          } else if (originalNode) {
            // Replace existing property value
            const valueNode = originalNode.initializer;
            changes.push({
              type: ChangeType.Delete,
              start: valueNode.pos,
              length: valueNode.end - valueNode.pos,
            });
            changes.push({
              type: ChangeType.Insert,
              index: valueNode.pos,
              text: ' ' + serializeValue(updatedValue, format),
            });
          } else {
            // Add new property at the end of the object
            const lastProp =
              objectLiteralNode.properties[
                objectLiteralNode.properties.length - 1
              ];
            const insertPos = lastProp
              ? lastProp.end
              : objectLiteralNode.pos + 1;
            const needsComma = lastProp ? ',' : '';
            changes.push({
              type: ChangeType.Insert,
              index: insertPos,
              text: `${needsComma}\n    "${propName}": ${serializeValue(updatedValue, format)}`,
            });
          }
        }
      }
    }
  });

  return applyChangesToString(content, changes);
}

/**
 * Adding import statement to the top of the file
 * The imports are added based on a few rules:
 * 1. A requested binding that the module already provides in the same form is left unchanged.
 * 2. Missing named bindings are merged into an existing named import of the module.
 * 3. Otherwise a new default (string) or named (array) import is added.
 * 4. ESM only: a requested name bound by the module in another form throws.
 */
export function addImportToFlatConfig(
  content: string,
  variable: string | string[],
  imp: string
): string {
  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
  const source = ts.createSourceFile(
    '',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );

  const format = isEsmExport(source) ? 'mjs' : 'cjs';

  if (format === 'mjs') {
    return addESMImportToFlatConfig(source, printer, content, variable, imp);
  }
  return addCJSImportToFlatConfig(source, printer, content, variable, imp);
}

type EsmImportBinding =
  | { kind: 'default' }
  | { kind: 'namespace' }
  | { kind: 'named'; imported: string };

function addESMImportToFlatConfig(
  source: ts.SourceFile,
  printer: ts.Printer,
  content: string,
  variable: string | string[],
  imp: string
): string {
  const bindings = new Map<string, EsmImportBinding>();
  let namedImports: ts.NamedImports | undefined;

  ts.forEachChild(source, (node) => {
    if (
      !ts.isImportDeclaration(node) ||
      !ts.isStringLiteral(node.moduleSpecifier) ||
      node.moduleSpecifier.text !== imp
    ) {
      return;
    }
    const clause = node.importClause;
    if (!clause || clause.isTypeOnly) {
      return;
    }
    if (clause.name) {
      bindings.set(clause.name.text, { kind: 'default' });
    }
    if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
      bindings.set(clause.namedBindings.name.text, { kind: 'namespace' });
    }
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      namedImports ??= clause.namedBindings;
      for (const element of clause.namedBindings.elements) {
        if (!element.isTypeOnly) {
          bindings.set(element.name.text, {
            kind: 'named',
            imported: (element.propertyName ?? element.name).text,
          });
        }
      }
    }
  });

  const isRequestedBinding = (name: string, binding: EsmImportBinding) =>
    typeof variable === 'string'
      ? binding.kind === 'default'
      : binding.kind === 'named' && binding.imported === name;

  const requested = typeof variable === 'string' ? [variable] : variable;
  const missing = requested.filter((name) => {
    const binding = bindings.get(name);
    if (!binding) {
      return true;
    }
    if (!isRequestedBinding(name, binding)) {
      throw new Error(
        `Cannot import "${name}" from "${imp}": the ESLint config already imports it from that module in another form.`
      );
    }
    return false;
  });

  if (missing.length === 0) {
    return content;
  }

  const createSpecifiers = (names: string[]) =>
    names.map((name) =>
      ts.factory.createImportSpecifier(
        false,
        undefined,
        ts.factory.createIdentifier(name)
      )
    );

  if (typeof variable !== 'string' && namedImports) {
    const lastElement = namedImports.elements[namedImports.elements.length - 1];
    const insertText = printer.printList(
      ts.ListFormat.NamedImportsOrExportsElements,
      ts.factory.createNodeArray(createSpecifiers(missing)),
      source
    );

    return applyChangesToString(content, [
      {
        type: ChangeType.Insert,
        index: lastElement ? lastElement.getEnd() : namedImports.getEnd(),
        text: `, ${insertText}`,
      },
    ]);
  }

  const importDeclaration = ts.factory.createImportDeclaration(
    undefined,
    typeof variable === 'string'
      ? ts.factory.createImportClause(
          false,
          ts.factory.createIdentifier(variable),
          undefined
        )
      : ts.factory.createImportClause(
          false,
          undefined,
          ts.factory.createNamedImports(createSpecifiers(missing))
        ),
    ts.factory.createStringLiteral(imp)
  );

  const insert = printer.printNode(
    ts.EmitHint.Unspecified,
    importDeclaration,
    source
  );

  return applyChangesToString(content, [
    {
      type: ChangeType.Insert,
      index: 0,
      text: `${insert}\n`,
    },
  ]);
}

function addCJSImportToFlatConfig(
  source: ts.SourceFile,
  printer: ts.Printer,
  content: string,
  variable: string | string[],
  imp: string
): string {
  const foundBindingVars: ts.NodeArray<ts.BindingElement> | undefined =
    ts.forEachChild(source, function analyze(node) {
      // we can only combine object binding patterns
      if (!Array.isArray(variable)) {
        return;
      }
      if (
        ts.isVariableStatement(node) &&
        ts.isVariableDeclaration(node.declarationList.declarations[0]) &&
        ts.isObjectBindingPattern(node.declarationList.declarations[0].name) &&
        node.declarationList.declarations[0].initializer !== undefined &&
        ts.isCallExpression(node.declarationList.declarations[0].initializer) &&
        node.declarationList.declarations[0].initializer.expression.getText() ===
          'require' &&
        ts.isStringLiteral(
          node.declarationList.declarations[0].initializer.arguments[0]
        ) &&
        node.declarationList.declarations[0].initializer.arguments[0].text ===
          imp
      ) {
        return node.declarationList.declarations[0].name.elements;
      }
    });

  if (foundBindingVars && Array.isArray(variable)) {
    const newVariables = variable.filter(
      (v) => !foundBindingVars.some((fv) => v === fv.name.getText())
    );
    if (newVariables.length === 0) {
      return content;
    }
    const isMultiLine = foundBindingVars.hasTrailingComma;
    const pos = foundBindingVars.end;
    const nodes = ts.factory.createNodeArray(
      newVariables.map((v) =>
        ts.factory.createBindingElement(undefined, undefined, v)
      )
    );
    const insert = printer.printList(
      ts.ListFormat.ObjectBindingPatternElements,
      nodes,
      source
    );
    return applyChangesToString(content, [
      {
        type: ChangeType.Insert,
        index: pos,
        text: isMultiLine ? `,\n${insert}` : `,${insert}`,
      },
    ]);
  }

  const hasSameIdentifierVar: boolean | undefined = ts.forEachChild(
    source,
    function analyze(node) {
      // we are searching for a single variable
      if (Array.isArray(variable)) {
        return;
      }
      if (
        ts.isVariableStatement(node) &&
        ts.isVariableDeclaration(node.declarationList.declarations[0]) &&
        ts.isIdentifier(node.declarationList.declarations[0].name) &&
        node.declarationList.declarations[0].name.getText() === variable &&
        node.declarationList.declarations[0].initializer !== undefined &&
        ts.isCallExpression(node.declarationList.declarations[0].initializer) &&
        node.declarationList.declarations[0].initializer.expression.getText() ===
          'require' &&
        ts.isStringLiteral(
          node.declarationList.declarations[0].initializer.arguments[0]
        ) &&
        node.declarationList.declarations[0].initializer.arguments[0].text ===
          imp
      ) {
        return true;
      }
    }
  );

  if (hasSameIdentifierVar) {
    return content;
  }

  // the import was not found, create a new one
  const requireStatement = generateRequire(
    typeof variable === 'string'
      ? variable
      : ts.factory.createObjectBindingPattern(
          variable.map((v) =>
            ts.factory.createBindingElement(undefined, undefined, v)
          )
        ),
    imp
  );
  const insert = printer.printNode(
    ts.EmitHint.Unspecified,
    requireStatement,
    source
  );
  return applyChangesToString(content, [
    {
      type: ChangeType.Insert,
      index: 0,
      text: `${insert}\n`,
    },
  ]);
}

function existsAsNamedOrDefaultImport(
  importClause: ts.ImportClause,
  variable: string | string[]
) {
  const isNamed =
    importClause.namedBindings && ts.isNamedImports(importClause.namedBindings);
  const name = importClause.name?.getText();
  if (Array.isArray(variable)) {
    return isNamed || (name !== undefined && variable.includes(name));
  }
  return isNamed || name === variable;
}
/**
 * Remove an import from flat config
 */
export function removeImportFromFlatConfig(
  content: string,
  variable: string,
  imp: string
): string {
  const source = ts.createSourceFile(
    '',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );

  const format = isEsmExport(source) ? 'mjs' : 'cjs';
  if (format === 'mjs') {
    return removeImportFromFlatConfigESM(source, content, variable, imp);
  } else {
    return removeImportFromFlatConfigCJS(source, content, variable, imp);
  }
}

function removeImportFromFlatConfigESM(
  source: ts.SourceFile,
  content: string,
  variable: string,
  imp: string
): string {
  const changes: StringChange[] = [];

  ts.forEachChild(source, (node) => {
    // we can only combine object binding patterns
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === imp &&
      node.importClause &&
      existsAsNamedOrDefaultImport(node.importClause, variable)
    ) {
      changes.push({
        type: ChangeType.Delete,
        start: node.pos,
        length: node.end - node.pos,
      });
    }
  });

  return applyChangesToString(content, changes);
}

function removeImportFromFlatConfigCJS(
  source: ts.SourceFile,
  content: string,
  variable: string,
  imp: string
): string {
  const changes: StringChange[] = [];
  ts.forEachChild(source, (node) => {
    if (
      !ts.isVariableStatement(node) ||
      !ts.isVariableDeclaration(node.declarationList.declarations[0])
    ) {
      return;
    }
    const declaration = node.declarationList.declarations[0];
    // Match both `const x = require(imp)` and a sole-binding
    // `const { x } = require(imp)`, so an object-binding import is removed too.
    const name = declaration.name;
    const bindsVariable =
      (ts.isIdentifier(name) && name.getText() === variable) ||
      (ts.isObjectBindingPattern(name) &&
        name.elements.length === 1 &&
        name.elements[0].name.getText() === variable);
    if (
      bindsVariable &&
      declaration.initializer !== undefined &&
      ts.isCallExpression(declaration.initializer) &&
      declaration.initializer.expression.getText() === 'require' &&
      ts.isStringLiteral(declaration.initializer.arguments[0]) &&
      declaration.initializer.arguments[0].text === imp
    ) {
      changes.push({
        type: ChangeType.Delete,
        start: node.pos,
        length: node.end - node.pos,
      });
    }
  });

  return applyChangesToString(content, changes);
}

/**
 * Whether a flat config uses an ESM `export default` (vs CJS `module.exports`).
 * AST-based so a commented-out `export default` in a CJS file isn't misdetected.
 */
export function isEsmExport(source: ts.SourceFile): boolean {
  return findExportDefaultStatement(source) !== undefined;
}

/**
 * Whether the flat config exports an array literal, the only export
 * `addBlockToFlatConfigExport` adds to.
 */
export function exportsFlatConfigArray(content: string): boolean {
  const source = ts.createSourceFile(
    '',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  return isEsmExport(source)
    ? findExportedArray(source) !== undefined
    : findModuleExports(source) !== undefined;
}

export function flatConfigUsesVariable(content: string, name: string): boolean {
  const source = ts.createSourceFile(
    '',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  const visit = (node: ts.Node): boolean =>
    (ts.isIdentifier(node) &&
      node.text === name &&
      !isPropertyKeyOrMemberName(node)) ||
    ts.forEachChild(node, visit) === true;
  return visit(source);
}

// These names neither declare nor reference a variable.
function isPropertyKeyOrMemberName(node: ts.Identifier): boolean {
  const { parent } = node;
  return (
    ((ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertyAccessExpression(parent)) &&
      parent.name === node) ||
    (ts.isBindingElement(parent) && parent.propertyName === node)
  );
}

/**
 * Injects new ts.expression to the end of the module.exports or export default array.
 */
export function addBlockToFlatConfigExport(
  content: string,
  config: ts.Expression | ts.SpreadElement,
  options: { insertAtTheEnd?: boolean; checkBaseConfig?: boolean } = {
    insertAtTheEnd: true,
  }
): string {
  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
  const source = ts.createSourceFile(
    '',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );

  // AST-based format detection so `module.exports = [...]` files with a
  // commented-out `export default` example aren't mis-routed to the ESM path.
  const format: 'mjs' | 'cjs' = isEsmExport(source) ? 'mjs' : 'cjs';

  // find the export default array statement
  if (format === 'mjs') {
    return addBlockToFlatConfigExportESM(
      content,
      config,
      source,
      printer,
      options
    );
  } else {
    return addBlockToFlatConfigExportCJS(
      content,
      config,
      source,
      printer,
      options
    );
  }
}

function addBlockToFlatConfigExportESM(
  content: string,
  config: ts.Expression | ts.SpreadElement,
  source: ts.SourceFile,
  printer: ts.Printer,
  options: { insertAtTheEnd?: boolean; checkBaseConfig?: boolean } = {
    insertAtTheEnd: true,
  }
): string {
  const exportArrayLiteral = findExportedArray(source);

  if (!exportArrayLiteral) return content;

  let updatedArrayElements: ts.Expression[];
  if (options.checkBaseConfig) {
    const baseConfigIndex = exportArrayLiteral.elements.findIndex(
      (el) =>
        ts.isSpreadElement(el) &&
        ts.isIdentifier(el.expression) &&
        el.expression.text === 'baseConfig'
    );
    if (baseConfigIndex >= 0) {
      const before = exportArrayLiteral.elements.slice(0, baseConfigIndex);
      const after = exportArrayLiteral.elements.slice(baseConfigIndex);
      updatedArrayElements = [...before, config, ...after];
    } else {
      updatedArrayElements = [...exportArrayLiteral.elements, config];
    }
  } else {
    updatedArrayElements = options.insertAtTheEnd
      ? [...exportArrayLiteral.elements, config]
      : [config, ...exportArrayLiteral.elements];
  }

  const updatedArrayLiteral = ts.factory.createArrayLiteralExpression(
    updatedArrayElements,
    true
  );

  if (!ts.isExportAssignment(exportArrayLiteral.parent)) {
    return applyChangesToString(content, [
      {
        type: ChangeType.Delete,
        start: exportArrayLiteral.getStart(),
        length: exportArrayLiteral.end - exportArrayLiteral.getStart(),
      },
      {
        type: ChangeType.Insert,
        index: exportArrayLiteral.getStart(),
        text: printer.printNode(
          ts.EmitHint.Expression,
          updatedArrayLiteral,
          source
        ),
      },
    ]);
  }

  const exportDefaultStatement = exportArrayLiteral.parent;
  const updatedExportDefault = ts.factory.createExportAssignment(
    undefined,
    false,
    updatedArrayLiteral
  );

  // update the existing export default array
  const updatedStatements = source.statements.map((statement) =>
    statement === exportDefaultStatement ? updatedExportDefault : statement
  );

  const updatedSource = ts.factory.updateSourceFile(source, updatedStatements);

  return printer
    .printFile(updatedSource)
    .replace(/export default/, '\nexport default');
}

function addBlockToFlatConfigExportCJS(
  content: string,
  config: ts.Expression | ts.SpreadElement,
  source: ts.SourceFile,
  printer: ts.Printer,
  options: { insertAtTheEnd?: boolean; checkBaseConfig?: boolean } = {
    insertAtTheEnd: true,
  }
): string {
  const exportsArray = ts.forEachChild(source, function analyze(node) {
    if (
      ts.isExpressionStatement(node) &&
      ts.isBinaryExpression(node.expression) &&
      node.expression.left.getText() === 'module.exports' &&
      ts.isArrayLiteralExpression(node.expression.right)
    ) {
      return node.expression.right.elements;
    }
  });

  // The config is not in the format that we generate with, skip update.
  // This could happen during `init-migration` when extracting config from the base, but
  // base config was not generated by Nx.
  if (!exportsArray) return content;

  const insert =
    '    ' +
    printer
      .printNode(ts.EmitHint.Expression, config, source)
      .replaceAll(/\n/g, '\n    ');

  if (options.checkBaseConfig) {
    const baseConfigElement = exportsArray.find(
      (el) =>
        ts.isSpreadElement(el) &&
        ts.isIdentifier(el.expression) &&
        el.expression.text === 'baseConfig'
    );
    if (baseConfigElement) {
      // Match baseConfig's indentation for consistent formatting
      const baseConfigStart = baseConfigElement.getStart();
      const lineStart = content.lastIndexOf('\n', baseConfigStart) + 1;
      const indentation = content.substring(lineStart, baseConfigStart);
      const configText = printer
        .printNode(ts.EmitHint.Expression, config, source)
        .replaceAll(/\n/g, `\n${indentation}`);
      return applyChangesToString(content, [
        {
          type: ChangeType.Insert,
          index: baseConfigStart,
          text: `${configText},\n${indentation}`,
        },
      ]);
    }
    // baseConfig not found — fall through to insertAtTheEnd behavior
  }

  if (options.insertAtTheEnd) {
    const index =
      exportsArray.length > 0
        ? exportsArray[exportsArray.length - 1].end
        : exportsArray.pos;
    return applyChangesToString(content, [
      {
        type: ChangeType.Insert,
        index,
        text: exportsArray.length > 0 ? `,\n${insert}` : `\n${insert}`,
      },
    ]);
  } else {
    const index =
      exportsArray.length > 0 ? exportsArray[0].pos : exportsArray.pos;
    return applyChangesToString(content, [
      {
        type: ChangeType.Insert,
        index,
        text: `\n${insert},\n`,
      },
    ]);
  }
}

export function removePlugin(
  content: string,
  pluginName: string,
  pluginImport: string
) {
  const source = ts.createSourceFile(
    '',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  const format = isEsmExport(source) ? 'mjs' : 'cjs';
  const changes: StringChange[] = [];
  if (format === 'mjs') {
    ts.forEachChild(source, function analyze(node) {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text === pluginImport
      ) {
        const importClause = node.importClause;

        if (
          importClause &&
          (importClause.name ||
            (importClause.namedBindings &&
              ts.isNamedImports(importClause.namedBindings)))
        ) {
          changes.push({
            type: ChangeType.Delete,
            start: node.pos,
            length: node.end - node.pos,
          });
        }
      }
    });
  } else {
    ts.forEachChild(source, function analyze(node) {
      if (
        ts.isVariableStatement(node) &&
        ts.isVariableDeclaration(node.declarationList.declarations[0]) &&
        node.declarationList.declarations[0].initializer !== undefined &&
        ts.isCallExpression(node.declarationList.declarations[0].initializer) &&
        node.declarationList.declarations[0].initializer.arguments.length &&
        ts.isStringLiteral(
          node.declarationList.declarations[0].initializer.arguments[0]
        ) &&
        node.declarationList.declarations[0].initializer.arguments[0].text ===
          pluginImport
      ) {
        changes.push({
          type: ChangeType.Delete,
          start: node.pos,
          length: node.end - node.pos,
        });
      }
    });
  }
  const blockElements = findExportedArray(source)?.elements;
  blockElements?.forEach((element) => {
    if (ts.isObjectLiteralExpression(element)) {
      const pluginsElem = element.properties.find(
        (prop) => prop.name?.getText() === 'plugins'
      ) as ts.PropertyAssignment;
      if (!pluginsElem) {
        return;
      }
      if (ts.isArrayLiteralExpression(pluginsElem.initializer)) {
        const pluginsArray = pluginsElem.initializer;
        const plugins = parseTextToJson(
          pluginsElem.initializer.getText().replace(SPREAD_ELEMENTS_REGEXP, '')
        );
        if (!plugins.includes(pluginName)) {
          return;
        }

        if (plugins.length > 1) {
          changes.push({
            type: ChangeType.Delete,
            start: pluginsArray.pos,
            length: pluginsArray.end - pluginsArray.pos,
          });
          changes.push({
            type: ChangeType.Insert,
            index: pluginsArray.pos,
            text: JSON.stringify(
              plugins.filter((p: string) => p !== pluginName)
            ),
          });
        } else {
          const keys = element.properties.map((prop) => prop.name?.getText());
          if (keys.length > 1) {
            const removeComma =
              keys.indexOf('plugins') < keys.length - 1 ||
              element.properties.hasTrailingComma;
            changes.push({
              type: ChangeType.Delete,
              start: pluginsElem.pos + (removeComma ? 1 : 0),
              length: pluginsElem.end - pluginsElem.pos + (removeComma ? 1 : 0),
            });
          } else {
            const removeComma =
              blockElements.indexOf(element) < blockElements.length - 1 ||
              blockElements.hasTrailingComma;
            changes.push({
              type: ChangeType.Delete,
              start: element.pos + (removeComma ? 1 : 0),
              length: element.end - element.pos + (removeComma ? 1 : 0),
            });
          }
        }
      } else if (ts.isObjectLiteralExpression(pluginsElem.initializer)) {
        const pluginsObj = pluginsElem.initializer;
        const plugin = pluginsObj.properties.find(
          (prop) =>
            prop.name !== undefined &&
            'text' in prop.name &&
            prop.name.text === pluginName
        );
        if (!plugin) {
          return;
        }
        if (pluginsObj.properties.length > 1) {
          const removeComma =
            pluginsObj.properties.indexOf(plugin) <
              pluginsObj.properties.length - 1 ||
            pluginsObj.properties.hasTrailingComma;
          changes.push({
            type: ChangeType.Delete,
            start: plugin.pos + (removeComma ? 1 : 0),
            length: plugin.end - plugin.pos + (removeComma ? 1 : 0),
          });
        } else {
          const keys = element.properties.map((prop) => prop.name?.getText());
          if (keys.length > 1) {
            const removeComma =
              keys.indexOf('plugins') < keys.length - 1 ||
              element.properties.hasTrailingComma;
            changes.push({
              type: ChangeType.Delete,
              start: pluginsElem.pos + (removeComma ? 1 : 0),
              length: pluginsElem.end - pluginsElem.pos + (removeComma ? 1 : 0),
            });
          } else {
            const removeComma =
              blockElements.indexOf(element) < blockElements.length - 1 ||
              blockElements.hasTrailingComma;
            changes.push({
              type: ChangeType.Delete,
              start: element.pos + (removeComma ? 1 : 0),
              length: element.end - element.pos + (removeComma ? 1 : 0),
            });
          }
        }
      }
    }
  });
  return applyChangesToString(content, changes);
}

export function removeCompatExtends(
  content: string,
  compatExtends: string[]
): string {
  const source = ts.createSourceFile(
    '',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  const changes: StringChange[] = [];
  const format = isEsmExport(source) ? 'mjs' : 'cjs';
  const exportsArray =
    format === 'mjs' ? findExportDefault(source) : findModuleExports(source);

  if (!exportsArray) {
    return content;
  }

  exportsArray.forEach((node) => {
    if (
      ts.isSpreadElement(node) &&
      ts.isCallExpression(node.expression) &&
      ts.isArrowFunction(node.expression.arguments[0]) &&
      ts.isParenthesizedExpression(node.expression.arguments[0].body) &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      ts.isCallExpression(node.expression.expression.expression)
    ) {
      const callExp = node.expression.expression.expression;
      if (
        ((callExp.expression.getText() === 'compat.config' &&
          callExp.arguments[0].getText().includes('extends')) ||
          callExp.expression.getText() === 'compat.extends') &&
        compatExtends.some((ext) =>
          callExp.arguments[0].getText().includes(ext)
        )
      ) {
        // remove the whole node
        changes.push({
          type: ChangeType.Delete,
          start: node.pos,
          length: node.end - node.pos,
        });
        // and replace it with new one
        const paramName =
          node.expression.arguments[0].parameters[0].name.getText();
        const body = node.expression.arguments[0].body.expression.getFullText();
        changes.push({
          type: ChangeType.Insert,
          index: node.pos,
          text:
            '\n' +
            body.replace(
              new RegExp(
                '[ \t]s*...' + paramName + '(\\.rules)?[ \t]*,?\\s*',
                'g'
              ),
              ''
            ),
        });
      }
    }
  });

  return applyChangesToString(content, changes);
}

export function removePredefinedConfigs(
  content: string,
  moduleImport: string,
  moduleVariable: string,
  configs: string[]
): string {
  const source = ts.createSourceFile(
    '',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  const format = isEsmExport(source) ? 'mjs' : 'cjs';
  const changes: StringChange[] = [];
  let removeImport = true;
  const exportsArray =
    format === 'mjs' ? findExportDefault(source) : findModuleExports(source);
  if (!exportsArray) {
    return content;
  }

  exportsArray.forEach((node) => {
    if (
      ts.isSpreadElement(node) &&
      ts.isElementAccessExpression(node.expression) &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      ts.isIdentifier(node.expression.expression.expression) &&
      node.expression.expression.expression.getText() === moduleVariable &&
      ts.isStringLiteral(node.expression.argumentExpression)
    ) {
      const config = node.expression.argumentExpression.getText();
      // Check the text without quotes
      if (configs.includes(config.substring(1, config.length - 1))) {
        changes.push({
          type: ChangeType.Delete,
          start: node.pos,
          length: node.end - node.pos + 1, // trailing comma
        });
      } else {
        // If there is still a config used, do not remove import
        removeImport = false;
      }
    }
  });

  let updated = applyChangesToString(content, changes);
  if (removeImport) {
    updated = removeImportFromFlatConfig(updated, moduleVariable, moduleImport);
  }
  return updated;
}

/**
 * Add plugins block to the top of the export blocks
 */
export function addPluginsToExportsBlock(
  content: string,
  plugins: { name: string; varName: string; imp: string }[]
): string {
  const pluginsBlock = ts.factory.createObjectLiteralExpression(
    [
      ts.factory.createPropertyAssignment(
        'plugins',
        ts.factory.createObjectLiteralExpression(
          plugins.map(({ name, varName }) => {
            return ts.factory.createPropertyAssignment(
              ts.factory.createStringLiteral(name),
              ts.factory.createIdentifier(varName)
            );
          })
        )
      ),
    ],
    false
  );
  return addBlockToFlatConfigExport(content, pluginsBlock, {
    insertAtTheEnd: false,
  });
}

/**
 * Adds compat if missing to flat config
 */
export function addFlatCompatToFlatConfig(content: string) {
  const result = addImportToFlatConfig(content, 'js', '@eslint/js');
  const source = ts.createSourceFile(
    '',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  const format = isEsmExport(source) ? 'mjs' : 'cjs';
  if (result.includes('const compat = new FlatCompat')) {
    return result;
  }

  if (format === 'mjs') {
    return addFlatCompatToFlatConfigESM(result);
  } else {
    return addFlatCompatToFlatConfigCJS(result);
  }
}

function addFlatCompatToFlatConfigCJS(content: string) {
  content = addImportToFlatConfig(content, ['FlatCompat'], '@eslint/eslintrc');
  const index = content.indexOf('module.exports');
  return applyChangesToString(content, [
    {
      type: ChangeType.Insert,
      index: index - 1,
      text: `
const compat = new FlatCompat({
  baseDirectory: __dirname,
  recommendedConfig: js.configs.recommended,
});
`,
    },
  ]);
}
function addFlatCompatToFlatConfigESM(content: string) {
  const importsToAdd = [
    { variable: 'js', module: '@eslint/js' },
    { variable: ['fileURLToPath'], module: 'url' },
    { variable: ['dirname'], module: 'path' },
    { variable: ['FlatCompat'], module: '@eslint/eslintrc' },
  ];

  for (const { variable, module } of importsToAdd) {
    content = addImportToFlatConfig(content, variable, module);
  }

  const source = ts.createSourceFile(
    '',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  const exportDefault = findExportDefaultStatement(source);
  if (!exportDefault) {
    throw new Error('Could not find the default export of the flat config.');
  }
  // `compat` must precede the array that uses it, which a top-level `const` declares above `export default`.
  const configStatement =
    findExportedDeclaration(source, exportDefault)?.parent.parent ??
    exportDefault;
  const index = configStatement.getStart();
  return applyChangesToString(content, [
    {
      type: ChangeType.Insert,
      index: index - 1,
      text: `
const compat = new FlatCompat({
  baseDirectory: dirname(fileURLToPath(import.meta.url)),
  recommendedConfig: js.configs.recommended,
});\n
`,
    },
  ]);
}

/**
 * Generate node list representing the imports and the exports blocks
 * Optionally add flat compat initialization
 */
export function createNodeList(
  importsMap: Map<string, string>,
  exportElements: ts.Expression[],
  format: 'mjs' | 'cjs'
): ts.NodeArray<
  | ts.ImportDeclaration
  | ts.VariableStatement
  | ts.ExpressionStatement
  | ts.ExportAssignment
  | ts.SourceFile
> {
  const importsList: (ts.ImportDeclaration | ts.VariableStatement)[] = [];

  Array.from(importsMap.entries()).forEach(([imp, varName]) => {
    if (format === 'mjs') {
      importsList.push(generateESMImport(varName, imp));
    } else {
      importsList.push(generateRequire(varName, imp));
    }
  });

  const exports =
    format === 'mjs'
      ? generateESMExport(exportElements, new Set(importsMap.values()))
      : [generateCJSExport(exportElements)];

  return ts.factory.createNodeArray([
    // add plugin imports
    ...importsList,
    ts.createSourceFile(
      '',
      '',
      ts.ScriptTarget.Latest,
      false,
      ts.ScriptKind.JS
    ),
    ...exports,
  ]);
}

const ESM_CONFIG_VARIABLE = 'eslintConfig';

function generateESMExport(
  elements: ts.Expression[],
  importedNames: ReadonlySet<string>
): [ts.VariableStatement, ts.ExportAssignment] {
  let name = ESM_CONFIG_VARIABLE;
  for (let suffix = 2; importedNames.has(name); suffix++) {
    name = `${ESM_CONFIG_VARIABLE}${suffix}`;
  }
  // eslint-config-next turns on `import/no-anonymous-default-export`, which reports `export default [...]`.
  return [
    ts.factory.createVariableStatement(
      undefined,
      ts.factory.createVariableDeclarationList(
        [
          ts.factory.createVariableDeclaration(
            name,
            undefined,
            undefined,
            ts.factory.createArrayLiteralExpression(elements, true)
          ),
        ],
        ts.NodeFlags.Const
      )
    ),
    ts.factory.createExportAssignment(
      undefined,
      false,
      ts.factory.createIdentifier(name)
    ),
  ];
}

function generateCJSExport(elements: ts.Expression[]): ts.ExpressionStatement {
  // creates: module.exports = [...]
  return ts.factory.createExpressionStatement(
    ts.factory.createBinaryExpression(
      ts.factory.createPropertyAccessExpression(
        ts.factory.createIdentifier('module'),
        ts.factory.createIdentifier('exports')
      ),
      ts.factory.createToken(ts.SyntaxKind.EqualsToken),
      ts.factory.createArrayLiteralExpression(elements, true)
    )
  );
}

export function generateSpreadElement(name: string): ts.SpreadElement {
  return ts.factory.createSpreadElement(ts.factory.createIdentifier(name));
}

export function generatePluginExtendsElement(
  plugins: string[]
): ts.SpreadElement {
  return ts.factory.createSpreadElement(
    ts.factory.createCallExpression(
      ts.factory.createPropertyAccessExpression(
        ts.factory.createIdentifier('compat'),
        ts.factory.createIdentifier('extends')
      ),
      undefined,
      plugins.map((plugin) => ts.factory.createStringLiteral(plugin))
    )
  );
}

export function generatePluginExtendsElementWithCompatFixup(
  plugin: string
): ts.SpreadElement {
  return ts.factory.createSpreadElement(
    ts.factory.createCallExpression(
      ts.factory.createIdentifier('fixupConfigRules'),
      undefined,
      [
        ts.factory.createCallExpression(
          ts.factory.createPropertyAccessExpression(
            ts.factory.createIdentifier('compat'),
            ts.factory.createIdentifier('extends')
          ),
          undefined,
          [ts.factory.createStringLiteral(plugin)]
        ),
      ]
    )
  );
}

/**
 * Stringifies TS nodes to file content string
 */
export function stringifyNodeList(nodes: ts.NodeArray<ts.Node>): string {
  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
  const resultFile = ts.createSourceFile(
    '',
    '',
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  const result = printer
    .printList(ts.ListFormat.MultiLine, nodes, resultFile)
    // add new line before compat initialization
    .replace(
      /const compat = new FlatCompat/,
      '\nconst compat = new FlatCompat'
    );

  if (result.includes('export default')) {
    return result
      .replace(new RegExp(`^const ${ESM_CONFIG_VARIABLE}\\d* =`, 'm'), '\n$&')
      .replace(/export default/, '\nexport default');
  } else {
    return result.replace(/module.exports/, '\nmodule.exports');
  }
}

/**
 * generates AST require statement
 */
export function generateRequire(
  variableName: string | ts.ObjectBindingPattern,
  imp: string
): ts.VariableStatement {
  return ts.factory.createVariableStatement(
    undefined,
    ts.factory.createVariableDeclarationList(
      [
        ts.factory.createVariableDeclaration(
          variableName,
          undefined,
          undefined,
          ts.factory.createCallExpression(
            ts.factory.createIdentifier('require'),
            undefined,
            [ts.factory.createStringLiteral(imp)]
          )
        ),
      ],
      ts.NodeFlags.Const
    )
  );
}

// Top level imports
export function generateESMImport(
  variableName: string | ts.ObjectBindingPattern,
  imp: string
): ts.ImportDeclaration {
  let importClause;

  if (typeof variableName === 'string') {
    // For single variable import e.g import foo from 'module';
    importClause = ts.factory.createImportClause(
      false,
      ts.factory.createIdentifier(variableName),
      undefined
    );
  } else {
    // For object binding pattern import e.g import { a, b, c } from 'module';
    importClause = ts.factory.createImportClause(
      false,
      undefined,
      ts.factory.createNamedImports(
        variableName.elements.map((element) => {
          const propertyName = element.propertyName
            ? ts.isIdentifier(element.propertyName)
              ? element.propertyName
              : ts.factory.createIdentifier(element.propertyName.getText())
            : undefined;

          return ts.factory.createImportSpecifier(
            false,
            propertyName,
            element.name as ts.Identifier
          );
        })
      )
    );
  }

  return ts.factory.createImportDeclaration(
    undefined,
    importClause,
    ts.factory.createStringLiteral(imp)
  );
}

/**
 * FROM: https://github.com/eslint/rewrite/blob/e2a7ec809db20e638abbad250d105ddbde88a8d5/packages/migrate-config/src/migrate-config.js#L222
 *
 * Converts a glob pattern to a format that can be used in a flat config.
 * @param {string} pattern The glob pattern to convert.
 * @returns {string} The converted glob pattern.
 */
function convertGlobPattern(pattern: string): string {
  const isNegated = pattern.startsWith('!');
  const patternToTest = isNegated ? pattern.slice(1) : pattern;
  // if the pattern is already in the correct format, return it
  if (patternToTest === '**' || patternToTest.includes('/')) {
    return pattern;
  }
  return `${isNegated ? '!' : ''}**/${patternToTest}`;
}

export function overrideNeedsCompat(
  override: Partial<Linter.ConfigOverride<Linter.RulesRecord>>
) {
  return override.env || override.extends || override.plugins;
}

/**
 * Generates an AST object or spread element representing a modern flat config entry,
 * based on a given legacy eslintrc JSON override object
 */
export function generateFlatOverride(
  _override: Partial<Linter.ConfigOverride<Linter.RulesRecord>> & {
    ignores?: Linter.FlatConfig['ignores'];
    languageOptions?: Linter.LanguageOptions;
  },
  format: 'mjs' | 'cjs',
  importsMap?: Map<string, string>,
  pluginEnvironmentGlobals: ts.Expression[] = []
): ts.ObjectLiteralExpression | ts.SpreadElement {
  const override = mapFilePaths(_override);

  // We do not need the compat tooling for this override
  if (!overrideNeedsCompat(override)) {
    // Ensure files is an array
    let files = override.files;
    if (typeof files === 'string') {
      files = [files];
    }

    const flatConfigOverride: Linter.FlatConfig = {
      files,
    };

    if (override.ignores) {
      flatConfigOverride.ignores = override.ignores;
    }

    if (override.rules) {
      flatConfigOverride.rules = override.rules;
    }

    // Copy over everything that stays the same
    // FROM: https://github.com/eslint/rewrite/blob/e2a7ec809db20e638abbad250d105ddbde88a8d5/packages/migrate-config/src/migrate-config.js#L38
    if (override.settings) {
      flatConfigOverride.settings = override.settings;
    }
    if (override.rules) {
      flatConfigOverride.rules = override.rules;
    }
    if (override.processor) {
      flatConfigOverride.processor = override.processor;
    }

    if (override.parser || override.parserOptions) {
      const languageOptions: Record<string, unknown> = {};
      if (override.parser) {
        languageOptions['parser'] = override.parser;
      }
      if (override.parserOptions) {
        languageOptions['parserOptions'] = override.parserOptions;
      }
      if (Object.keys(languageOptions).length) {
        flatConfigOverride.languageOptions = languageOptions;
      }
    }

    if (override['languageOptions']) {
      flatConfigOverride.languageOptions = override['languageOptions'];
    }

    if (override.excludedFiles) {
      flatConfigOverride.ignores = (
        Array.isArray(override.excludedFiles)
          ? override.excludedFiles
          : [override.excludedFiles]
      ).map((p) => convertGlobPattern(p));
    }

    return generateAst(flatConfigOverride, {
      keyToMatch: /^(parser|rules)$/,
      replacer: (propertyAssignment, propertyName) => {
        if (propertyName === 'rules') {
          // Add comment that user can override rules if there are no overrides.
          if (
            ts.isObjectLiteralExpression(propertyAssignment.initializer) &&
            propertyAssignment.initializer.properties.length === 0
          ) {
            return ts.addSyntheticLeadingComment(
              ts.factory.createPropertyAssignment(
                propertyAssignment.name,
                ts.factory.createObjectLiteralExpression([])
              ),

              ts.SyntaxKind.SingleLineCommentTrivia,
              ' Override or add rules here'
            );
          }
          return propertyAssignment;
        } else {
          // Change parser to import statement.
          return format === 'mjs'
            ? generateESMParserImport(override, importsMap)
            : generateCJSParserImport(override);
        }
      },
    });
  }

  // At this point we are applying the flat config compat tooling to the override.
  // Only destructure what Nx must remap or merge itself. Everything else, including
  // parser and parserOptions, stays in `rest` so FlatCompat translates it: it resolves
  // the parser to a module reference and hoists ecmaVersion/sourceType out of
  // parserOptions, which re-emitting them by hand does not do.
  let { excludedFiles, rules, files, ...rest } = override;

  // eslintrc accepts `parser: null` to mean "use the default parser". Flat config
  // has no null-parser concept and FlatCompat throws on it, so omit the key.
  if (rest.parser === null) {
    delete rest.parser;
  }

  const objectLiteralElements: ts.ObjectLiteralElementLike[] = [
    ts.factory.createSpreadAssignment(ts.factory.createIdentifier('config')),
  ];

  // If converting the JS rule, then we need to match ESLint default and also include .cjs and .mjs files.
  if (
    (Array.isArray(rest.extends) &&
      rest.extends.includes('plugin:@nx/javascript')) ||
    rest.extends === 'plugin:@nx/javascript'
  ) {
    const newFiles = new Set(files);
    newFiles.add('**/*.js');
    newFiles.add('**/*.jsx');
    newFiles.add('**/*.cjs');
    newFiles.add('**/*.mjs');
    files = Array.from(newFiles);
  }
  // If converting the TS rule, then we need to match ESLint default and also include .cts and .mts files.
  if (
    (Array.isArray(rest.extends) &&
      rest.extends.includes('plugin:@nx/typescript')) ||
    rest.extends === 'plugin:@nx/typescript'
  ) {
    const newFiles = new Set(files);
    newFiles.add('**/*.ts');
    newFiles.add('**/*.tsx');
    newFiles.add('**/*.cts');
    newFiles.add('**/*.mts');
    files = Array.from(newFiles);
  }

  addTSObjectProperty(objectLiteralElements, 'files', files);
  addTSObjectProperty(objectLiteralElements, 'excludedFiles', excludedFiles);

  // Apply rules (and spread ...config.rules into it as the first assignment)
  addTSObjectProperty(objectLiteralElements, 'rules', rules || {});
  const rulesObjectAST = objectLiteralElements.pop() as ts.PropertyAssignment;
  const rulesObjectInitializer =
    rulesObjectAST.initializer as ts.ObjectLiteralExpression;
  const spreadAssignment = ts.factory.createSpreadAssignment(
    ts.factory.createIdentifier('config.rules')
  );
  const updatedRulesProperties = [
    spreadAssignment,
    ...rulesObjectInitializer.properties,
  ];
  objectLiteralElements.push(
    ts.factory.createPropertyAssignment(
      'rules',
      ts.factory.createObjectLiteralExpression(updatedRulesProperties, true)
    )
  );

  return ts.factory.createSpreadElement(
    ts.factory.createCallExpression(
      ts.factory.createPropertyAccessExpression(
        ts.factory.createCallExpression(
          ts.factory.createPropertyAccessExpression(
            ts.factory.createIdentifier('compat'),
            ts.factory.createIdentifier('config')
          ),
          undefined,
          [
            addSpreadGlobals(
              generateAst<ts.ObjectLiteralExpression>(rest),
              pluginEnvironmentGlobals
            ),
          ]
        ),
        ts.factory.createIdentifier('map')
      ),
      undefined,
      [
        ts.factory.createArrowFunction(
          undefined,
          undefined,
          [
            ts.factory.createParameterDeclaration(
              undefined,
              undefined,
              'config'
            ),
          ],
          undefined,
          ts.factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
          ts.factory.createParenthesizedExpression(
            ts.factory.createObjectLiteralExpression(
              objectLiteralElements,
              true
            )
          )
        ),
      ]
    )
  );
}

// FlatCompat drops a `<plugin>/<name>` environment unless the override itself loads the plugin.
// It turns `globals` into `languageOptions.globals` for the override's files.
function addSpreadGlobals(
  config: ts.ObjectLiteralExpression,
  spreads: ts.Expression[]
): ts.ObjectLiteralExpression {
  if (spreads.length === 0) {
    return config;
  }
  const globals = config.properties.find(
    (property): property is ts.PropertyAssignment =>
      ts.isPropertyAssignment(property) &&
      ts.isIdentifier(property.name) &&
      property.name.text === 'globals'
  );
  const declared =
    globals && ts.isObjectLiteralExpression(globals.initializer)
      ? globals.initializer.properties
      : [];
  return ts.factory.updateObjectLiteralExpression(config, [
    ...config.properties.filter((property) => property !== globals),
    ts.factory.createPropertyAssignment(
      'globals',
      ts.factory.createObjectLiteralExpression(
        [
          ...spreads.map((spread) => ts.factory.createSpreadAssignment(spread)),
          ...declared,
        ],
        true
      )
    ),
  ]);
}

function generateESMParserImport(
  override: Partial<Linter.ConfigOverride<Linter.RulesRecord>> & {
    ignores?: Linter.FlatConfig['ignores'];
    languageOptions?: Linter.LanguageOptions;
  },
  importsMap?: Map<string, string>
): ts.PropertyAssignment {
  const parser =
    override['languageOptions']?.['parserOptions']?.parser ??
    override['languageOptions']?.parser ??
    override.parser;
  // Dynamic `await import()` doesn't expose top-level CJS exports (e.g. `parseForESLint`)
  // because those are nested under `.default`. Use a hoisted static import instead so the
  // resolved binding matches the parser's module.exports shape.
  if (importsMap) {
    const parserName = importsMap.get(parser) ?? names(parser).propertyName;
    importsMap.set(parser, parserName);
    return ts.factory.createPropertyAssignment(
      'parser',
      ts.factory.createIdentifier(parserName)
    );
  }
  return ts.factory.createPropertyAssignment(
    'parser',
    ts.factory.createAwaitExpression(
      ts.factory.createCallExpression(
        ts.factory.createIdentifier('import'),
        undefined,
        [ts.factory.createStringLiteral(parser)]
      )
    )
  );
}

function generateCJSParserImport(
  override: Partial<Linter.ConfigOverride<Linter.RulesRecord>> & {
    ignores?: Linter.FlatConfig['ignores'];
    languageOptions?: Linter.LanguageOptions;
  }
): ts.PropertyAssignment {
  return ts.factory.createPropertyAssignment(
    'parser',
    ts.factory.createCallExpression(
      ts.factory.createIdentifier('require'),
      undefined,
      [
        ts.factory.createStringLiteral(
          override['languageOptions']?.['parserOptions']?.parser ??
            override['languageOptions']?.parser ??
            override.parser
        ),
      ]
    )
  );
}

export function generateFlatPredefinedConfig(
  predefinedConfigName: string,
  moduleName = 'nx',
  spread = true
): ts.ObjectLiteralExpression | ts.SpreadElement | ts.ElementAccessExpression {
  const node = ts.factory.createElementAccessExpression(
    ts.factory.createPropertyAccessExpression(
      ts.factory.createIdentifier(moduleName),
      ts.factory.createIdentifier('configs')
    ),
    ts.factory.createStringLiteral(predefinedConfigName)
  );

  return spread ? ts.factory.createSpreadElement(node) : node;
}

const DEFAULT_TYPED_LINTING_FILES = [
  '**/*.ts',
  '**/*.tsx',
  '**/*.js',
  '**/*.jsx',
];

/**
 * Generates the AST for a `parserOptions` object that enables typed linting
 * via typescript-eslint's project service (the recommended approach since
 * typescript-eslint v8).
 *
 * Emits `tsconfigRootDir: import.meta.dirname` for `mjs` and
 * `tsconfigRootDir: __dirname` for `cjs`.
 */
function generateProjectServiceParserOptions(
  format: 'mjs' | 'cjs'
): ts.ObjectLiteralExpression {
  return ts.factory.createObjectLiteralExpression(
    [
      ts.factory.createPropertyAssignment(
        'projectService',
        ts.factory.createTrue()
      ),
      generateProjectDefusingAssignment(),
      ts.factory.createPropertyAssignment(
        'tsconfigRootDir',
        format === 'mjs'
          ? ts.factory.createPropertyAccessExpression(
              ts.factory.createMetaProperty(
                ts.SyntaxKind.ImportKeyword,
                ts.factory.createIdentifier('meta')
              ),
              ts.factory.createIdentifier('dirname')
            )
          : ts.factory.createIdentifier('__dirname')
      ),
    ],
    true
  );
}

/**
 * ESLint merges `parserOptions` across every config entry matching a file, and
 * typescript-eslint rejects a merged truthy `project` next to `projectService`.
 * A config can pick one up from anywhere it extends, spreads in, or composes,
 * and several of those routes cannot be read statically, so the block
 * neutralizes it outright. The comment carries the condition for dropping it,
 * since only the user can check what the configs they pull in set.
 */
function generateProjectDefusingAssignment(): ts.PropertyAssignment {
  const assignment = ts.factory.createPropertyAssignment(
    'project',
    ts.factory.createNull()
  );
  ts.addSyntheticLeadingComment(
    assignment,
    ts.SyntaxKind.SingleLineCommentTrivia,
    ' `projectService` conflicts with a `parserOptions.project` set by any config',
    true
  );
  ts.addSyntheticLeadingComment(
    assignment,
    ts.SyntaxKind.SingleLineCommentTrivia,
    ' merged into this one. Remove this once you know none of them set it.',
    true
  );

  return assignment;
}

/**
 * Generates a flat-config override block enabling typed linting via the
 * project service. Default files match the typed-linting block that
 * generators historically emitted via `parserOptions.project`.
 */
export function generateTypedLintingFlatConfigOverride(
  format: 'mjs' | 'cjs',
  files: string[] = DEFAULT_TYPED_LINTING_FILES
): ts.ObjectLiteralExpression {
  return ts.factory.createObjectLiteralExpression(
    [
      ts.factory.createPropertyAssignment(
        'files',
        ts.factory.createArrayLiteralExpression(
          files.map((f) => ts.factory.createStringLiteral(f)),
          true
        )
      ),
      ts.factory.createPropertyAssignment(
        'languageOptions',
        ts.factory.createObjectLiteralExpression(
          [
            ts.factory.createPropertyAssignment(
              'parserOptions',
              generateProjectServiceParserOptions(format)
            ),
          ],
          true
        )
      ),
    ],
    true
  );
}

export function mapFilePaths<
  T extends Partial<Linter.ConfigOverride<Linter.RulesRecord>>,
>(_override: T) {
  const override: T = {
    ..._override,
  };
  // Dedupe after mapping — both source-side duplicates and glob-mapping collisions collapse.
  const normalize = (value: string | string[]): string[] =>
    Array.from(
      new Set((Array.isArray(value) ? value : [value]).map(mapFilePath))
    );
  if (override.files) {
    override.files = normalize(override.files);
  }
  if (override.excludedFiles) {
    override.excludedFiles = normalize(override.excludedFiles);
  }
  return override;
}

function addTSObjectProperty(
  elements: ts.ObjectLiteralElementLike[],
  key: string,
  value: unknown
) {
  if (value) {
    elements.push(ts.factory.createPropertyAssignment(key, generateAst(value)));
  }
}

/**
 * Generates an AST from a JSON-type input
 */
export function generateAst<T>(
  input: unknown,
  propertyAssignmentReplacer?: {
    keyToMatch: RegExp | string;
    replacer: (
      propertyAssignment: ts.PropertyAssignment,
      propertyName: string
    ) => ts.PropertyAssignment;
  }
): T {
  if (Array.isArray(input)) {
    return ts.factory.createArrayLiteralExpression(
      input.map((item) =>
        generateAst<ts.Expression>(item, propertyAssignmentReplacer)
      ),
      true // Always treat as multiline, using item.length does not work in all cases
    ) as T;
  }
  if (input === null) {
    return ts.factory.createNull() as T;
  }
  if (typeof input === 'object') {
    return ts.factory.createObjectLiteralExpression(
      generatePropertyAssignmentsFromObjectEntries(
        input,
        propertyAssignmentReplacer
      ),
      true // Always treat as multiline, using  Object.keys(input).length > 1 does not work in all cases
    ) as T;
  }
  if (typeof input === 'string') {
    return ts.factory.createStringLiteral(input) as T;
  }
  if (typeof input === 'number') {
    if (input < 0) {
      return ts.factory.createPrefixUnaryExpression(
        ts.SyntaxKind.MinusToken,
        ts.factory.createNumericLiteral(Math.abs(input))
      ) as T;
    } else {
      return ts.factory.createNumericLiteral(input) as T;
    }
  }
  if (typeof input === 'boolean') {
    return (input ? ts.factory.createTrue() : ts.factory.createFalse()) as T;
  }
  // since we are parsing JSON, this should never happen
  throw new Error(`Unknown type: ${typeof input} `);
}

function generatePropertyAssignmentsFromObjectEntries(
  input: object,
  propertyAssignmentReplacer?: {
    keyToMatch: RegExp | string;
    replacer: (
      propertyAssignment: ts.PropertyAssignment,
      propertyName: string
    ) => ts.PropertyAssignment;
  }
): ts.PropertyAssignment[] {
  return Object.entries(input)
    .filter(([_, value]) => value !== undefined)
    .map(([key, value]) => {
      const original = ts.factory.createPropertyAssignment(
        isValidKey(key) ? key : ts.factory.createStringLiteral(key),
        generateAst<ts.Expression>(value, propertyAssignmentReplacer)
      );
      if (
        propertyAssignmentReplacer &&
        (typeof propertyAssignmentReplacer.keyToMatch === 'string'
          ? key === propertyAssignmentReplacer.keyToMatch
          : propertyAssignmentReplacer.keyToMatch.test(key))
      ) {
        return propertyAssignmentReplacer.replacer(original, key);
      }
      return original;
    });
}

function isValidKey(key: string): boolean {
  return /^[a-zA-Z0-9_]+$/.test(key);
}
