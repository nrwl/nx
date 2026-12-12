import {
  type Tree,
  formatFiles,
  visitNotIgnoredFiles,
} from '@nx/devkit/generators';
import picomatch = require('picomatch');
import { tsquery } from '@nx/devkit/internals/utils';

export default async function (tree: Tree) {
  visitNotIgnoredFiles(tree, '', (path) => {
    const webpackConfigGlob = '**/webpack*.config*.{js,ts,mjs,cjs}';
    const result = picomatch(webpackConfigGlob)(path);
    if (!result) {
      return;
    }
    let webpackConfigContents = tree.read(path, 'utf-8');
    if (webpackConfigContents === null) {
      return;
    }
    if (
      !/withModuleFederationSSR|withModuleFederation/.test(
        webpackConfigContents
      )
    ) {
      return;
    }

    const WITH_MODULE_FEDERATION_SELECTOR =
      'CallExpression:has(Identifier[name=withModuleFederation]),CallExpression:has(Identifier[name=withModuleFederationForSSR])';
    const EXISTING_MF_OVERRIDES_SELECTOR = 'ObjectLiteralExpression';

    const sourceFile = tsquery.ast(webpackConfigContents);
    const withModuleFederationNodes = tsquery.query(
      sourceFile,
      WITH_MODULE_FEDERATION_SELECTOR
    );
    if (!withModuleFederationNodes.length) {
      return;
    }

    const withModuleFederationNode = withModuleFederationNodes[0];
    const existingOverridesNodes = tsquery.query(
      withModuleFederationNode,
      EXISTING_MF_OVERRIDES_SELECTOR
    );
    if (!existingOverridesNodes.length) {
      // doesn't exist, add it
      webpackConfigContents = `${webpackConfigContents.slice(
        0,
        withModuleFederationNode.getEnd() - 1
      )},${JSON.stringify({ dts: false })}${webpackConfigContents.slice(
        withModuleFederationNode.getEnd() - 1
      )}`;
    } else {
      let existingOverrideNode = existingOverridesNodes[0];
      for (const node of existingOverridesNodes) {
        if (existingOverrideNode.getText().includes(node.getText())) {
          continue;
        }
        existingOverrideNode = node;
      }
      const DTS_PROPERTY_SELECTOR = 'PropertyAssignment > Identifier[name=dts]';
      const dtsPropertyNode = tsquery.query(
        existingOverrideNode,
        DTS_PROPERTY_SELECTOR
      );
      if (dtsPropertyNode.length) {
        // dts already exists, do nothing
        return;
      }

      const newOverrides = `{ dts: false, ${existingOverrideNode
        .getText()
        .slice(1)}`;
      webpackConfigContents = `${webpackConfigContents.slice(
        0,
        existingOverrideNode.getStart()
      )}${newOverrides}${webpackConfigContents.slice(
        existingOverrideNode.getEnd()
      )}`;
    }
    tree.write(path, webpackConfigContents);
  });

  await formatFiles(tree);
}
