// Public API of @nx/devkit. See ../devkit-exports.ts before adding to it.
/**
 * @category Package Manager
 */
export type { PackageManager } from '../utils/package-manager';

/**
 * @category Package Manager
 */
export {
  detectPackageManager,
  getPackageManagerCommand,
  getPackageManagerVersion,
  isWorkspacesEnabled,
} from '../utils/package-manager';
