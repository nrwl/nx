import type { CreateNodesResult } from './public-api';
import type { LoadedNxPlugin } from './loaded-nx-plugin';

type CreateNodesResultEntries = Array<
  readonly [plugin: string, file: string, result: CreateNodesResult]
>;

interface HeldCreateNodes {
  configFiles: string[];
  nxJson: string;
  results: CreateNodesResultEntries;
}

/**
 * createNodes results computed ahead of a graph build, with the graph sessions
 * those calls opened. The graph build takes a plugin's results and its session
 * together; whatever it does not take is released, so a session never outlives
 * the build it was opened for.
 */
export class CreateNodesHandoff {
  private readonly held = new Map<LoadedNxPlugin, HeldCreateNodes>();

  hold(
    plugin: LoadedNxPlugin,
    configFiles: string[],
    nxJson: string,
    results: CreateNodesResultEntries
  ): void {
    // Merging mutates results in place, so hold a copy.
    this.held.set(plugin, {
      configFiles,
      nxJson,
      results: structuredClone(results),
    });
  }

  /**
   * Returns the held results when they were computed from the same inputs, and
   * hands the plugin's session to the caller with them. Otherwise releases the
   * session, and the caller runs the plugin itself.
   */
  take(
    plugin: LoadedNxPlugin,
    configFiles: string[],
    nxJson: string
  ): CreateNodesResultEntries | undefined {
    const held = this.held.get(plugin);
    if (!held) {
      return undefined;
    }
    this.held.delete(plugin);
    if (held.nxJson === nxJson && sameFiles(held.configFiles, configFiles)) {
      return structuredClone(held.results);
    }
    releaseSession(plugin);
    return undefined;
  }

  release(): void {
    for (const plugin of this.held.keys()) {
      releaseSession(plugin);
    }
    this.held.clear();
  }
}

export function releaseSession(plugin: LoadedNxPlugin): void {
  plugin.notifyPhaseAborted?.('graph', 'createNodes');
}

function sameFiles(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((file, i) => file === b[i]);
}
