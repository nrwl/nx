import { Tree, formatFiles, getProjects } from '@nx/devkit/generators';
import {
  detectPackageManager,
  getPackageManagerCommand,
} from '@nx/devkit/workspace';
import { logger } from '@nx/devkit/utils';
import { execSync } from 'child_process';
import { getAllReactNativeProjects } from '../../utils/react-native-project-detection';

export default async function update(tree: Tree) {
  const projects = getProjects(tree);
  const reactNativeProjects = await getAllReactNativeProjects(tree, projects);

  if (reactNativeProjects.length === 0) {
    return;
  }

  const pm = detectPackageManager(tree.root);
  const { exec } = getPackageManagerCommand(pm);

  // Run nx upgrade for each React Native project
  for (const projectName of reactNativeProjects) {
    const command = `${exec} nx upgrade ${projectName}`;
    try {
      execSync(command, {
        stdio: 'inherit',
        cwd: process.cwd(),
        windowsHide: true,
      });
    } catch (error) {
      logger.warn(
        `Failed to upgrade ${projectName}: ${error instanceof Error ? error.message : String(error)}. Please run '${command}'.`
      );
      // Continue with other projects even if one fails
    }
  }

  await formatFiles(tree);
}
