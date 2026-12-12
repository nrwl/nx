export type { FileData } from '@nx/devkit/project-graph';
export {
  Change,
  DeletedFileChange,
  FileChange,
  LockFileChange,
  TEN_MEGABYTES,
  WholeFileChange,
  calculateFileChanges,
  defaultFileRead,
  isDeletedFileChange,
  isLockFileChange,
  isWholeFileChange,
  readPackageJson,
} from '@nx/devkit/internals/project-graph';
