import { ExecutorContext } from '@nx/devkit/executors';
import { readJsonFile } from '@nx/devkit/utils';
import * as fs from 'fs';
import * as path from 'path';
import { globSync } from 'tinyglobby';

export interface GetEntryPointsOptions {
  recursive?: boolean;
  initialEntryPoints?: string[];
  initialTsConfigFileName?: string;
  onProjectFilesMatched?: (projectName: string, files: string[]) => void;
}

export function getEntryPoints(
  projectName: string,
  context: ExecutorContext,
  options: GetEntryPointsOptions = {}
): string[] {
  const entryPoints = options.initialEntryPoints
    ? new Set(options.initialEntryPoints)
    : new Set<string>();
  const seenProjects = new Set<string>();

  const findEntryPoints = (
    projectName: string,
    tsConfigFileName?: string
  ): void => {
    if (seenProjects.has(projectName)) return;
    seenProjects.add(projectName);

    const project = context.projectGraph?.nodes[projectName];
    if (!project) return;

    // Anchor to the workspace root so results do not depend on the invoking cwd.
    const absProjectRoot = path.join(context.root, project.data.root);

    // Known files we generate from our generators. Only one of these should be used to build the project.
    const tsconfigCandidates = [
      'tsconfig.app.json',
      'tsconfig.lib.json',
      'tsconfig.json',
    ];
    if (tsConfigFileName) tsconfigCandidates.unshift(tsConfigFileName);
    const foundTsConfig = tsconfigCandidates.find((f) => {
      try {
        return fs.statSync(path.join(absProjectRoot, f)).isFile();
      } catch {
        return false;
      }
    });

    // Workspace projects may not be a TS project, so skip reading source files if tsconfig is not found.
    if (foundTsConfig) {
      const tsconfig = readJsonFile(path.join(absProjectRoot, foundTsConfig));
      const projectFiles = globSync(tsconfig.include ?? [], {
        cwd: absProjectRoot,
        ignore: tsconfig.exclude ?? [],
        expandDirectories: false,
      }).map((f) => path.join(project.data.root, f));

      projectFiles.forEach((f) => entryPoints.add(f));
      options?.onProjectFilesMatched?.(projectName, projectFiles);
    }

    if (options.recursive) {
      const deps = context.projectGraph.dependencies[projectName];
      deps.forEach((dep) => {
        if (context.projectGraph.nodes[dep.target]) {
          findEntryPoints(dep.target);
        }
      });
    }
  };

  findEntryPoints(projectName, options.initialTsConfigFileName);

  return Array.from(entryPoints);
}
