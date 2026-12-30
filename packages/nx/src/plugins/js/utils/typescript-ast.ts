import { join } from 'path';
import type * as ts from 'typescript';
import { workspaceRoot } from '../../../utils/workspace-root';
import {
  getTypescriptBackend,
  unhandledTypescriptBackend,
  withTypescriptApi,
  type ApiTypescriptBackend,
  type ClassicTypescriptBackend,
  type TypescriptAstGuardsModule,
} from './typescript-backend';
import {
  createTypescriptPrinter,
  type TypescriptPrinter,
} from './typescript-printer';
import type {
  ClassicTypescript,
  IfClassicTypescript,
} from './classic-typescript';
import type {
  LanguageVariant,
  Node,
  NodeArray,
  NumericLiteral,
  ScriptTarget,
  SourceFile,
  SymbolFlags,
  SyntaxKind,
} from './typescript-types';
/** @ts-ignore resolves only when `typescript` is >= 7.1 */
import type * as apiAst from 'typescript/ast';
/** @ts-ignore resolves only when `typescript` is >= 7.1 */
import type * as apiFactory from 'typescript/ast/factory';
/** @ts-ignore resolves only when `typescript` is >= 7.1 */
import type * as apiGuards from 'typescript/ast/is';
/** @ts-ignore resolves only when `typescript` is >= 7.1 */
import type { SymbolFlags as ApiSymbolFlags } from 'typescript/sync';

/** @ts-ignore resolves only when `typescript` is >= 7.1 */
type ApiProgram = import('typescript/sync').Program;

// TypeScript 6 guards that TypeScript 7.1 exports under another name.
type RenamedNodeGuard =
  | 'isMethodSignature'
  | 'isParameter'
  | 'isPropertySignature'
  | 'isStringLiteralLike'
  | 'isTypeAssertionExpression';

// TypeScript 6 kinds TypeScript 7.1 does not have. 7.1 names `EndOfFileToken`
// `EndOfFile`, and the adapter aliases it.
type AbsentSyntaxKind =
  | 'AssertClause'
  | 'AssertEntry'
  | 'Bundle'
  | 'CommaListExpression'
  | 'ImportTypeAssertionContainer'
  | 'JSDocAuthorTag'
  | 'JSDocClassTag'
  | 'JSDocComment'
  | 'JSDocEnumTag'
  | 'JSDocFunctionType'
  | 'JSDocMemberName'
  | 'JSDocNamepathType'
  | 'JSDocTag'
  | 'JSDocUnknownType'
  | 'ShebangTrivia';

// An enum without the members TypeScript 7.1 lacks. `Omit` drops the number to
// name lookup. `K` is not `keyof E` because TypeScript 5.9 lacks some members.
type EnumWithout<E, K extends PropertyKey> = Omit<E, K> & {
  readonly [value: number]: string;
};

type FactoryMember =
  | 'createArrayLiteralExpression'
  | 'createArrowFunction'
  | 'createAwaitExpression'
  | 'createBinaryExpression'
  | 'createBindingElement'
  | 'createCallExpression'
  | 'createElementAccessChain'
  | 'createElementAccessExpression'
  | 'createExportAssignment'
  | 'createExpressionStatement'
  | 'createFalse'
  | 'createIdentifier'
  | 'createImportClause'
  | 'createImportDeclaration'
  | 'createImportSpecifier'
  | 'createMetaProperty'
  | 'createNamedImports'
  | 'createNull'
  | 'createObjectBindingPattern'
  | 'createObjectLiteralExpression'
  | 'createParameterDeclaration'
  | 'createParenthesizedExpression'
  | 'createPrefixUnaryExpression'
  | 'createPropertyAccessChain'
  | 'createPropertyAccessExpression'
  | 'createPropertyAssignment'
  | 'createSpreadAssignment'
  | 'createSpreadElement'
  | 'createStringLiteral'
  | 'createToken'
  | 'createTrue'
  | 'createVariableDeclaration'
  | 'createVariableDeclarationList'
  | 'createVariableStatement'
  | 'updateArrayLiteralExpression'
  | 'updateCallExpression'
  | 'updateImportDeclaration'
  | 'updateNamedImports'
  | 'updateNewExpression'
  | 'updateObjectLiteralExpression';

// The node builders both versions have, with TypeScript 6's signatures.
type ClassicTypescriptFactory = Pick<
  ClassicTypescript['factory'],
  FactoryMember
> & {
  // TypeScript 7.1 takes positions after the elements, not a trailing comma.
  createNodeArray<T extends Node>(elements?: readonly T[]): NodeArray<T>;
  // The adapter drops TypeScript 6's `numericLiteralFlags` argument.
  createNumericLiteral(value: string | number): NumericLiteral;
};

// Guards both versions export that answer differently for some nodes.
const divergentNodeGuards = [
  'isCallLikeExpression',
  'isConciseBody',
  'isDeclarationName',
  'isDestructuringAssignment',
  'isEmptyBindingElement',
  'isExpression',
  'isForInitializer',
  'isLiteralExpression',
  'isLiteralTypeLiteral',
  'isPropertyName',
  'isPropertyNameLiteral',
  'isRestParameter',
  'isStatement',
  'isTypeNode',
  'isValidTypeOnlyAliasUseSite',
] as const;

/**
 * The part of the TypeScript module that parses and reads source code, from
 * the workspace's TypeScript. Node kinds differ between TypeScript versions,
 * so compare them only with this object's `SyntaxKind`.
 *
 * Trees match TypeScript 6's, except that TypeScript 7.1 parses an array
 * binding hole as a `BindingElement`, interface `extends` and class
 * `implements` types as `TypeReference`s, and gives the inner declaration of
 * `namespace A.B` an `export` modifier.
 *
 * Print nodes built with `factory` through {@link printNode}.
 */
export type TypescriptAst = IfClassicTypescript<
  ClassicTypescriptAst,
  ApiTypescriptAst
>;

type ClassicTypescriptAst = Pick<
  ClassicTypescript,
  | 'canHaveModifiers'
  | 'createSourceFile'
  | 'forEachChild'
  | 'getJSDocTags'
  | 'getLeadingCommentRanges'
  | 'getModifiers'
  | 'getTrailingCommentRanges'
  | 'LanguageVariant'
  | RenamedNodeGuard
  | Exclude<
      Extract<
        keyof ClassicTypescript & keyof TypescriptAstGuardsModule,
        `is${string}`
      >,
      (typeof divergentNodeGuards)[number]
    >
> & {
  // TypeScript 7.1's scanner takes no error callback.
  createScanner(
    languageVersion: ScriptTarget,
    skipTrivia: boolean,
    languageVariant?: LanguageVariant,
    textInitial?: string,
    onError?: undefined,
    start?: number,
    length?: number
  ): ClassicTypescriptScanner;
  factory: ClassicTypescriptFactory;
  NodeFlags: Pick<ClassicTypescript['NodeFlags'], 'BlockScoped' | 'Const'>;
  ScriptKind: EnumWithout<
    ClassicTypescript['ScriptKind'],
    'Deferred' | 'External'
  >;
  ScriptTarget: EnumWithout<
    ClassicTypescript['ScriptTarget'],
    'ES3' | 'ES5' | 'LatestStandard'
  >;
  SymbolFlags: Pick<ClassicTypescript['SymbolFlags'], 'Alias' | 'Value'>;
  SyntaxKind: EnumWithout<ClassicTypescript['SyntaxKind'], AbsentSyntaxKind>;
};

// The scanner members TypeScript 7.1 also has.
type ClassicTypescriptScanner = Omit<
  ReturnType<ClassicTypescript['createScanner']>,
  | 'getStartPos'
  | 'getTextPos'
  | 'getTokenPos'
  | 'setJSDocParsingMode'
  | 'setOnError'
  | 'setScriptKind'
  | 'setScriptTarget'
  | 'setTextPos'
>;

// The object the adapter builds over the 7.1 API, typed with 7.1's nodes. It
// has the 7.1 guards that answer as TypeScript 6's do, and TypeScript 6's
// parameter lists where the two APIs differ.
type ApiTypescriptAst = Omit<
  typeof apiGuards,
  (typeof divergentNodeGuards)[number] | keyof ApiTypescriptAstMembers
> &
  ApiTypescriptAstMembers;

// Properties, not methods, as in `ApiTypescriptFactory`.
interface ApiTypescriptAstMembers {
  // Both versions also match a `JSDocSignature`, which TypeScript 6's
  // declared type leaves out.
  isFunctionLike: (
    node: apiAst.Node | undefined
  ) => node is apiAst.SignatureDeclaration;
  isMethodSignature: typeof apiGuards.isMethodSignatureDeclaration;
  isParameter: typeof apiGuards.isParameterDeclaration;
  isPropertySignature: typeof apiGuards.isPropertySignatureDeclaration;
  isStringLiteralLike: typeof apiGuards.isStringLiteralLikeNode;
  isTypeAssertionExpression: typeof apiGuards.isTypeAssertion;
  canHaveModifiers: typeof apiGuards.canHaveModifiers;
  createScanner: (
    languageVersion: apiAst.ScriptTarget,
    skipTrivia: boolean,
    languageVariant?: apiAst.LanguageVariant,
    textInitial?: string,
    onError?: undefined,
    start?: number,
    length?: number
  ) => ReturnType<typeof apiAst.createScanner>;
  createSourceFile: (
    fileName: string,
    sourceText: string,
    languageVersionOrOptions:
      | apiAst.ScriptTarget
      | {
          languageVersion: apiAst.ScriptTarget;
          // TypeScript 6's other options, which the adapter can't apply.
          impliedNodeFormat?: never;
          setExternalModuleIndicator?: never;
          jsDocParsingMode?: never;
        },
    setParentNodes?: boolean,
    scriptKind?: apiAst.ScriptKind
  ) => apiAst.SourceFile;
  forEachChild: <T>(
    node: apiAst.Node,
    cbNode: (node: apiAst.Node) => T | undefined,
    cbNodes?: (nodes: apiAst.NodeArray<apiAst.Node>) => T | undefined
  ) => T | undefined;
  getModifiers: (
    node: ApiNodeWithModifiers
  ) => readonly apiAst.Modifier[] | undefined;
  getJSDocTags: typeof apiAst.getJSDocTags;
  getLeadingCommentRanges: typeof apiAst.getLeadingCommentRanges;
  getTrailingCommentRanges: typeof apiAst.getTrailingCommentRanges;
  factory: ApiTypescriptFactory;
  LanguageVariant: typeof apiAst.LanguageVariant;
  NodeFlags: Pick<typeof apiAst.NodeFlags, 'BlockScoped' | 'Const'>;
  ScriptKind: typeof apiAst.ScriptKind;
  ScriptTarget: typeof apiAst.ScriptTarget;
  SymbolFlags: Pick<typeof ApiSymbolFlags, 'Alias' | 'Value'>;
  SyntaxKind: typeof apiAst.SyntaxKind & {
    readonly EndOfFileToken: apiAst.SyntaxKind.EndOfFile;
  };
}

// 7.1 has no `HasModifiers` type.
type ApiNodeWithModifiers = apiAst.Node & {
  readonly modifiers?: apiAst.NodeArray<apiAst.ModifierLike>;
};

// The builders whose 7.1 signatures the adapter keeps.
type ApiPassThroughFactory = Pick<
  typeof apiFactory,
  | 'createAwaitExpression'
  | 'createExpressionStatement'
  | 'createIdentifier'
  | 'createImportDeclaration'
  | 'createImportSpecifier'
  | 'createMetaProperty'
  | 'createNamedImports'
  | 'createObjectBindingPattern'
  | 'createParenthesizedExpression'
  | 'createPrefixUnaryExpression'
  | 'createSpreadAssignment'
  | 'createSpreadElement'
  | 'updateArrayLiteralExpression'
  | 'updateImportDeclaration'
  | 'updateNamedImports'
  | 'updateNewExpression'
  | 'updateObjectLiteralExpression'
>;

// The builders the adapter wraps to take TypeScript 6's parameter lists.
// Properties, not methods: `satisfies` accepts a method taking `never`.
interface ApiTypescriptFactory extends ApiPassThroughFactory {
  createArrayLiteralExpression: (
    elements?: readonly apiAst.Expression[],
    multiLine?: boolean
  ) => apiAst.ArrayLiteralExpression;
  createArrowFunction: (
    modifiers: readonly apiAst.ModifierLike[] | undefined,
    typeParameters: readonly apiAst.TypeParameterDeclaration[] | undefined,
    parameters: readonly apiAst.ParameterDeclaration[],
    type: apiAst.TypeNode | undefined,
    equalsGreaterThanToken: apiAst.EqualsGreaterThanToken | undefined,
    body: apiAst.ConciseBody
  ) => apiAst.ArrowFunction;
  createBinaryExpression: (
    left: apiAst.Expression,
    operator: apiAst.BinaryOperator | apiAst.BinaryOperatorToken,
    right: apiAst.Expression
  ) => apiAst.BinaryExpression;
  createBindingElement: (
    dotDotDotToken: apiAst.DotDotDotToken | undefined,
    propertyName: string | apiAst.PropertyName | undefined,
    name: string | apiAst.BindingName,
    initializer?: apiAst.Expression
  ) => apiAst.BindingElement;
  createCallExpression: (
    expression: apiAst.Expression,
    typeArguments: readonly apiAst.TypeNode[] | undefined,
    argumentsArray: readonly apiAst.Expression[] | undefined
  ) => apiAst.CallExpression;
  createElementAccessChain: (
    expression: apiAst.Expression,
    questionDotToken: apiAst.QuestionDotToken | undefined,
    index: number | apiAst.Expression
  ) => apiAst.ElementAccessExpression;
  createElementAccessExpression: (
    expression: apiAst.Expression,
    index: number | apiAst.Expression
  ) => apiAst.ElementAccessExpression;
  createExportAssignment: (
    modifiers: readonly apiAst.ModifierLike[] | undefined,
    isExportEquals: boolean | undefined,
    expression: apiAst.Expression
  ) => apiAst.ExportAssignment;
  createFalse: () => apiAst.KeywordExpression<apiAst.SyntaxKind.FalseKeyword>;
  createImportClause: {
    (
      phaseModifier: apiAst.ImportPhaseModifierSyntaxKind | undefined,
      name: apiAst.Identifier | undefined,
      namedBindings: apiAst.NamedImportBindings | undefined
    ): apiAst.ImportClause;
    /** @deprecated */
    (
      isTypeOnly: boolean,
      name: apiAst.Identifier | undefined,
      namedBindings: apiAst.NamedImportBindings | undefined
    ): apiAst.ImportClause;
  };
  createNodeArray: <T extends apiAst.Node>(
    elements?: readonly T[]
  ) => apiAst.NodeArray<T>;
  createNull: () => apiAst.KeywordExpression<apiAst.SyntaxKind.NullKeyword>;
  createNumericLiteral: (value: string | number) => apiAst.NumericLiteral;
  createObjectLiteralExpression: (
    properties?: readonly apiAst.ObjectLiteralElementLike[],
    multiLine?: boolean
  ) => apiAst.ObjectLiteralExpression;
  createParameterDeclaration: (
    modifiers: readonly apiAst.ModifierLike[] | undefined,
    dotDotDotToken: apiAst.DotDotDotToken | undefined,
    name: string | apiAst.BindingName,
    questionToken?: apiAst.QuestionToken,
    type?: apiAst.TypeNode,
    initializer?: apiAst.Expression
  ) => apiAst.ParameterDeclaration;
  createPropertyAccessChain: (
    expression: apiAst.Expression,
    questionDotToken: apiAst.QuestionDotToken | undefined,
    name: string | apiAst.MemberName
  ) => apiAst.PropertyAccessExpression;
  createPropertyAccessExpression: (
    expression: apiAst.Expression,
    name: string | apiAst.MemberName
  ) => apiAst.PropertyAccessExpression;
  createPropertyAssignment: (
    name: string | apiAst.PropertyName,
    initializer: apiAst.Expression
  ) => apiAst.PropertyAssignment;
  createStringLiteral: (
    text: string,
    isSingleQuote?: boolean
  ) => apiAst.StringLiteral;
  // 7.1 types every token as `Token` and takes more kinds, such as
  // `Identifier`. TypeScript 6 types keyword expressions and keyword types.
  createToken: {
    <
      TKind extends
        | apiAst.SyntaxKind.SuperKeyword
        | apiAst.SyntaxKind.ThisKeyword
        | apiAst.SyntaxKind.NullKeyword
        | apiAst.SyntaxKind.TrueKeyword
        | apiAst.SyntaxKind.FalseKeyword,
    >(
      token: TKind
    ): apiAst.KeywordExpression<TKind>;
    <TKind extends apiAst.KeywordTypeSyntaxKind>(
      token: TKind
    ): apiAst.KeywordTypeNode<TKind>;
    <
      TKind extends
        | apiAst.SyntaxKind.Unknown
        | apiAst.SyntaxKind.EndOfFile
        | apiAst.PunctuationSyntaxKind
        | apiAst.ModifierSyntaxKind
        | apiAst.KeywordSyntaxKind,
    >(
      token: TKind
    ): apiAst.Token<TKind>;
  };
  createTrue: () => apiAst.KeywordExpression<apiAst.SyntaxKind.TrueKeyword>;
  createVariableDeclaration: (
    name: string | apiAst.BindingName,
    exclamationToken?: apiAst.ExclamationToken,
    type?: apiAst.TypeNode,
    initializer?: apiAst.Expression
  ) => apiAst.VariableDeclaration;
  createVariableDeclarationList: (
    declarations: readonly apiAst.VariableDeclaration[],
    flags?: apiAst.NodeFlags
  ) => apiAst.VariableDeclarationList;
  createVariableStatement: (
    modifiers: readonly apiAst.ModifierLike[] | undefined,
    declarationList:
      | apiAst.VariableDeclarationList
      | readonly apiAst.VariableDeclaration[]
  ) => apiAst.VariableStatement;
  updateCallExpression: (
    node: apiAst.CallExpression,
    expression: apiAst.Expression,
    typeArguments: readonly apiAst.TypeNode[] | undefined,
    argumentsArray: readonly apiAst.Expression[]
  ) => apiAst.CallExpression;
}

// Code that compiles against the TypeScript 6 branch of `TypescriptAst` must
// compile against the 7.1 branch: builder arguments, enum members and lookups.
type AssertNone<T extends never> = T;
type ClassicCallsCompileOnApi = AssertNone<
  FactoryParameterMismatch | MissingEnumMember | MissingReverseLookup
>;
// An import that doesn't resolve has the error type, which satisfies any
// constraint and absorbs a union, so the check above would pass.
type TypescriptModulesResolve = AssertNone<UnresolvedTypescriptModule>;

// `keyof` is every key for a module that doesn't resolve, and for `never`.
type UnresolvedTypescriptModule =
  | (string extends keyof ClassicTypescript ? 'typescript' : never)
  | (string extends keyof typeof apiAst ? 'typescript/ast' : never)
  | (string extends keyof typeof apiFactory ? 'typescript/ast/factory' : never)
  | (string extends keyof typeof ApiSymbolFlags ? 'typescript/sync' : never);

// Nodes, kinds and flags are different types in each version, so only their
// category is compared.
type ErasedVersion<T> = T extends ts.Node | apiAst.Node
  ? 'node'
  : T extends
        | ts.SyntaxKind
        | apiAst.SyntaxKind
        | ts.NodeFlags
        | apiAst.NodeFlags
    ? 'kind'
    : T extends readonly (infer U)[]
      ? readonly ErasedVersion<U>[]
      : T;
type ErasedParameterList<P> = P extends readonly unknown[]
  ? { [I in keyof P]: ErasedVersion<P[I]> }
  : never;

// The parameter lists of every overload. TypeScript 6's builders have at most
// 11, in `createToken`; slots past a function's overloads repeat its first.
type ErasedParameterLists<F> = F extends {
  (...args: infer A1): unknown;
  (...args: infer A2): unknown;
  (...args: infer A3): unknown;
  (...args: infer A4): unknown;
  (...args: infer A5): unknown;
  (...args: infer A6): unknown;
  (...args: infer A7): unknown;
  (...args: infer A8): unknown;
  (...args: infer A9): unknown;
  (...args: infer A10): unknown;
  (...args: infer A11): unknown;
}
  ? ErasedParameterList<A1 | A2 | A3 | A4 | A5 | A6 | A7 | A8 | A9 | A10 | A11>
  : never;

type FactoryParameterMismatch = {
  [K in keyof ClassicTypescriptFactory]: [
    ErasedParameterLists<ClassicTypescriptFactory[K]>,
  ] extends [ErasedParameterLists<ApiTypescriptFactory[K]>]
    ? never
    : `factory.${K}`;
}[keyof ClassicTypescriptFactory];

// The enum objects, such as `SyntaxKind`.
type EnumKey = Exclude<
  {
    [K in keyof ClassicTypescriptAst]: ClassicTypescriptAst[K] extends (
      ...args: never
    ) => unknown
      ? never
      : K;
  }[keyof ClassicTypescriptAst],
  'factory'
>;
type MemberName<E> = Exclude<keyof E, number>;

type MissingEnumMember = {
  [K in EnumKey]: `${K}.${Exclude<
    MemberName<ClassicTypescriptAst[K]>,
    MemberName<ApiTypescriptAst[K]>
  > &
    string}`;
}[EnumKey];

// What `E[value]` returns. `keyof E` can't tell: it leaves out an enum's
// number index.
type ReverseLookup<E> = E extends { readonly [value: number]: infer Name }
  ? Name
  : unknown;
type MissingReverseLookup = {
  [K in EnumKey]: unknown extends ReverseLookup<ClassicTypescriptAst[K]>
    ? never
    : unknown extends ReverseLookup<ApiTypescriptAst[K]>
      ? `${K}[number]`
      : never;
}[EnumKey];

const astByPackageJsonPath = new Map<string, TypescriptAst>();

/**
 * Returns {@link TypescriptAst} for the workspace's TypeScript: the TypeScript
 * module itself before 7, and the same members over the 7.1 API from 7.1 on.
 */
export function getTypescriptAst(): TypescriptAst {
  const backend = getTypescriptBackend();
  switch (backend.kind) {
    case 'classic':
      return backend.ts;
    case 'api': {
      let ast = astByPackageJsonPath.get(backend.packageJsonPath);
      if (!ast) {
        ast = createApiAst(backend);
        astByPackageJsonPath.set(backend.packageJsonPath, ast);
      }
      return ast;
    }
    default:
      return unhandledTypescriptBackend(backend);
  }
}

/**
 * Whether parsing `sourceFile`, from {@link getTypescriptAst}, reported a
 * syntax error. The parser recovers from syntax errors, so the tree of such a
 * file is a guess.
 */
export function hasParseErrors(sourceFile: SourceFile): boolean {
  const backend = getTypescriptBackend();
  switch (backend.kind) {
    case 'classic':
      return !!(sourceFile as { parseDiagnostics?: readonly unknown[] })
        .parseDiagnostics?.length;
    case 'api':
      return hasApiParseErrors(backend, sourceFile);
    default:
      return unhandledTypescriptBackend(backend);
  }
}

const printerByPackageJsonPath = new Map<string, TypescriptPrinter>();

function getTypescriptPrinter(): TypescriptPrinter {
  const backend = getTypescriptBackend();
  let printer = printerByPackageJsonPath.get(backend.packageJsonPath);
  if (!printer) {
    printer = createTypescriptPrinter(backend, {
      ast: getTypescriptAst(),
      hasParseErrors,
    });
    printerByPackageJsonPath.set(backend.packageJsonPath, printer);
  }
  return printer;
}

/**
 * Prints a node built with {@link TypescriptAst}'s `factory`, with the
 * comments {@link addSyntheticLeadingComment} put on it. Throws for a node
 * that holds parsed code, which TypeScript 7.1 reprints without its comments:
 * use {@link printNodeUpdate} for an edit of parsed code.
 */
export function printNode(node: Node): string {
  assertBuiltNode(node);
  return getTypescriptPrinter().printBuiltNode(node);
}

export type PrintListFormat =
  | 'namedImportsOrExportsElements'
  | 'objectBindingPatternElements'
  | 'multiLine';

/**
 * Prints built nodes the way TypeScript 6's `printer.printList` prints them
 * for the matching `ListFormat`. In `multiLine`, an empty source file among
 * the nodes prints nothing, as it does there.
 */
export function printList(
  format: PrintListFormat,
  nodes: readonly Node[]
): string {
  const printer = getTypescriptPrinter();
  switch (format) {
    case 'namedImportsOrExportsElements':
    case 'objectBindingPatternElements': {
      const printed = nodes.map((node) => {
        assertBuiltNode(node);
        return printer.printBuiltNode(node);
      });
      return printed.length > 0 ? ` ${printed.join(', ')} ` : '';
    }
    case 'multiLine':
      return nodes
        .map((node) => {
          if (isEmptySourceFile(node)) return '';
          assertBuiltNode(node);
          return `${printer.printBuiltNode(node)}\n`;
        })
        .join('');
    default:
      return unhandledPrintListFormat(format);
  }
}

function unhandledPrintListFormat(format: never): never {
  throw new Error(`Unhandled list format: ${String(format)}`);
}

function isEmptySourceFile(node: ts.Node): boolean {
  return (
    node.kind === getTypescriptAst().SyntaxKind.SourceFile &&
    (node as ts.SourceFile).text === '' &&
    (node as ts.SourceFile).statements.length === 0
  );
}

/**
 * The text for `[original.getStart(), original.end)` after the edit that
 * turned the parsed node `original` into `updated`, built from it with
 * `factory.update*` or `factory.create*`. Parsed code keeps its text,
 * comments and layout. Supports the edits Nx's generators and migrations make
 * and throws an error that names `file` for every other.
 */
export function printNodeUpdate(
  original: Node,
  updated: Node,
  file: string
): string {
  const printer = getTypescriptPrinter();
  try {
    return printer.printNodeUpdate(original, updated);
  } catch (e) {
    throw new Error(
      `Could not edit ${file}. ${e instanceof Error ? e.message : String(e)}`,
      { cause: e }
    );
  }
}

/**
 * `ts.addSyntheticLeadingComment` for the workspace's TypeScript. Pass the
 * adapter's `SyntaxKind.SingleLineCommentTrivia` or `MultiLineCommentTrivia`.
 * Throws for a parsed node, whose text is copied rather than printed. For the
 * same reason, {@link printNodeUpdate} throws for a comment on a node it edits
 * in place, such as an update of a parsed list element or a built node that
 * takes the place of a parsed one of its kind in a list. Comments on the nodes
 * it prints, such as a new list element, print.
 */
export function addSyntheticLeadingComment<T extends Node>(
  node: T,
  kind: SyntaxKind,
  text: string,
  hasTrailingNewLine?: boolean
): T {
  return getTypescriptPrinter().addSyntheticLeadingComment(
    node,
    kind,
    text,
    hasTrailingNewLine
  );
}

// Built nodes have no position in a source file.
function assertBuiltNode(node: ts.Node): void {
  if (node.pos >= 0) {
    throw new Error(
      'printNode only prints nodes built with the TypeScript factory, but the node holds code parsed from a file. Insert the printed nodes into the file text instead.'
    );
  }
  getTypescriptAst().forEachChild(node, assertBuiltNode, (children) =>
    children.forEach(assertBuiltNode)
  );
}

// A TypeScript 7.1 source file carries no parse diagnostics, and some syntax
// errors, such as an unclosed JSX element, mark no node. A program holding only
// the file reports them.
function hasApiParseErrors(
  backend: ApiTypescriptBackend,
  sourceFile: ts.SourceFile
): boolean {
  const fileName = join(
    workspaceRoot,
    (sourceFile.languageVariant as number) === backend.ast.LanguageVariant.JSX
      ? '.nx-parse-check.tsx'
      : '.nx-parse-check.ts'
  );
  return withSingleFileProgram(
    backend,
    fileName,
    sourceFile.text,
    (program) => program.getSyntacticDiagnostics(fileName).length > 0
  );
}

// A program of the one file `filePath` holding `content`, with no lib files or
// imports loaded.
function withSingleFileProgram<T>(
  backend: ApiTypescriptBackend,
  filePath: string,
  content: string,
  read: (program: ApiProgram) => T
): T {
  return withTypescriptApi(backend, (api) => {
    const snapshot = api.createSnapshot({
      fileSystem: { kind: 'layer', files: { [filePath]: content } },
      createPrograms: [
        { rootFiles: [filePath], compilerOptions: singleFileCompilerOptions },
      ],
    });
    try {
      return read(snapshot.operation.createdPrograms[0]);
    } finally {
      snapshot.dispose();
    }
  });
}

const singleFileCompilerOptions = {
  noLib: true,
  noResolve: true,
  allowJs: true,
  types: [],
};

export interface SourceFileSymbol {
  readonly name: string;
  readonly declarations?: readonly Node[];
  readonly valueDeclaration?: Node;
}

export interface SourceFileChecker {
  getSymbolAtLocation(node: Node): SourceFileSymbol | undefined;
  getShorthandAssignmentValueSymbol(node: Node): SourceFileSymbol | undefined;
  /** `meaning` takes {@link TypescriptAst}'s `SymbolFlags`. */
  getSymbolsInScope(location: Node, meaning: SymbolFlags): SourceFileSymbol[];
}

type ReadSourceFile<T> = (
  sourceFile: SourceFile,
  checker: SourceFileChecker
) => T;

/**
 * Type-checks `content` as a program of one file and passes the file and its
 * checker to `read`. `fileName` is workspace-relative, and its extension picks
 * how `content` is parsed. No lib files or imports are loaded, so a global name
 * has no symbol and an imported name resolves to its import.
 *
 * Within one call, every lookup of a symbol returns the same object, and its
 * declarations are nodes of the file passed to `read`. The checker must not be
 * used after `read` returns.
 */
export function withSourceFileChecker<T>(
  fileName: string,
  content: string,
  read: ReadSourceFile<T>
): T {
  const backend = getTypescriptBackend();
  switch (backend.kind) {
    case 'classic':
      return checkWithClassicTypescript(backend, fileName, content, read);
    case 'api':
      return checkWithTypescriptApi(backend, fileName, content, read);
    default:
      return unhandledTypescriptBackend(backend);
  }
}

function checkWithClassicTypescript<T>(
  { ts }: ClassicTypescriptBackend,
  fileName: string,
  content: string,
  read: ReadSourceFile<T>
): T {
  const sourceFile = ts.createSourceFile(
    fileName,
    content,
    ts.ScriptTarget.Latest,
    true
  );
  const program = ts.createProgram([fileName], singleFileCompilerOptions, {
    getSourceFile: (name) => (name === fileName ? sourceFile : undefined),
    getDefaultLibFileName: () => 'lib.d.ts',
    writeFile: () => {},
    getCurrentDirectory: () => '',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (name) => name === fileName,
    readFile: (name) => (name === fileName ? content : undefined),
  });
  return read(sourceFile, program.getTypeChecker());
}

interface ApiSymbol {
  name: string;
  declarations: readonly { resolve(): unknown }[];
  valueDeclaration: { resolve(): unknown } | undefined;
}

function checkWithTypescriptApi<T>(
  backend: ApiTypescriptBackend,
  fileName: string,
  content: string,
  read: ReadSourceFile<T>
): T {
  // A JS file is checked as TSX for the tree TypeScript 6 produces, as in
  // `createSourceFile`.
  const filePath = join(
    workspaceRoot,
    jsFilePattern.test(fileName) ? `${fileName}.tsx` : fileName
  );
  return withSingleFileProgram(backend, filePath, content, (program) => {
    const { checker } = program.getProject();
    // The API returns the same symbol object for every lookup, but its
    // declarations are handles, so each symbol gets one resolved copy.
    const symbols = new Map<ApiSymbol, SourceFileSymbol>();
    const toSymbol = (symbol: ApiSymbol): SourceFileSymbol => {
      let resolved = symbols.get(symbol);
      if (!resolved) {
        resolved = {
          name: symbol.name,
          declarations: symbol.declarations.map(
            (declaration) => declaration.resolve() as ts.Node
          ),
          valueDeclaration: symbol.valueDeclaration?.resolve() as
            | ts.Node
            | undefined,
        };
        symbols.set(symbol, resolved);
      }
      return resolved;
    };

    const toOptionalSymbol = (symbol: ApiSymbol | undefined) =>
      symbol && toSymbol(symbol);

    const sourceFile = program.getSourceFile(filePath);
    if (!sourceFile) {
      throw new Error(`TypeScript did not load ${filePath}.`);
    }
    keepByteOrderMark(sourceFile, content);
    return read(sourceFile as unknown as ts.SourceFile, {
      getSymbolAtLocation: (node) =>
        toOptionalSymbol(checker.getSymbolAtLocation(node as never)),
      getShorthandAssignmentValueSymbol: (node) =>
        toOptionalSymbol(
          checker.getShorthandAssignmentValueSymbol(node as never)
        ),
      getSymbolsInScope: (location, meaning) =>
        checker
          .getSymbolsInScope(location as never, meaning as never)
          .map(toSymbol),
    });
  });
}

const jsFilePattern = /\.[cm]?jsx?$/i;

// TypeScript 7.1 drops a leading BOM from the text but still counts it in
// positions.
function keepByteOrderMark(sourceFile: { text: string }, text: string): void {
  if (text.charCodeAt(0) === 0xfeff) {
    Object.defineProperty(sourceFile, 'text', { value: text });
  }
}

function createApiAst(backend: ApiTypescriptBackend): TypescriptAst {
  const { ast, astGuards } = backend;
  const divergent = new Set<string>(divergentNodeGuards);
  const sharedGuards = Object.fromEntries(
    Object.entries(astGuards).filter(([name]) => !divergent.has(name))
  ) as Omit<typeof apiGuards, (typeof divergentNodeGuards)[number]>;
  const { NodeFlags, ScriptKind, SyntaxKind, TokenFlags } = ast;

  const createSourceFile = (
    fileName: string,
    sourceText: string,
    _languageVersion: unknown,
    _setParentNodes?: boolean,
    scriptKind?: apiAst.ScriptKind
  ) => {
    // TypeScript 7.1 turns JSDoc types in JS files into nodes (casts,
    // `@satisfies`, `@import`, `@typedef`); TypeScript 6 keeps them as
    // comments. A JS file parsed as TSX gets TypeScript 6's tree.
    const kind =
      scriptKind === ScriptKind.JS || scriptKind === ScriptKind.JSX
        ? ScriptKind.TSX
        : scriptKind || (jsFilePattern.test(fileName) ? ScriptKind.TSX : 0);
    const sourceFile = withTypescriptApi(backend, (api) => {
      const retained = api.createSourceFile(
        // TypeScript 7.1 rejects an empty file name, which TypeScript 6 parses
        // as TS.
        fileName || 'source.ts',
        sourceText,
        kind ? { scriptKind: kind } : undefined
      );
      // The nodes stay readable after the remote copy is released.
      retained.dispose();
      return retained.sourceFile;
    });
    keepByteOrderMark(sourceFile, sourceText);
    return sourceFile;
  };

  const f = backend.factory;
  // TypeScript 6 builders also take a name as a string.
  const asIdentifier = <T>(name: string | T) =>
    typeof name === 'string' ? f.createIdentifier(name) : name;
  // TypeScript 6 element access builders also take the index as a number.
  const asExpression = (index: number | apiAst.Expression) =>
    typeof index === 'number'
      ? f.createNumericLiteral(String(index), TokenFlags.None)
      : index;
  // `Array.isArray` doesn't narrow a readonly array.
  const isArray: (value: unknown) => value is readonly unknown[] =
    Array.isArray;
  const factory = {
    createArrayLiteralExpression: (elements, multiLine) =>
      f.createArrayLiteralExpression(elements ?? [], multiLine),
    createArrowFunction: f.createArrowFunction,
    createAwaitExpression: f.createAwaitExpression,
    createBinaryExpression: (left, operator, right) =>
      f.createBinaryExpression(
        undefined,
        left,
        undefined,
        typeof operator === 'number' ? f.createToken(operator) : operator,
        right
      ),
    createBindingElement: (dotDotDotToken, propertyName, name, initializer) =>
      f.createBindingElement(
        dotDotDotToken,
        asIdentifier(propertyName),
        asIdentifier(name),
        initializer
      ),
    createCallExpression: (expression, typeArguments, args) =>
      f.createCallExpression(
        expression,
        undefined,
        typeArguments,
        args ?? [],
        NodeFlags.None
      ),
    createElementAccessChain: (expression, questionDotToken, index) =>
      f.createElementAccessExpression(
        expression,
        questionDotToken,
        asExpression(index),
        NodeFlags.OptionalChain
      ),
    createElementAccessExpression: (expression, index) =>
      f.createElementAccessExpression(
        expression,
        undefined,
        asExpression(index),
        NodeFlags.None
      ),
    createExportAssignment: (modifiers, isExportEquals, expression) =>
      f.createExportAssignment(
        modifiers,
        isExportEquals,
        undefined,
        expression
      ),
    createExpressionStatement: f.createExpressionStatement,
    createFalse: () => f.createKeywordExpression(SyntaxKind.FalseKeyword),
    createIdentifier: f.createIdentifier,
    createImportClause: (
      phaseModifier: apiAst.ImportPhaseModifierSyntaxKind | boolean | undefined,
      name: apiAst.Identifier | undefined,
      namedBindings: apiAst.NamedImportBindings | undefined
    ) =>
      f.createImportClause(
        typeof phaseModifier === 'boolean'
          ? phaseModifier
            ? SyntaxKind.TypeKeyword
            : undefined
          : phaseModifier,
        name,
        namedBindings
      ),
    createImportDeclaration: f.createImportDeclaration,
    createImportSpecifier: f.createImportSpecifier,
    createMetaProperty: f.createMetaProperty,
    createNamedImports: f.createNamedImports,
    createNodeArray: (elements) => f.createNodeArray(elements ?? []),
    createNull: () => f.createKeywordExpression(SyntaxKind.NullKeyword),
    createNumericLiteral: (value: string | number) =>
      f.createNumericLiteral(String(value), TokenFlags.None),
    createObjectBindingPattern: f.createObjectBindingPattern,
    createObjectLiteralExpression: (properties, multiLine) =>
      f.createObjectLiteralExpression(properties ?? [], multiLine),
    createParameterDeclaration: (
      modifiers,
      dotDotDotToken,
      name,
      questionToken,
      type,
      initializer
    ) =>
      f.createParameterDeclaration(
        modifiers,
        dotDotDotToken,
        asIdentifier(name),
        questionToken,
        type,
        initializer
      ),
    createParenthesizedExpression: f.createParenthesizedExpression,
    createPrefixUnaryExpression: f.createPrefixUnaryExpression,
    createPropertyAccessChain: (expression, questionDotToken, name) =>
      f.createPropertyAccessExpression(
        expression,
        questionDotToken,
        asIdentifier(name),
        NodeFlags.OptionalChain
      ),
    createPropertyAccessExpression: (expression, name) =>
      f.createPropertyAccessExpression(
        expression,
        undefined,
        asIdentifier(name),
        NodeFlags.None
      ),
    createPropertyAssignment: (name, initializer) =>
      f.createPropertyAssignment(
        undefined,
        asIdentifier(name),
        undefined,
        undefined,
        initializer
      ),
    createSpreadAssignment: f.createSpreadAssignment,
    createSpreadElement: f.createSpreadElement,
    createStringLiteral: (text: string, isSingleQuote?: boolean) =>
      f.createStringLiteral(
        text,
        isSingleQuote ? TokenFlags.SingleQuote : TokenFlags.None
      ),
    // 7.1's `createToken` builds the same node as `createKeywordExpression`
    // and `createKeywordTypeNode`.
    createToken: f.createToken as ApiTypescriptFactory['createToken'],
    createTrue: () => f.createKeywordExpression(SyntaxKind.TrueKeyword),
    createVariableDeclaration: (name, exclamationToken, type, initializer) =>
      f.createVariableDeclaration(
        asIdentifier(name),
        exclamationToken,
        type,
        initializer
      ),
    createVariableDeclarationList: (declarations, flags) =>
      f.createVariableDeclarationList(declarations, flags ?? NodeFlags.None),
    createVariableStatement: (modifiers, declarationList) =>
      f.createVariableStatement(
        modifiers,
        isArray(declarationList)
          ? f.createVariableDeclarationList(declarationList, NodeFlags.None)
          : declarationList
      ),
    updateArrayLiteralExpression: f.updateArrayLiteralExpression,
    updateCallExpression: (node, expression, typeArguments, args) =>
      f.updateCallExpression(
        node,
        expression,
        node.questionDotToken,
        typeArguments,
        args
      ),
    updateImportDeclaration: f.updateImportDeclaration,
    updateNamedImports: f.updateNamedImports,
    updateNewExpression: f.updateNewExpression,
    updateObjectLiteralExpression: f.updateObjectLiteralExpression,
  } satisfies ApiTypescriptFactory;

  // 7.1 nodes have TypeScript 6's shape for what Nx reads, but not its
  // declared types.
  return {
    ...sharedGuards,
    isFunctionLike:
      astGuards.isFunctionLike as ApiTypescriptAst['isFunctionLike'],
    isMethodSignature: astGuards.isMethodSignatureDeclaration,
    isParameter: astGuards.isParameterDeclaration,
    isPropertySignature: astGuards.isPropertySignatureDeclaration,
    isStringLiteralLike: astGuards.isStringLiteralLikeNode,
    isTypeAssertionExpression: astGuards.isTypeAssertion,
    createScanner: (
      _languageVersion,
      skipTrivia,
      languageVariant,
      textInitial,
      _onError,
      start,
      length
    ) =>
      ast.createScanner(
        skipTrivia,
        languageVariant,
        textInitial,
        start,
        length
      ),
    createSourceFile,
    forEachChild: (node: apiAst.Node | undefined, cbNode, cbNodes) =>
      node?.forEachChild(cbNode, cbNodes),
    // TypeScript 7.1 also returns modifiers the parser rejected, such as
    // `public` on a property assignment. TypeScript 6 returns none there.
    getModifiers: (node) =>
      astGuards.canHaveModifiers(node) ? node.getModifiers() : undefined,
    factory,
    getJSDocTags: ast.getJSDocTags,
    getLeadingCommentRanges: ast.getLeadingCommentRanges,
    getTrailingCommentRanges: ast.getTrailingCommentRanges,
    LanguageVariant: ast.LanguageVariant,
    NodeFlags,
    ScriptKind,
    ScriptTarget: ast.ScriptTarget,
    SymbolFlags: backend.sync.SymbolFlags,
    SyntaxKind: { ...SyntaxKind, EndOfFileToken: SyntaxKind.EndOfFile },
  } satisfies ApiTypescriptAst as unknown as TypescriptAst;
}

/**
 * The syntax errors TypeScript reports for `content` as the workspace file
 * `fileName`, as `transpileModule` reports them: a JS file also reports
 * TypeScript-only syntax. Each message is on one line.
 */
export function getSyntaxErrors(fileName: string, content: string): string[] {
  const backend = getTypescriptBackend();
  switch (backend.kind) {
    case 'classic': {
      const { diagnostics } = backend.ts.transpileModule(content, {
        fileName,
        reportDiagnostics: true,
        compilerOptions: { allowJs: true },
      });
      return (diagnostics ?? []).map((diagnostic) =>
        backend.ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')
      );
    }
    case 'api':
      return getApiSyntaxErrors(backend, fileName, content);
    default:
      return unhandledTypescriptBackend(backend);
  }
}

function getApiSyntaxErrors(
  backend: ApiTypescriptBackend,
  fileName: string,
  content: string
): string[] {
  const filePath = join(workspaceRoot, fileName);
  return withSingleFileProgram(backend, filePath, content, (program) =>
    program
      .getSyntacticDiagnostics(filePath)
      .map((diagnostic) =>
        backend.sync.flattenDiagnosticMessage(diagnostic, ' ')
      )
  );
}
