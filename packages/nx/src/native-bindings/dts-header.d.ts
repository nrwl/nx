/**
 * Opaque branded types for native ExternalObject handles.
 *
 * These types are not constructed directly — they exist only to brand
 * ExternalObject<T> so that different native handles are not interchangeable.
 */

interface NxDbConnection {
  readonly __brand: unique symbol;
}

interface ParserArc {
  readonly __brand: unique symbol;
}

interface WriterArc {
  readonly __brand: unique symbol;
}

interface MasterArc {
  readonly __brand: unique symbol;
}

interface HashInstruction {
  readonly __brand: unique symbol;
}

interface DaemonProjectGraph {
  readonly __brand: unique symbol;
}

/**
 * @deprecated Use `expandFilesInputUsingContext` from
 * `nx/src/utils/workspace-context` instead. This will be removed in Nx 25.
 */
export declare function expandFilesInput(
  workspaceRoot: string,
  globs: Array<string>,
  projectRoots?: Array<string> | undefined | null
): Array<string>;

/** The `nx` binary shipped beside the loaded `.node` file. */
export declare const nxBinaryPath: string | undefined;
interface NativeFileMapCache {
  readonly __brand: unique symbol;
}

interface NativeGraphOutput {
  readonly __brand: unique symbol;
}
