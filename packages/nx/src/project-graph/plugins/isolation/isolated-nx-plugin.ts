import type { LoadedNxPlugin } from '../loaded-nx-plugin';
import type { NxPluginCapabilities } from '../nx-plugin-capabilities';
import type { Hook, Phase } from './plugin-lifecycle-manager';

/**
 * A plugin running in a worker process. `IsolatedPlugin` hosts the worker in
 * TS; `NativeIsolatedPlugin`, behind `NX_NATIVE_EXPERIMENT`, through the Rust
 * host (`native/plugins/isolation`).
 */
export interface IsolatedNxPlugin {
  readonly name: string;
  readonly include?: string[];
  readonly exclude?: string[];
  readonly index?: number;
  readonly createNodes?: LoadedNxPlugin['createNodes'];
  readonly createDependencies?: LoadedNxPlugin['createDependencies'];
  readonly createMetadata?: LoadedNxPlugin['createMetadata'];
  readonly preTasksExecution?: LoadedNxPlugin['preTasksExecution'];
  readonly postTasksExecution?: LoadedNxPlugin['postTasksExecution'];

  capabilities(): NxPluginCapabilities;
  notifyPhaseAborted(phase: Phase, lastCompletedHook: Hook): void;
  setWorkerEnv(env: Record<string, string>): Promise<void>;
  /** Shuts the worker down for good; a later hook call still answers. */
  dispose(): void;
  shutdown(): void;
}
