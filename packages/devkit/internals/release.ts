// Release runtime values (releasePublish, releaseVersion, VersionActions) are
// not re-exported: value-re-exporting `nx/release` adds ~73 modules to the
// closure of every importer. Consumers import them from `nx/release` directly.
export {
  type FinalConfigForProject,
  type NxReleaseVersionConfiguration,
} from 'nx/src/devkit-internals/release';
export type { AfterAllProjectsVersioned } from 'nx/release';
