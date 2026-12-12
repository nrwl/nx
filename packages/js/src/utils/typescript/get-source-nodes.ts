import type { tsTypes } from '@nx/devkit/internal';
import type * as ts from 'typescript';

export function getSourceNodes(sourceFile: tsTypes.SourceFile): tsTypes.Node[] {
  const nodes: ts.Node[] = [sourceFile];
  const result = [];

  while (nodes.length > 0) {
    const node = nodes.shift();

    if (node) {
      result.push(node);
      if (node.getChildCount(sourceFile) >= 0) {
        nodes.unshift(...node.getChildren());
      }
    }
  }

  return result;
}
