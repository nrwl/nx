import { Tree, readProjectConfiguration } from '@nx/devkit/generators';
import { names, offsetFromRoot } from '@nx/devkit/utils';
import { WebConfigurationGeneratorSchema } from '../schema';

export interface NormalizedSchema extends WebConfigurationGeneratorSchema {
  projectRoot: string;
  fileName: string;
  className: string;
}

export function normalizeSchema(
  tree: Tree,
  schema: WebConfigurationGeneratorSchema
) {
  const project = readProjectConfiguration(tree, schema.project);
  const { fileName, className } = names(schema.project);
  return {
    ...schema,
    projectRoot: project.root,
    offsetFromRoot: offsetFromRoot(project.root),
    fileName,
    className,
  };
}
