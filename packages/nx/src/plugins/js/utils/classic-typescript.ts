import type * as classic from 'typescript';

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
