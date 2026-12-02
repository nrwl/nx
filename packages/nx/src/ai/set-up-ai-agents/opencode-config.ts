import { applyEdits, modify, parse, ParseError } from 'jsonc-parser';
import { join } from 'path';
import { Tree } from '../../generators/tree';
import { logger } from '../../utils/logger';
import {
  isOpencodeNxPluginEntry,
  OPENCODE_CONFIG_FILES,
  opencodePluginSpec,
} from '../constants';

/**
 * Enables the Nx plugins for OpenCode 2, which downloads them itself.
 *
 * The plugins go into the workspace's existing OpenCode config, or a new
 * `opencode.json`. The plugin provides the nx-mcp server, so the server entry
 * earlier versions of Nx wrote is removed from every config file, but only
 * where it is still exactly what Nx wrote.
 *
 * Files are edited in place, so comments and formatting in JSONC survive. A
 * file that cannot be parsed is left alone.
 */
export function writeOpencodeConfig(
  tree: Tree,
  directory: string,
  plugins: string[]
): void {
  const existing = OPENCODE_CONFIG_FILES.map((file) =>
    join(directory, file)
  ).filter((path) => tree.exists(path));
  const target = existing[0] ?? join(directory, 'opencode.json');

  if (!tree.exists(target)) {
    tree.write(
      target,
      JSON.stringify(
        {
          $schema: 'https://opencode.ai/config.json',
          plugins: plugins.map(opencodePluginSpec),
        },
        null,
        2
      ) + '\n'
    );
    return;
  }

  for (const path of existing) {
    const original = tree.read(path, 'utf-8');
    if (original === null) {
      continue;
    }
    const config = parseConfig(original, path);
    if (!config) {
      continue;
    }
    let text = original;
    if (path === target) {
      text = addPlugins(text, config, plugins, path);
    }
    text = removeNxMcpServer(text, config);
    if (text !== original) {
      tree.write(path, text);
    }
  }
}

/** Whether an OpenCode config enables the Nx plugin. */
export function hasOpencodeNxPlugin(config: any, plugin: string): boolean {
  return (
    Array.isArray(config?.plugins) &&
    config.plugins.some((entry: unknown) =>
      isOpencodeNxPluginEntry(entry, plugin)
    )
  );
}

/**
 * Whether an OpenCode `mcp.nx-mcp` entry is exactly what earlier versions of
 * Nx wrote: `npx nx mcp` or `npx nx-mcp[@version]`, with no extra arguments.
 */
export function isNxWrittenOpencodeMcpServer(server: any): boolean {
  if (
    !server ||
    Object.keys(server).sort().join() !== 'command,enabled,type' ||
    server.type !== 'local' ||
    server.enabled !== true ||
    !Array.isArray(server.command)
  ) {
    return false;
  }
  const command: unknown[] = server.command;
  return (
    (command.length === 3 &&
      command[0] === 'npx' &&
      command[1] === 'nx' &&
      command[2] === 'mcp') ||
    (command.length === 2 &&
      command[0] === 'npx' &&
      typeof command[1] === 'string' &&
      /^nx-mcp(@.+)?$/.test(command[1]))
  );
}

function parseConfig(text: string, path: string): any | undefined {
  const errors: ParseError[] = [];
  const config = parse(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || typeof config !== 'object' || config === null) {
    logger.warn(
      `Skipping OpenCode configuration in ${path}: it is not valid JSON.`
    );
    return undefined;
  }
  return config;
}

function addPlugins(
  text: string,
  config: any,
  plugins: string[],
  path: string
): string {
  const missing = plugins.filter(
    (plugin) => !hasOpencodeNxPlugin(config, plugin)
  );
  if (missing.length === 0) {
    return text;
  }
  if (config.plugins !== undefined && !Array.isArray(config.plugins)) {
    logger.warn(
      `Skipping the Nx plugins for OpenCode: "plugins" in ${path} is not an array.`
    );
    return text;
  }
  if (config.plugins === undefined) {
    return edit(text, ['plugins'], missing.map(opencodePluginSpec));
  }
  for (const plugin of missing) {
    text = edit(text, ['plugins', -1], opencodePluginSpec(plugin), true);
  }
  return text;
}

function removeNxMcpServer(text: string, config: any): string {
  const servers = config.mcp;
  if (!isNxWrittenOpencodeMcpServer(servers?.['nx-mcp'])) {
    return text;
  }
  // Nx used to write `mcp` with only its own server in it.
  return Object.keys(servers).length === 1
    ? edit(text, ['mcp'], undefined)
    : edit(text, ['mcp', 'nx-mcp'], undefined);
}

function edit(
  text: string,
  path: (string | number)[],
  value: unknown,
  isArrayInsertion = false
): string {
  return applyEdits(
    text,
    modify(text, path, value, {
      isArrayInsertion,
      formattingOptions: detectFormatting(text),
    })
  );
}

function detectFormatting(text: string) {
  const indent = /^([ \t]+)\S/m.exec(text)?.[1] ?? '  ';
  return {
    insertSpaces: !indent.includes('\t'),
    tabSize: indent.includes('\t') ? 1 : indent.length,
    eol: text.includes('\r\n') ? '\r\n' : '\n',
  };
}
