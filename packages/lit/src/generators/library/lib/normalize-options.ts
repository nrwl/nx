import { names, Tree } from '@nx/devkit';
import { determineProjectNameAndRootOptions } from '@nx/devkit/internal';
import { NormalizedSchema, Schema } from '../schema';

/**
 * Resolves the same project name/root `@nx/js:library` derives from
 * `name` + `directory`, so the example element written afterwards lands
 * in the generated library.
 */
export async function normalizeOptions(
  tree: Tree,
  options: Schema
): Promise<NormalizedSchema> {
  const { projectName, projectRoot, importPath } =
    await determineProjectNameAndRootOptions(tree, {
      name: options.name,
      projectType: 'library',
      directory: options.directory,
    });

  const { fileName, className } = names(projectName);
  // Custom element names must contain a hyphen: `<file-name>-element`
  // always does, even for single-word library names.
  const tagName = `${fileName}-element`;

  return {
    ...options,
    projectName,
    projectRoot,
    importPath: options.importPath ?? importPath,
    fileName,
    tagName,
    className: `${className}Element`,
    unitTestRunner: options.unitTestRunner ?? 'vitest',
  };
}
