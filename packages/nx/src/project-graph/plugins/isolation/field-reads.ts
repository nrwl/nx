import type { FileData, FileMap } from '../../../config/project-graph';
import type { CreateDependenciesContext } from '../public-api';

const PARTLY_READ = new Set(['projects', 'fileMap', 'filesToProcess']);

/**
 * A copy of `target` that calls `onRead` with each field read. Each field is
 * an enumerable getter, so the copy stays cloneable, and cloning or spreading
 * it reads every field.
 */
function recordReads<T extends object>(
  target: T,
  onRead: (field: string) => void
): T {
  const recorded = {} as T;
  for (const key of Object.keys(target) as Array<keyof T & string>) {
    Object.defineProperty(recorded, key, {
      enumerable: true,
      configurable: true,
      get() {
        onRead(key);
        return target[key];
      },
      set(value) {
        target[key] = value;
      },
    });
  }
  return recorded;
}

/**
 * A copy of `context` that records in `reads` what a plugin reads of it:
 *
 * - `<field>` for a whole field;
 * - `projects.` for which projects there are and which fields each has, and
 *   `projects.<field>` for that field of any project;
 * - `fileMap.` and `filesToProcess.` for the names of the files, by project.
 *   Reading anything else of a file reads the whole field.
 */
export function recordContextReads(
  context: CreateDependenciesContext,
  reads: Set<string>
): CreateDependenciesContext {
  const recorded = { ...context };
  if (context.projects) {
    fillOnRead(recorded, 'projects', (projects) =>
      recordProjectReads(projects, reads)
    );
  }
  for (const field of ['fileMap', 'filesToProcess'] as const) {
    if (context[field]) {
      fillOnRead(recorded, field, (files) =>
        recordFileReads(field, files, reads)
      );
    }
  }
  return recordReads(recorded, (field) =>
    reads.add(PARTLY_READ.has(field) ? `${field}.` : field)
  );
}

/** Replaces `target[key]` with a copy made on first use, as few plugins use it. */
function fillOnRead<T extends object, K extends keyof T>(
  target: T,
  key: K,
  copy: (value: T[K]) => T[K]
): void {
  const original = target[key];
  const fill = (value: T[K]) => {
    Object.defineProperty(target, key, {
      enumerable: true,
      writable: true,
      value,
    });
    return value;
  };
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get: () => fill(copy(original)),
    set: fill,
  });
}

function recordProjectReads(
  projects: CreateDependenciesContext['projects'],
  reads: Set<string>
): CreateDependenciesContext['projects'] {
  const onRead = (field: string) => reads.add(`projects.${field}`);
  return Object.fromEntries(
    Object.entries(projects).map(([name, project]) => [
      name,
      recordReads(project, onRead),
    ])
  );
}

function recordFileReads(
  field: 'fileMap' | 'filesToProcess',
  { projectFileMap, nonProjectFiles }: FileMap,
  reads: Set<string>
): FileMap {
  const onRead = (key: string) => {
    if (key !== 'file') reads.add(field);
  };
  const record = (files: FileData[]) =>
    files.map((data) => recordReads(data, onRead));
  return {
    nonProjectFiles: record(nonProjectFiles),
    projectFileMap: Object.fromEntries(
      Object.entries(projectFileMap).map(([project, files]) => [
        project,
        record(files),
      ])
    ),
  };
}
