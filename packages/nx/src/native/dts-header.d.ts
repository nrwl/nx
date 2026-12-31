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

interface UpfrontHashing {
  readonly __brand: unique symbol;
}

/** A `Hash` whose `details` stay in Rust when nothing reads them */
type UpfrontHash = Omit<import('../hasher/task-hasher').Hash, 'details'> &
  Partial<Pick<import('../hasher/task-hasher').Hash, 'details'>>;

/** What `hashTasksUpfront` hashed, and its handle for the native orchestrator */
interface UpfrontHashes {
  hashes: Record<string, UpfrontHash>;
  handle: ExternalObject<UpfrontHashing>;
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
