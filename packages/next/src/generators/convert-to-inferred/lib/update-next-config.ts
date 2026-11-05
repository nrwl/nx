import { Tree } from '@nx/devkit';
import { AggregatedLog, tsquery } from '@nx/devkit/internal';
import { findNextConfigPath } from './utils';
import * as ts from 'typescript';

export function updateNextConfig(
  tree: Tree,
  updatedConfigFileContents: string,
  project: { projectName: string; root: string },
  migrationLogs: AggregatedLog
) {
  const nextConfigPath = findNextConfigPath(tree, project.root);
  const nextConfigContents =
    nextConfigPath && tree.read(nextConfigPath, 'utf-8');
  if (!nextConfigPath || nextConfigContents == null) {
    migrationLogs.addLog({
      project: project.projectName,
      executorName: '@nx/next:build',
      log: `The project ${project.projectName} does not use a supported Next.js config file format. Only .js and .cjs files using "composePlugins" is supported. Leaving it as is.`,
    });
    return;
  }

  let sourceFile = tsquery.ast(nextConfigContents);

  const reservedVarQuery = `
  VariableStatement VariableDeclarationList > VariableDeclaration:has(Identifier[name=configValues]),
  VariableStatement VariableDeclarationList > VariableDeclaration:has(Identifier[name=configuration]),
  VariableStatement VariableDeclarationList > VariableDeclaration:has(Identifier[name=options])
  `;

  const matches = tsquery.query(sourceFile, reservedVarQuery);
  if (matches.length > 0) {
    migrationLogs.addLog({
      project: project.projectName,
      executorName: '@nx/next:build',
      log: `The project (${project.projectName}) Next.js config contains reserved variables ('options', 'configValues' or 'configuration') which are generated during the migration. Leaving it as is.`,
    });
    return;
  }

  // Query to check for composePlugins in module.exports
  const composePluginsQuery = `ExpressionStatement > BinaryExpression > CallExpression > CallExpression:has(Identifier[name=composePlugins])`;
  const composePluginNode = tsquery.query(sourceFile, composePluginsQuery)[0];

  if (!composePluginNode) {
    migrationLogs.addLog({
      project: project.projectName,
      executorName: '@nx/next:build',
      log: `The project ${project.projectName} does not use a supported Next.js config file format. Only .js and .cjs files using "composePlugins" is supported. Leaving it as is.`,
    });
    return;
  }

  let lastRequireEndPosition = -1;

  const findLastRequire = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'require'
    ) {
      lastRequireEndPosition = node.end;
    }
    ts.forEachChild(node, findLastRequire);
  };

  findLastRequire(sourceFile);

  let updatedCode = `
    ${nextConfigContents.slice(0, lastRequireEndPosition)}\n
    ${updatedConfigFileContents}\n\n
    ${nextConfigContents.slice(lastRequireEndPosition)}
    `;
  sourceFile = tsquery.ast(updatedCode);

  const nextConfigNode = tsquery.query(
    sourceFile,
    'VariableDeclaration:has(Identifier[name=nextConfig]) ObjectLiteralExpression'
  )[0];

  if (nextConfigNode) {
    const nxNode = tsquery.query(
      nextConfigNode,
      'PropertyAssignment:has(Identifier[name=nx]) ObjectLiteralExpression'
    )[0];

    if (nxNode && ts.isObjectLiteralExpression(nxNode)) {
      const spread = ts.factory.createSpreadAssignment(
        ts.factory.createIdentifier('options')
      );

      const updatedNxNode = ts.factory.updateObjectLiteralExpression(
        nxNode,
        ts.factory.createNodeArray([...nxNode.properties, spread])
      );

      updatedCode =
        updatedCode.slice(0, nxNode.getStart()) +
        printNodeUpdate(nxNode, updatedNxNode) +
        updatedCode.slice(nxNode.getEnd());
    }

    tree.write(nextConfigPath, updatedCode);
  }
}
