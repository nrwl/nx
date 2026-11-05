import {
  getDependencyVersionFromPackageJson,
  joinPathFragments,
  type Tree,
} from '@nx/devkit';
import {
  AggregatedLog,
  toProjectRelativePath,
  tsquery,
} from '@nx/devkit/internal';
import { coerce, major } from 'semver';

export function getConfigFilePath(tree: Tree, configDir: string) {
  return [
    joinPathFragments(configDir, `main.ts`),
    joinPathFragments(configDir, `main.cts`),
    joinPathFragments(configDir, `main.mts`),
    joinPathFragments(configDir, `main.js`),
    joinPathFragments(configDir, `main.cjs`),
    joinPathFragments(configDir, `main.mjs`),
  ].find((f) => tree.exists(f));
}

export function requireConfigFilePath(
  tree: Tree,
  configDir: string | undefined
): string {
  const configFilePath =
    configDir === undefined ? undefined : getConfigFilePath(tree, configDir);
  if (!configFilePath) {
    throw new Error(`Could not find a Storybook config file in ${configDir}.`);
  }
  return configFilePath;
}

export function addConfigValuesToConfigFile(
  tree: Tree,
  configFile: string,
  configValues: Record<string, Record<string, unknown>>
) {
  const IMPORT_PROPERTY_SELECTOR = 'ImportDeclaration';
  const configFileContents = tree.read(configFile, 'utf-8');
  if (configFileContents === null) {
    return;
  }

  const sourceFile = tsquery.ast(configFileContents);
  // An earlier run that kept the target already added the block; a second
  // `const configValues` breaks parsing of the config.
  if (configFileContents.includes('configValues[nxConfiguration]')) {
    return;
  }
  // AST TO GET SECTION TO APPEND TO
  const importNodes = tsquery.query(sourceFile, IMPORT_PROPERTY_SELECTOR);
  let startPosition = 0;
  if (importNodes.length !== 0) {
    const lastImportNode = importNodes[importNodes.length - 1];
    startPosition = lastImportNode.getEnd();
  }

  const configValuesString = `
  // These options were migrated by @nx/storybook:convert-to-inferred from the project.json file.
  const configValues = ${JSON.stringify(configValues)};
  
  // Determine the correct configValue to use based on the configuration
  const nxConfiguration = process.env.NX_TASK_TARGET_CONFIGURATION ?? 'default';
  
  const options = {
    ...configValues.default,
    ...(configValues[nxConfiguration] ?? {})
  }`;

  tree.write(
    configFile,
    `${configFileContents.slice(0, startPosition)}
  ${configValuesString}
  ${configFileContents.slice(startPosition)}`
  );
}

// CLI flag names across Storybook v8 / v9 / v10 are identical (verified against
// storybook v9 and v10 bundled CLI sources); kept as separate entries so a
// future divergence per major can be expressed in place.
const MODERN_STORYBOOK_PROP_MAPPING = {
  port: 'port',
  previewUrl: 'preview-url',
  host: 'host',
  docs: 'docs',
  configDir: 'config-dir',
  logLevel: 'loglevel',
  quiet: 'quiet',
  webpackStatsJson: 'stats-json',
  debugWebpack: 'debug-webpack',
  disableTelemetry: 'disable-telemetry',
  https: 'https',
  sslCa: 'ssl-ca',
  sslCert: 'ssl-cert',
  sslKey: 'ssl-key',
  smokeTest: 'smoke-test',
  noOpen: 'no-open',
  outputDir: 'output-dir',
} as const;

export const STORYBOOK_PROP_MAPPINGS = {
  v8: MODERN_STORYBOOK_PROP_MAPPING,
  v9: MODERN_STORYBOOK_PROP_MAPPING,
  v10: MODERN_STORYBOOK_PROP_MAPPING,
} as const;

export function getStorybookPropMappings(
  tree: Tree
): typeof MODERN_STORYBOOK_PROP_MAPPING {
  const major = getInstalledPackageVersionInfo(tree, 'storybook')?.major;
  const key = `v${major}` as keyof typeof STORYBOOK_PROP_MAPPINGS;
  // Above-ceiling falls through to the latest known mapping. Below-floor is
  // unreachable: the generator-level floor assert blocks it before this runs.
  return STORYBOOK_PROP_MAPPINGS[key] ?? STORYBOOK_PROP_MAPPINGS.v10;
}

export function ensureViteConfigPathIsRelative(
  tree: Tree,
  configPath: string,
  projectName: string,
  projectRoot: string,
  executorName: string,
  migrationLogs: AggregatedLog
) {
  const configFileContents = tree.read(configPath, 'utf-8');
  if (configFileContents === null) {
    return;
  }

  if (configFileContents.includes('viteFinal:')) {
    return;
  }

  const sourceFile = tsquery.ast(configFileContents);
  const REACT_FRAMEWORK_SELECTOR_IDENTIFIERS =
    'PropertyAssignment:has(Identifier[name=framework]) PropertyAssignment:has(Identifier[name=name]) StringLiteral[value=@storybook/react-vite]';
  const REACT_FRAMEWORK_SELECTOR_STRING_LITERALS =
    'PropertyAssignment:has(StringLiteral[value=framework]) PropertyAssignment:has(StringLiteral[value=name]) StringLiteral[value=@storybook/react-vite]';

  const VUE_FRAMEWORK_SELECTOR_IDENTIFIERS =
    'PropertyAssignment:has(Identifier[name=framework]) PropertyAssignment:has(Identifier[name=name]) StringLiteral[value=@storybook/vue3-vite]';
  const VUE_FRAMEWORK_SELECTOR_STRING_LITERALS =
    'PropertyAssignment:has(StringLiteral[value=framework]) PropertyAssignment:has(StringLiteral[value=name]) StringLiteral[value=@storybook/vue3-vite]';
  const isUsingVite =
    tsquery.query(sourceFile, REACT_FRAMEWORK_SELECTOR_IDENTIFIERS).length >
      0 ||
    tsquery.query(sourceFile, REACT_FRAMEWORK_SELECTOR_STRING_LITERALS).length >
      0 ||
    tsquery.query(sourceFile, VUE_FRAMEWORK_SELECTOR_STRING_LITERALS).length >
      0 ||
    tsquery.query(sourceFile, VUE_FRAMEWORK_SELECTOR_IDENTIFIERS).length > 0;
  if (!isUsingVite) {
    return;
  }

  const VITE_CONFIG_PATH_SELECTOR =
    'PropertyAssignment:has(Identifier[name=framework]) PropertyAssignment PropertyAssignment PropertyAssignment:has(Identifier[name=viteConfigPath]) > StringLiteral';
  let viteConfigPathNodes = tsquery.query(
    sourceFile,
    VITE_CONFIG_PATH_SELECTOR
  );
  if (viteConfigPathNodes.length === 0) {
    const VITE_CONFIG_PATH_SELECTOR_STRING_LITERALS =
      'PropertyAssignment:has(StringLiteral[value=framework]) PropertyAssignment PropertyAssignment PropertyAssignment:has(StringLiteral[value=viteConfigPath]) > StringLiteral:not(StringLiteral[value=viteConfigPath])';
    viteConfigPathNodes = tsquery.query(
      sourceFile,
      VITE_CONFIG_PATH_SELECTOR_STRING_LITERALS
    );

    if (viteConfigPathNodes.length === 0) {
      migrationLogs.addLog({
        project: projectName,
        executorName,
        log: 'Unable to find `viteConfigPath` in Storybook Config. Please ensure the `viteConfigPath` is relative to the project root.',
      });
      return;
    }
  }

  const viteConfigPathNode = viteConfigPathNodes[0];
  const pathToViteConfig = viteConfigPathNode.getText().replace(/('|")/g, '');
  if (pathToViteConfig.match(/^(\.\.\/|\.\/)/)) {
    return;
  }
  const relativePathToViteConfig = toProjectRelativePath(
    pathToViteConfig,
    projectRoot
  );

  tree.write(
    configPath,
    `${configFileContents.slice(
      0,
      viteConfigPathNode.getStart() + 1
    )}${relativePathToViteConfig}${configFileContents.slice(
      viteConfigPathNode.getEnd() - 1
    )}`
  );
}

export function getInstalledPackageVersion(
  tree: Tree,
  pkgName: string
): string | null {
  // resolves pnpm catalog: refs (and yarn catalog refs)
  return getDependencyVersionFromPackageJson(tree, pkgName);
}

export function getInstalledPackageVersionInfo(tree: Tree, pkgName: string) {
  const version = getInstalledPackageVersion(tree, pkgName);
  const coerced = version ? coerce(version) : null;

  return coerced ? { major: major(coerced), version } : null;
}
