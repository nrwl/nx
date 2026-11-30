/** @ts-ignore resolves only when `typescript` is >= 7.1 */
import type * as api from 'typescript/ast';
import type * as classic from 'typescript';
import type { ApiTypes } from './typescript-api-types';

// Published signatures take these types: the installed TypeScript's own before
// 7, and the shapes of the adapter's objects from 7.1 on. Each bare
// `/** @ts-ignore */` hides a type 7.1 lacks; declaration emit drops `//` ones.

type UsesClassicTypescript = typeof classic extends {
  createSourceFile: unknown;
}
  ? true
  : false;

export type IfClassicTypescript<Classic, Api> =
  UsesClassicTypescript extends true ? Classic : Api;

/**
 * The TypeScript module before 7. It is `never` from 7.1 on, whose
 * `typescript` root has no compiler API.
 */
export type ClassicTypescript = IfClassicTypescript<typeof classic, never>;

interface ClassicTypes {
  /** @ts-ignore */
  BindingElement: classic.BindingElement;
  /** @ts-ignore */
  Bundle: classic.Bundle;
  /** @ts-ignore */
  CallExpression: classic.CallExpression;
  /** @ts-ignore */
  ClassDeclaration: classic.ClassDeclaration;
  /** @ts-ignore */
  CompilerOptions: classic.CompilerOptions;
  /** @ts-ignore */
  CustomTransformerFactory: classic.CustomTransformerFactory;
  /** @ts-ignore */
  CustomTransformers: classic.CustomTransformers;
  /** @ts-ignore */
  Diagnostic: classic.Diagnostic;
  /** @ts-ignore */
  ElementAccessExpression: classic.ElementAccessExpression;
  /** @ts-ignore */
  ExportAssignment: classic.ExportAssignment;
  /** @ts-ignore */
  Expression: classic.Expression;
  /** @ts-ignore */
  ExpressionStatement: classic.ExpressionStatement;
  /** @ts-ignore */
  ExtendedConfigCacheEntry: classic.ExtendedConfigCacheEntry;
  /** @ts-ignore */
  FunctionDeclaration: classic.FunctionDeclaration;
  /** @ts-ignore */
  Identifier: classic.Identifier;
  /** @ts-ignore */
  ImportDeclaration: classic.ImportDeclaration;
  /** @ts-ignore */
  LanguageVariant: classic.LanguageVariant;
  /** @ts-ignore */
  Node: classic.Node;
  /** @ts-ignore */
  NumericLiteral: classic.NumericLiteral;
  /** @ts-ignore */
  ObjectBindingPattern: classic.ObjectBindingPattern;
  /** @ts-ignore */
  ObjectLiteralExpression: classic.ObjectLiteralExpression;
  /** @ts-ignore */
  ParseConfigHost: classic.ParseConfigHost;
  /** @ts-ignore */
  ParsedCommandLine: classic.ParsedCommandLine;
  /** @ts-ignore */
  Program: classic.Program;
  /** @ts-ignore */
  PropertyAssignment: classic.PropertyAssignment;
  /** @ts-ignore */
  PropertySignature: classic.PropertySignature;
  /** @ts-ignore */
  ScriptKind: classic.ScriptKind;
  /** @ts-ignore */
  ScriptTarget: classic.ScriptTarget;
  /** @ts-ignore */
  SourceFile: classic.SourceFile;
  /** @ts-ignore */
  SpreadElement: classic.SpreadElement;
  /** @ts-ignore */
  StringLiteral: classic.StringLiteral;
  /** @ts-ignore */
  SymbolFlags: classic.SymbolFlags;
  /** @ts-ignore */
  SyntaxKind: classic.SyntaxKind;
  /** @ts-ignore */
  VariableDeclaration: classic.VariableDeclaration;
  /** @ts-ignore */
  VariableStatement: classic.VariableStatement;
}

type Types = IfClassicTypescript<ClassicTypes, ApiTypes>;

export type BindingElement = Types['BindingElement'];
export type Bundle = Types['Bundle'];
export type CallExpression = Types['CallExpression'];
export type ClassDeclaration = Types['ClassDeclaration'];
export type CompilerOptions = Types['CompilerOptions'];
export type CustomTransformerFactory = Types['CustomTransformerFactory'];
export type CustomTransformers = Types['CustomTransformers'];
export type Diagnostic = Types['Diagnostic'];
export type ElementAccessExpression = Types['ElementAccessExpression'];
export type ExportAssignment = Types['ExportAssignment'];
export type Expression = Types['Expression'];
export type ExpressionStatement = Types['ExpressionStatement'];
export type ExtendedConfigCacheEntry = Types['ExtendedConfigCacheEntry'];
export type FunctionDeclaration = Types['FunctionDeclaration'];
export type Identifier = Types['Identifier'];
export type ImportDeclaration = Types['ImportDeclaration'];
export type LanguageVariant = Types['LanguageVariant'];
export type Node = Types['Node'];
export type NumericLiteral = Types['NumericLiteral'];
export type ObjectBindingPattern = Types['ObjectBindingPattern'];
export type ObjectLiteralExpression = Types['ObjectLiteralExpression'];
export type ParseConfigHost = Types['ParseConfigHost'];
export type ParsedCommandLine = Types['ParsedCommandLine'];
export type Program = Types['Program'];
export type PropertyAssignment = Types['PropertyAssignment'];
export type PropertySignature = Types['PropertySignature'];
export type ScriptKind = Types['ScriptKind'];
export type ScriptTarget = Types['ScriptTarget'];
export type SourceFile = Types['SourceFile'];
export type SpreadElement = Types['SpreadElement'];
export type StringLiteral = Types['StringLiteral'];
export type SymbolFlags = Types['SymbolFlags'];
export type SyntaxKind = Types['SyntaxKind'];
export type VariableDeclaration = Types['VariableDeclaration'];
export type VariableStatement = Types['VariableStatement'];

/** @ts-ignore */
type ClassicNodeArray<T extends classic.Node> = classic.NodeArray<T>;
export type NodeArray<T extends Node> = IfClassicTypescript<
  ClassicNodeArray<T>,
  api.NodeArray<T & api.Node>
>;

/** @ts-ignore */
type ClassicFactory<T extends classic.Node> = classic.TransformerFactory<T>;
export type TransformerFactory<T extends Node> = IfClassicTypescript<
  ClassicFactory<T>,
  unknown
>;

export interface MapLike<T> {
  [index: string]: T;
}
