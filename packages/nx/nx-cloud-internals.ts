// Nx internals for the Nx Cloud client, loaded as `nx/nx-cloud-internals`; not
// a public API. The client probes these exports to tell what this nx supports,
// so keep them stable.

export {
  importUltracacheConfigurationFiles,
  importUltracacheConfigurations,
  openUltracacheConfigurations,
} from './src/ultracache/store';

// Nx Cloud reads it to pick the task-graph shape it hands this nx. Bump it when
// the shape changes in a way Cloud must handle.
//   1: `dependencies` and `continuousDependencies` edges are task ids (implied
//      when the export is absent)
//   2: edges are objects (`{ id, waitFor?, inputs? }`)
export const TASK_GRAPH_FORMAT = 2;

// The fallback when neither the target nor the recording sets the option.
export const ULTRACACHE_INCLUDES_UNSTABLE_FILES_BY_DEFAULT = true;

// Both configuration artifacts and expanded JSON entries can supply `includeUnstableFiles`.
// The runner's task graph continues to carry only the Nx target settings.
export const ULTRACACHE_SUPPORTS_RECORDED_INCLUDE_UNSTABLE_FILES = true;

// A task hashed from its Ultracache configuration also hashes its project's
// folder state when the configurations ask for it: `hashFolderState`
// in the files manifest, or the option of that name on
// `UltracacheConfigurationStore.import`.
export const ULTRACACHE_HASHES_FOLDER_STATE = true;
