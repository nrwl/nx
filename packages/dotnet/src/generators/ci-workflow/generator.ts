import {
  formatFiles,
  generateFiles,
  readNxJson,
  Tree,
} from '@nx/devkit/generators';
import { names } from '@nx/devkit/utils';
import { join } from 'path';
import {
  getNxCloudUrl,
  isNxCloudUsed,
  deduceDefaultBase,
} from '@nx/devkit/internals/workspace';

const NX_AFFECTED_COMMENT = `# Nx Affected runs only tasks affected by the changes in this PR/commit. Learn more: https://nx.dev/ci/features/affected.`;

function getCiCommands(ci: Schema['ci']): Command[] {
  switch (ci) {
    case 'circleci': {
      return [
        {
          comments: [NX_AFFECTED_COMMENT],
        },
        {
          command: `./nx affected --base=$NX_BASE --head=$NX_HEAD -t build`,
        },
      ];
    }
    default: {
      return [
        {
          comments: [NX_AFFECTED_COMMENT],
          command: `./nx affected -t build`,
        },
      ];
    }
  }
}

export type Command = {
  command?: string;
  comments?: string[];
};

export interface Schema {
  name: string;
  ci: 'github' | 'circleci' | 'nx-cloud';
  /**
   * Custom commands to run in the CI workflow.
   * If not provided, default commands will be generated based on the CI provider.
   */
  commands?: Command[];
}

export async function ciWorkflowGenerator(tree: Tree, schema: Schema) {
  const ci = schema.ci;

  const options = getTemplateData(tree, schema);
  generateFiles(tree, join(__dirname, 'files', ci), '', options);
  await formatFiles(tree);
}

interface Substitutes {
  mainBranch: string;
  workflowName: string;
  workflowFileName: string;
  commands: Command[];
  nxCloudHost: string;
  connectedToCloud: boolean;
}

function getTemplateData(tree: Tree, options: Schema): Substitutes {
  const { name: workflowName, fileName: workflowFileName } = names(
    options.name
  );

  const nxJson = readNxJson(tree) ?? {};
  let nxCloudHost: string = 'nx.app';
  try {
    const nxCloudUrl = getNxCloudUrl(nxJson);
    nxCloudHost = new URL(nxCloudUrl).host;
  } catch {}

  const mainBranch = deduceDefaultBase();

  const commands = options.commands ?? getCiCommands(options.ci);

  const connectedToCloud = isNxCloudUsed(nxJson);

  return {
    workflowName,
    workflowFileName,
    commands,
    mainBranch,
    nxCloudHost,
    connectedToCloud,
  };
}

export default ciWorkflowGenerator;
