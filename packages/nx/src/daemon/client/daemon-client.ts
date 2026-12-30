import type { FileData, ProjectGraph } from '../../config/project-graph';
import type { Task, TaskGraph } from '../../config/task-graph';
import type { Hash } from '../../hasher/task-hasher';
import type {
  NativeDaemonClient as NativeBinding,
  NxWorkspaceFiles,
  PluginGlobs,
  TaskOutputs,
  TaskRun,
  TaskTarget,
} from '../../native-bindings';
import type { AffectedTasksRequest } from '../../project-graph/affected/affected-tasks';
import type { NxPluginCapabilities } from '../../project-graph/plugins/nx-plugin-capabilities';
import type { PreTasksExecutionContext } from '../../project-graph/plugins/public-api';
import type { MaybeStubbedPostTasksExecutionContext } from '../../project-graph/plugins/task-results-stub';
import type { ConfigurationSourceMaps } from '../../project-graph/utils/project-configuration/source-maps';
import type {
  FlushSyncGeneratorChangesResult,
  SyncGeneratorRunResult,
} from '../../utils/sync-generators';
import type {
  ConfigureAiAgentsStatusResponse,
  FileWatcherChanges,
  FileWatcherConfig,
  NxConsoleStatusResponse,
  ResetConfigureAiAgentsStatusResponse,
  SelectAffectedTasksResponse,
  SetNxConsolePreferenceAndInstallResponse,
  UltracacheConfigurationVersion,
} from '../message-types/messages';

export type UnregisterCallback = () => void;

export type SubscriptionCallback<T> = (
  error: Error | null | 'reconnecting' | 'reconnected' | 'closed',
  data: T | null
) => void;

export type ProjectGraphRecomputation = {
  projectGraph: ProjectGraph;
  sourceMaps: ConfigurationSourceMaps;
  error: Error | null;
};

/**
 * What callers use to talk to the daemon. `TsDaemonClient` implements it in
 * TS; `NativeDaemonClient`, behind `NX_NATIVE_EXPERIMENT`, through the Rust
 * client.
 */
export interface DaemonClient {
  enabled(): boolean;
  /** The Rust client behind `NX_NATIVE_EXPERIMENT`'s, which Rust can call itself */
  nativeBinding?(): NativeBinding;
  warnIfDisabledByMarker(): void;
  reset(): void;
  isServerAvailable(): Promise<boolean>;
  startInBackground(): Promise<number | undefined>;
  stop(): Promise<void>;

  requestShutdown(): Promise<void>;
  getProjectGraphAndSourceMaps(): Promise<{
    projectGraph: ProjectGraph;
    sourceMaps: ConfigurationSourceMaps;
  }>;
  hashTasks(
    runnerOptions: any,
    tasks: Task[],
    taskGraph: TaskGraph,
    perTaskEnvs: Record<string, NodeJS.ProcessEnv>,
    cwd: string,
    collectInputs?: boolean,
    ultracacheConfigurationsVersion?: UltracacheConfigurationVersion
  ): Promise<Hash[]>;
  hashTasksUpfront(
    runnerOptions: any,
    tasks: Task[],
    taskGraph: TaskGraph,
    perTaskEnvs: Record<string, NodeJS.ProcessEnv>,
    cwd: string,
    collectInputs?: boolean,
    ultracacheConfigurationsVersion?: UltracacheConfigurationVersion
  ): Promise<Record<string, Hash>>;
  registerFileWatcher(
    config: FileWatcherConfig,
    callback: SubscriptionCallback<FileWatcherChanges>
  ): Promise<UnregisterCallback>;
  registerProjectGraphRecomputationListener(
    callback: SubscriptionCallback<ProjectGraphRecomputation>
  ): Promise<UnregisterCallback>;
  processInBackground(requirePath: string, data: any): Promise<any>;
  recordOutputsHashBatch(entries: TaskOutputs[]): Promise<void>;
  outputsHashesMatchBatch(entries: TaskOutputs[]): Promise<boolean[]>;
  glob(globs: string[], exclude?: string[]): Promise<string[]>;
  multiGlob(globs: string[], exclude?: string[]): Promise<string[][]>;
  globPluginFiles(plugins: PluginGlobs[]): Promise<string[][]>;
  getWorkspaceContextFileData(): Promise<FileData[]>;
  getWorkspaceFiles(
    projectRootMap: Record<string, string>
  ): Promise<NxWorkspaceFiles>;
  getFilesInDirectory(dir: string): Promise<string[]>;
  expandFilesInput(globs: string[], projectRoots: string[]): Promise<string[]>;
  hashGlob(globs: string[], exclude?: string[]): Promise<string>;
  hashMultiGlob(globGroups: string[][]): Promise<string[]>;
  getFlakyTasks(hashes: string[]): Promise<string[]>;
  getEstimatedTaskTimings(
    targets: TaskTarget[]
  ): Promise<Record<string, number>>;
  recordTaskRuns(taskRuns: TaskRun[]): Promise<void>;
  getSyncGeneratorChanges(
    generators: string[]
  ): Promise<SyncGeneratorRunResult[]>;
  flushSyncGeneratorChangesToDisk(
    generators: string[]
  ): Promise<FlushSyncGeneratorChangesResult>;
  getRegisteredSyncGenerators(): Promise<{
    globalGenerators: string[];
    taskGenerators: string[];
  }>;
  getPluginCapabilities(): Promise<NxPluginCapabilities[]>;
  selectAffectedTasks(
    request: AffectedTasksRequest
  ): Promise<SelectAffectedTasksResponse>;
  updateWorkspaceContext(
    createdFiles: string[],
    updatedFiles: string[],
    deletedFiles: string[]
  ): Promise<void>;
  runPreTasksExecution(
    context: PreTasksExecutionContext
  ): Promise<NodeJS.ProcessEnv[]>;
  shouldRunPostTasksExecution(): Promise<boolean>;
  runPostTasksExecution(
    context: MaybeStubbedPostTasksExecutionContext
  ): Promise<void>;
  getNxConsoleStatus(): Promise<NxConsoleStatusResponse>;
  setNxConsolePreferenceAndInstall(
    preference: boolean
  ): Promise<SetNxConsolePreferenceAndInstallResponse>;
  getConfigureAiAgentsStatus(): Promise<ConfigureAiAgentsStatusResponse>;
  resetConfigureAiAgentsStatus(): Promise<ResetConfigureAiAgentsStatusResponse>;
}
