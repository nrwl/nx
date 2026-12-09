import { determineArtifactNameAndDirectoryOptions } from '@nx/devkit/internal';
import {
  getProjects,
  joinPathFragments,
  logger,
  names,
  Tree,
} from '@nx/devkit';
import { parse, relative, dirname } from 'path';
import { getNpmScope, getProjectType } from '@nx/js/internal';
import { NormalizedSchema, ComponentGeneratorSchema } from '../schema';
import { assertValidCustomElementName } from '../../../utils/custom-element-name';

export async function normalizeOptions(
  host: Tree,
  options: ComponentGeneratorSchema
): Promise<NormalizedSchema> {
  const {
    fileName,
    filePath,
    directory,
    project: projectName,
  } = await determineArtifactNameAndDirectoryOptions(host, {
    path: options.path,
    allowedFileExtensions: options.js ? ['js'] : ['ts'],
    fileExtension: options.js ? 'js' : 'ts',
  });

  const { className } = names(fileName);
  const project = getProjects(host).get(projectName);
  if (!project) {
    throw new Error(`Cannot find project "${projectName}"`);
  }
  const { projectType } = project;

  if (
    options.export &&
    getProjectType(host, project.root, projectType) === 'application'
  ) {
    logger.warn(
      `The "--export" option should not be used with applications and will do nothing.`
    );
  }

  const tagName =
    options.tagName ??
    (fileName.includes('-')
      ? fileName
      : `${options.prefix ?? getNpmScope(host) ?? 'app'}-${fileName}`);
  assertValidCustomElementName(tagName);

  return {
    ...options,
    directory,
    filePath,
    className,
    fileName,
    projectSourceRoot: project.sourceRoot,
    projectName,
    tagName,
    skipTests: options.skipTests ?? false,
    inSourceTests: options.inSourceTests ?? false,
  };
}

/**
 * Appends `export * from '<relative-path>';` to the project barrel.
 * Exporting (rather than only defining the element in its own file)
 * ensures importing the library registers the custom element.
 */
export function addExportsToBarrel(host: Tree, options: NormalizedSchema) {
  if (!options.export) {
    return;
  }
  const workspace = getProjects(host);
  const proj = workspace.get(options.projectName);
  if (!proj) {
    throw new Error(`Cannot find project "${options.projectName}"`);
  }
  const isApp =
    getProjectType(host, proj.root, proj.projectType) === 'application';
  if (isApp) {
    return;
  }

  const indexFilePath = joinPathFragments(
    options.projectSourceRoot ?? 'src',
    options.js ? 'index.js' : 'index.ts'
  );
  const indexSource = host.read(indexFilePath, 'utf-8');
  if (indexSource === null) {
    return;
  }

  const relativePathFromIndex = getRelativeImportToFile(
    indexFilePath,
    options.filePath
  );
  const exportLine = `export * from '${relativePathFromIndex}';`;
  if (!indexSource.includes(exportLine)) {
    host.write(
      indexFilePath,
      `${indexSource.endsWith('\n') ? indexSource : `${indexSource}\n`}${exportLine}\n`
    );
  }
}

function getRelativeImportToFile(indexPath: string, filePath: string) {
  const { base, dir } = parse(filePath);
  const relativeDirToTarget = relative(dirname(indexPath), dir);
  const withoutExtension = base.replace(/\.(ts|js)$/, '');
  return `./${joinPathFragments(relativeDirToTarget, withoutExtension)}`;
}
