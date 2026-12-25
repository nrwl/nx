/** @ts-ignore resolves only when `typescript` is >= 7.1 */
import type * as api from 'typescript/ast';
/** @ts-ignore resolves only when `typescript` is >= 7.1 */
import type * as apiSync from 'typescript/sync';

// The 7.1 branch of typescript-types, which the adapter types its results
// with. Kept apart so typescript-types exports only the published aliases.

// The 7.1 server makes path options absolute and brands them; the adapter
// returns them as TypeScript 6 does, as plain strings.
type Unrooted<T> = T extends api.RootedPath
  ? string
  : T extends readonly api.RootedPath[]
    ? string[]
    : T;

// The index signature matches TypeScript 6's, which takes options it doesn't
// name, such as `pathsBasePath`.
type ApiCompilerOptions = {
  [K in keyof apiSync.CompilerOptions]: Unrooted<apiSync.CompilerOptions[K]>;
} & {
  [option: string]: unknown;
};

interface ApiDiagnosticMessageChain {
  messageText: string;
  category: apiSync.DiagnosticCategory;
  code: number;
  next?: ApiDiagnosticMessageChain[];
}

interface ApiDiagnostic {
  category: apiSync.DiagnosticCategory;
  code: number;
  file: undefined;
  start: number | undefined;
  length: number | undefined;
  messageText: string | ApiDiagnosticMessageChain;
}

interface ApiParsedCommandLine {
  options: ApiCompilerOptions;
  fileNames: string[];
  projectReferences?: {
    [K in keyof apiSync.ProjectReference]: Unrooted<
      apiSync.ProjectReference[K]
    >;
  }[];
  typeAcquisition?: apiSync.TypeAcquisition;
  compileOnSave?: boolean;
  raw?: any;
  errors: ApiDiagnostic[];
}

// TypeScript 6's `ParseConfigHost`, so hosts written for it type-check on 7.1.
interface ApiParseConfigHost {
  useCaseSensitiveFileNames: boolean;
  readDirectory(
    rootDir: string,
    extensions: readonly string[],
    excludes: readonly string[] | undefined,
    includes: readonly string[],
    depth?: number
  ): readonly string[];
  fileExists(path: string): boolean;
  readFile(path: string): string | undefined;
  trace?(s: string): void;
  directoryExists?(directoryName: string): boolean;
  realpath?(path: string): string;
  getCurrentDirectory?(): string;
  getDirectories?(path: string): string[];
}

// `Program` and the transformer types are `unknown`: only custom transformers
// take them, and 7.1 has no API for those. `Bundle` is `never` because 7.1 has
// no such node, which keeps `SourceFile | Bundle` a `Node`.
export interface ApiTypes {
  BindingElement: api.BindingElement;
  Bundle: never;
  CallExpression: api.CallExpression;
  ClassDeclaration: api.ClassDeclaration;
  CompilerOptions: ApiCompilerOptions;
  CustomTransformerFactory: unknown;
  CustomTransformers: unknown;
  Diagnostic: ApiDiagnostic;
  ElementAccessExpression: api.ElementAccessExpression;
  ExportAssignment: api.ExportAssignment;
  Expression: api.Expression;
  ExpressionStatement: api.ExpressionStatement;
  // TypeScript 7.1 doesn't use the extended config cache.
  ExtendedConfigCacheEntry: unknown;
  FunctionDeclaration: api.FunctionDeclaration;
  Identifier: api.Identifier;
  ImportDeclaration: api.ImportDeclaration;
  LanguageVariant: api.LanguageVariant;
  Node: api.Node;
  NumericLiteral: api.NumericLiteral;
  ObjectBindingPattern: api.ObjectBindingPattern;
  ObjectLiteralExpression: api.ObjectLiteralExpression;
  ParseConfigHost: ApiParseConfigHost;
  ParsedCommandLine: ApiParsedCommandLine;
  Program: unknown;
  PropertyAssignment: api.PropertyAssignment;
  PropertySignature: api.PropertySignatureDeclaration;
  ScriptKind: api.ScriptKind;
  ScriptTarget: api.ScriptTarget;
  SourceFile: api.SourceFile;
  SpreadElement: api.SpreadElement;
  StringLiteral: api.StringLiteral;
  SymbolFlags: apiSync.SymbolFlags;
  SyntaxKind: api.SyntaxKind;
  VariableDeclaration: api.VariableDeclaration;
  VariableStatement: api.VariableStatement;
}
