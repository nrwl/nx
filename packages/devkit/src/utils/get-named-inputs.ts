import { join } from 'path';
import { existsSync } from 'fs';

import type { PackageJson } from 'nx/src/utils/package-json';
import type { InputDefinition } from 'nx/src/config/workspace-json-project-json';

import type {
  CreateNodesContext,
  ProjectConfiguration,
} from 'nx/src/devkit-exports';
import { readJsonFile } from '../nx/devkit-exports/common';

/**
 * Get the named inputs available for a directory
 */
export function getNamedInputs(
  directory: string,
  context: CreateNodesContext
): { [inputName: string]: (string | InputDefinition)[] } {
  const projectJsonPath = join(directory, 'project.json');
  const projectJson: ProjectConfiguration | null = existsSync(projectJsonPath)
    ? readJsonFile(projectJsonPath)
    : null;

  const packageJsonPath = join(directory, 'package.json');
  const packageJson: PackageJson | null = existsSync(packageJsonPath)
    ? readJsonFile(packageJsonPath)
    : null;

  return {
    ...context.nxJsonConfiguration.namedInputs,
    ...packageJson?.nx?.namedInputs,
    ...projectJson?.namedInputs,
  };
}
