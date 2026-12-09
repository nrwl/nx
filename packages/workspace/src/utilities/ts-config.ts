import { offsetFromRoot } from '@nx/devkit/utils';
import { Tree } from '@nx/devkit/generators';
import { workspaceRoot } from '@nx/devkit/workspace';
import { readTsConfig as readTsConfigWithBackend } from '@nx/devkit/internals/js';
import { existsSync } from 'fs';
import { join } from 'path';
import type { Node, ParsedCommandLine, SyntaxKind } from 'typescript';
import { ensureTypescript } from './typescript';

export function readTsConfig(tsConfigPath: string): ParsedCommandLine {
  // Installs a temporary TypeScript when the workspace has none.
  ensureTypescript();
  return readTsConfigWithBackend(tsConfigPath);
}

export function getRootTsConfigPathInTree(tree: Tree): string {
  for (const path of ['tsconfig.base.json', 'tsconfig.json']) {
    if (tree.exists(path)) {
      return path;
    }
  }

  return 'tsconfig.base.json';
}

export function getRelativePathToRootTsConfig(
  tree: Tree,
  targetPath: string
): string {
  return offsetFromRoot(targetPath) + getRootTsConfigPathInTree(tree);
}

export function getRootTsConfigFileName(): string | null {
  for (const tsConfigName of ['tsconfig.base.json', 'tsconfig.json']) {
    const tsConfigPath = join(workspaceRoot, tsConfigName);
    if (existsSync(tsConfigPath)) {
      return tsConfigName;
    }
  }

  return null;
}

export function findNodes(
  node: Node,
  kind: SyntaxKind | SyntaxKind[],
  max = Infinity
): Node[] {
  if (!node || max == 0) {
    return [];
  }

  const arr: Node[] = [];
  const hasMatch = Array.isArray(kind)
    ? kind.includes(node.kind)
    : node.kind === kind;
  if (hasMatch) {
    arr.push(node);
    max--;
  }
  if (max > 0) {
    for (const child of node.getChildren()) {
      findNodes(child, kind, max).forEach((node) => {
        if (max > 0) {
          arr.push(node);
        }
        max--;
      });

      if (max <= 0) {
        break;
      }
    }
  }

  return arr;
}
