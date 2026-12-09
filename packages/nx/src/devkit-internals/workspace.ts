// nx internals for @nx/devkit. See ../devkit-internals.ts for the version rules.
export { parseVersionFromPackageManagerField } from '../utils/package-manager';

export { readNxJson as readNxJsonFromDisk } from '../config/nx-json';

export {
  hashWithWorkspaceContext,
  hashMultiGlobWithWorkspaceContext,
} from '../utils/workspace-context';

export {
  getCatalogManager,
  getCatalogDependenciesFromPackageJson,
} from '../utils/catalog';

export {
  acknowledgeBuildScripts,
  acknowledgeDeclaredBuildScripts,
} from '../utils/acknowledge-build-scripts';

export type { NxCloudOnBoardingStatus } from '../nx-cloud/models/onboarding-status';

export {
  createNxCloudOnboardingURLForWelcomeApp,
  getNxCloudAppOnBoardingUrl,
} from '../nx-cloud/utilities/onboarding';

export { createNxCloudOnboardingURL } from '../nx-cloud/utilities/url-shorten';

export { workspaceDataDirectory } from '../utils/cache-directory';

export { deduceDefaultBase } from '../utils/default-base';

export { getLatestCommitSha, getVcsRemoteInfo } from '../utils/git-utils';

export {
  getNxRequirePaths,
  resolveInstalledPackage,
} from '../utils/installation-directory';

export { getNxCloudUrl, isNxCloudUsed } from '../utils/nx-cloud-utils';

export type { PackageManagerCommands } from '../utils/package-manager';

export {
  getFilesInDirectoryUsingContext,
  globWithWorkspaceContext,
  resetWorkspaceContext,
  setupWorkspaceContext,
} from '../utils/workspace-context';

export { setWorkspaceRoot, workspaceRootInner } from '../utils/workspace-root';

export type { ProjectMetadata } from '../config/workspace-json-project-json';
