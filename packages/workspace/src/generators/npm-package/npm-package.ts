import {
  determineProjectNameAndRootOptions,
  ensureRootProjectName,
} from '@nx/devkit/internals/generators';
import {
  addProjectConfiguration,
  formatFiles,
  generateFiles,
  Tree,
  writeJson,
} from '@nx/devkit/generators';
import { join } from 'path';

export interface ProjectOptions {
  directory: string;
  name?: string;
}

interface NormalizedProjectOptions extends ProjectOptions {
  name: string;
  projectRoot: string;
  importPath: string;
}

async function normalizeOptions(
  tree: Tree,
  options: ProjectOptions
): Promise<NormalizedProjectOptions> {
  await ensureRootProjectName(options, 'library');
  const { projectName, projectRoot, importPath } =
    await determineProjectNameAndRootOptions(tree, {
      name: options.name,
      projectType: 'library',
      directory: options.directory,
    });

  return {
    ...options,
    name: projectName,
    projectRoot,
    importPath,
  };
}

function addFiles(
  projectRoot: string,
  tree: Tree,
  options: NormalizedProjectOptions
) {
  const packageJsonPath = join(projectRoot, 'package.json');
  writeJson(tree, packageJsonPath, {
    name: options.importPath,
    version: '0.0.0',
    exports: {
      '.': './index.js',
      './package.json': './package.json',
    },
    scripts: {
      test: 'node index.js',
    },
  });

  generateFiles(tree, join(__dirname, './files'), projectRoot, {});
}

export async function npmPackageGenerator(
  tree: Tree,
  _options: ProjectOptions
) {
  const options = await normalizeOptions(tree, _options);

  addProjectConfiguration(tree, options.name, {
    root: options.projectRoot,
  });

  const fileCount = tree.children(options.projectRoot).length;
  const projectJsonExists = tree.exists(
    join(options.projectRoot, 'project.json')
  );
  const isEmpty = fileCount === 0 || (fileCount === 1 && projectJsonExists);

  if (isEmpty) {
    addFiles(options.projectRoot, tree, options);
  }

  await formatFiles(tree);
}
