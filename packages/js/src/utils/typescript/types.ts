import type { tsTypes } from '@nx/devkit/internal';

// What an input only TypeScript 6 can provide takes on 7.1. No value has the
// property, so a caller gets a type error that shows `Message`.
export type ClassicTypescriptOnly<Message extends string> = {
  readonly [K in Message]: never;
};

type TransformerFactory =
  | tsTypes.TransformerFactory<tsTypes.SourceFile>
  | tsTypes.CustomTransformerFactory;

type DeclarationTransformerFactory =
  | tsTypes.TransformerFactory<tsTypes.SourceFile | tsTypes.Bundle>
  | tsTypes.CustomTransformerFactory;

export interface TransformerPlugin {
  name: string;
  options: Record<string, unknown>;
}

export type TransformerEntry = string | TransformerPlugin;

export interface CompilerPlugin {
  before?: (
    options?: Record<string, unknown>,
    program?: tsTypes.Program
  ) => TransformerFactory;
  after?: (
    options?: Record<string, unknown>,
    program?: tsTypes.Program
  ) => TransformerFactory;
  afterDeclarations?: (
    options?: Record<string, unknown>,
    program?: tsTypes.Program
  ) => DeclarationTransformerFactory;
}

/**
 * Extended plugin interface to support different transformer API formats
 * including function-based transformers and direct function exports
 */
export type AnyCompilerPlugin =
  | CompilerPlugin
  | ((
      options?: Record<string, unknown>,
      program?: tsTypes.Program
    ) => TransformerFactory)
  | {
      before: (
        options?: Record<string, unknown>,
        program?: tsTypes.Program
      ) => TransformerFactory;
    }
  | {
      after: (
        options?: Record<string, unknown>,
        program?: tsTypes.Program
      ) => TransformerFactory;
    }
  | {
      afterDeclarations: (
        options?: Record<string, unknown>,
        program?: tsTypes.Program
      ) => DeclarationTransformerFactory;
    };

export interface CompilerPluginHooks {
  beforeHooks: Array<(program?: tsTypes.Program) => TransformerFactory>;
  afterHooks: Array<(program?: tsTypes.Program) => TransformerFactory>;
  afterDeclarationsHooks: Array<
    (program?: tsTypes.Program) => DeclarationTransformerFactory
  >;
}
