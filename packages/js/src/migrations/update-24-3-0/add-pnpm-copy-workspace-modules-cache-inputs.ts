import {
  formatFiles,
  getProjects,
  readNxJson,
  updateNxJson,
  updateProjectConfiguration,
  type ProjectGraphProjectNode,
  type Tree,
} from '@nx/devkit';
import { addDeployOutputCacheInputs } from '../../utils/deploy-output-cache-inputs';
import { PNPM_VERSION_INPUTS } from '../../utils/pnpm-install-settings-inputs';
import { resolveDefaultsExecutor } from '../../utils/target-defaults-matching';

const EXECUTOR = '@nx/js:copy-workspace-modules';

export default async function update(tree: Tree) {
  if (!tree.exists('pnpm-lock.yaml')) {
    return;
  }

  const nxJson = readNxJson(tree);
  const targetDefaults = nxJson?.targetDefaults;
  let defaultsChanged = false;
  for (const [projectName, project] of getProjects(tree)) {
    const projectNode: ProjectGraphProjectNode = {
      name: projectName,
      type: 'lib',
      data: { root: project.root, tags: project.tags },
    };
    let projectChanged = false;
    for (const [targetName, target] of Object.entries(project.targets ?? {})) {
      const executor =
        target.executor ??
        (target.command
          ? 'nx:run-commands'
          : resolveDefaultsExecutor(
              targetName,
              projectName,
              projectNode,
              targetDefaults,
              EXECUTOR
            ));
      if (executor !== EXECUTOR) {
        continue;
      }
      const changed = addDeployOutputCacheInputs(
        {
          targetName,
          projectName,
          projectNode,
          matcherExecutor: target.executor,
          target,
        },
        targetDefaults,
        EXECUTOR,
        PNPM_VERSION_INPUTS
      );
      projectChanged ||= changed === 'target';
      defaultsChanged ||= changed === 'defaults';
    }
    if (projectChanged) {
      updateProjectConfiguration(tree, projectName, project);
    }
  }
  if (nxJson && defaultsChanged) {
    updateNxJson(tree, nxJson);
  }

  await formatFiles(tree);
}
