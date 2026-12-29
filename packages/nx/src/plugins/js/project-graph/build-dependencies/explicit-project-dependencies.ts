import { join, relative } from 'path';
import { DependencyType } from '../../../../config/project-graph';
import { ProjectConfiguration } from '../../../../config/workspace-json-project-json';
import { CreateDependenciesContext } from '../../../../project-graph/plugins';
import {
  RawProjectGraphDependency,
  validateDependency,
} from '../../../../project-graph/project-graph-builder';
import { normalizePath } from '../../../../utils/path';
import { workspaceRoot } from '../../../../utils/workspace-root';
import {
  isBuiltinModuleImport,
  TargetProjectLocator,
} from './target-project-locator';

function isRoot(
  projects: Record<string, ProjectConfiguration>,
  projectName: string
): boolean {
  return projects[projectName]?.root === '.';
}

type ImportToResolve = {
  importExpr: string;
  sourceFile: string;
  source: string;
  type: RawProjectGraphDependency['type'];
};

function addDependencies(
  res: RawProjectGraphDependency[],
  ctx: CreateDependenciesContext,
  targets: string[],
  { importExpr, sourceFile, source, type }: ImportToResolve,
  unresolvedFiles: Set<string>
): void {
  if (!targets.length && !isBuiltinModuleImport(importExpr)) {
    unresolvedFiles.add(sourceFile);
  }
  for (const target of targets) {
    const dependency = { source, target, sourceFile, type };
    // TODO: These edges technically should be allowed but we need to figure out how to separate config files out from root
    if (isRoot(ctx.projects, source) || !isRoot(ctx.projects, target)) {
      if (type === DependencyType.dynamic) {
        validateDependency(dependency, ctx);
      }
      res.push(dependency);
    }
  }
}

export async function buildExplicitTypeScriptDependencies(
  ctx: CreateDependenciesContext,
  targetProjectLocator: TargetProjectLocator,
  unresolvedFiles = new Set<string>()
): Promise<RawProjectGraphDependency[]> {
  const res: RawProjectGraphDependency[] = [];

  const filesToProcess: Record<string, string[]> = {};

  const moduleExtensions = [
    '.ts',
    '.js',
    '.tsx',
    '.jsx',
    '.mts',
    '.mjs',
    '.cjs',
    '.cts',
    '.vue',
  ];

  for (const [project, fileData] of Object.entries(
    ctx.filesToProcess.projectFileMap
  )) {
    filesToProcess[project] ??= [];
    for (const { file } of fileData) {
      if (moduleExtensions.some((ext) => file.endsWith(ext))) {
        filesToProcess[project].push(join(workspaceRoot, file));
      }
    }
  }

  const { findImports } = require('../../../../native');
  const imports = findImports(filesToProcess);

  // Imports whose TypeScript lookups resolve together after this walk, with
  // the index their dependencies take in `res`
  const deferredImports: (ImportToResolve & { index: number })[] = [];
  // A TypeScript server that stops answering keeps the process that started
  // it from exiting on its own, which a plugin worker never waits to do
  const deferTypescriptLookups = global.NX_PLUGIN_WORKER === true;
  const addImport = (importToResolve: ImportToResolve) => {
    const targets = deferTypescriptLookups
      ? targetProjectLocator.findDependencyTargetsOrDeferTypescriptLookup(
          importToResolve.importExpr,
          importToResolve.sourceFile
        )
      : targetProjectLocator.findDependencyTargetsFromImport(
          importToResolve.importExpr,
          importToResolve.sourceFile
        );
    if (targets) {
      addDependencies(res, ctx, targets, importToResolve, unresolvedFiles);
    } else {
      deferredImports.push({ ...importToResolve, index: res.length });
    }
  };

  for (const {
    sourceProject,
    file,
    staticImportExpressions,
    dynamicImportExpressions,
  } of imports) {
    const sourceFile = normalizePath(relative(workspaceRoot, file));
    for (const importExpr of staticImportExpressions) {
      addImport({
        importExpr,
        sourceFile,
        source: sourceProject,
        type: DependencyType.static,
      });
    }
    for (const importExpr of dynamicImportExpressions) {
      addImport({
        importExpr,
        sourceFile,
        source: sourceProject,
        type: DependencyType.dynamic,
      });
    }
  }

  if (!deferredImports.length) {
    return res;
  }
  await targetProjectLocator.resolveDeferredTypescriptLookups();
  const ordered: RawProjectGraphDependency[] = [];
  let next = 0;
  for (const deferredImport of deferredImports) {
    while (next < deferredImport.index) {
      ordered.push(res[next++]);
    }
    addDependencies(
      ordered,
      ctx,
      targetProjectLocator.findDependencyTargetsFromImport(
        deferredImport.importExpr,
        deferredImport.sourceFile
      ),
      deferredImport,
      unresolvedFiles
    );
  }
  while (next < res.length) {
    ordered.push(res[next++]);
  }
  return ordered;
}
