//! The file-map cache in project-graph/nx-deps-cache.ts.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{BufReader, BufWriter, Write};
use std::path::Path;

use crate::native::config::nx_json::{NxJsonConfiguration, PluginConfiguration};
use crate::native::config::project::ProjectConfiguration;
use crate::native::hasher::hash_array;
use crate::native::ipc::value::DaemonValue;
use crate::native::project_graph::ProjectGraphExternalNode;
use crate::native::project_graph::file_map::{FileData, FileMap};

pub const FILE_MAP_CACHE_VERSION: &str = "6.0";

/// `FileMapCache` in project-graph/nx-deps-cache.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMapCache {
    pub version: String,
    pub nx_version: String,
    pub path_mappings: IndexMap<String, DaemonValue>,
    pub nx_json_plugins: Vec<PluginData>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugins_config: Option<DaemonValue>,
    pub file_map: FileMap,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_nodes_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lock_file_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub typescript_resolvable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalogs_hash: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct PluginData {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<DaemonValue>,
}

/// What decides whether cached file deps still hold, beyond the files.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheInputs {
    pub nx_version: String,
    pub package_json_deps: IndexMap<String, String>,
    /// `compilerOptions.paths` of the root tsconfig.
    pub path_mappings: IndexMap<String, DaemonValue>,
    /// Set from the build's files by `hash_lock_files`.
    #[serde(default)]
    pub lock_file_hash: String,
    pub typescript_resolvable: bool,
    pub catalogs_hash: String,
}

/// `hashWithWorkspaceContext(root, lockFiles)`: the matched files' paths and
/// hashes, in path order.
pub fn hash_lock_files(
    files: &[crate::native::types::FileData],
    lock_files: &[String],
) -> anyhow::Result<String> {
    let globs = crate::native::glob::build_glob_set(lock_files)?;
    let mut hasher = xxhash_rust::xxh3::Xxh3::new();
    for file in files.iter().filter(|file| globs.is_match(&file.file)) {
        hasher.update(file.file.as_bytes());
        hasher.update(file.hash.as_bytes());
    }
    Ok(hasher.digest().to_string())
}

#[derive(Debug, Default)]
pub struct CachedFileData {
    pub non_project_files: HashMap<String, FileData>,
    pub project_file_map: HashMap<String, HashMap<String, FileData>>,
}

/// `hashExternalNodes` in project-graph/build-project-graph.ts, which hashes
/// with `hashObject`.
pub fn hash_external_nodes(external_nodes: &IndexMap<String, ProjectGraphExternalNode>) -> String {
    let mut entries: Vec<(&String, &String)> = external_nodes
        .iter()
        .map(|(name, node)| (name, &node.data.version))
        .collect();
    entries.sort_by(|a, b| a.0.cmp(b.0));
    let mut parts = Vec::with_capacity(entries.len() * 2);
    for (name, version) in entries {
        parts.push(Some(name.clone()));
        parts.push(Some(json(version)));
    }
    hash_array(parts)
}

pub fn create_file_map_cache(
    nx_json: &NxJsonConfiguration,
    inputs: &CacheInputs,
    file_map: FileMap,
    external_nodes_hash: String,
) -> FileMapCache {
    FileMapCache {
        version: FILE_MAP_CACHE_VERSION.to_string(),
        nx_version: inputs.nx_version.clone(),
        path_mappings: inputs.path_mappings.clone(),
        nx_json_plugins: nx_json_plugins_data(nx_json, &inputs.package_json_deps),
        plugins_config: plugins_config(nx_json),
        file_map,
        external_nodes_hash: Some(external_nodes_hash),
        lock_file_hash: Some(inputs.lock_file_hash.clone()),
        typescript_resolvable: Some(inputs.typescript_resolvable),
        catalogs_hash: Some(inputs.catalogs_hash.clone()),
    }
}

pub fn should_recompute_whole_graph(
    cache: &FileMapCache,
    projects: &IndexMap<String, ProjectConfiguration>,
    nx_json: &NxJsonConfiguration,
    inputs: &CacheInputs,
    external_nodes_hash: &str,
) -> bool {
    if cache.version != FILE_MAP_CACHE_VERSION || cache.nx_version != inputs.nx_version {
        return true;
    }

    if cache
        .file_map
        .project_file_map
        .keys()
        .any(|project| !projects.contains_key(project))
    {
        return true;
    }

    // Only mappings the cache recorded are compared, as in the TS cache.
    if cache
        .path_mappings
        .iter()
        .any(|(key, cached)| Some(json(cached)) != inputs.path_mappings.get(key).map(json))
    {
        return true;
    }

    if json(&nx_json_plugins_data(nx_json, &inputs.package_json_deps))
        != json(&cache.nx_json_plugins)
    {
        return true;
    }

    if plugins_config(nx_json).as_ref().map(json) != cache.plugins_config.as_ref().map(json) {
        return true;
    }

    cache.external_nodes_hash.as_deref() != Some(external_nodes_hash)
        || cache.lock_file_hash.as_deref() != Some(inputs.lock_file_hash.as_str())
        || cache.typescript_resolvable != Some(inputs.typescript_resolvable)
        || cache.catalogs_hash.as_deref() != Some(inputs.catalogs_hash.as_str())
}

/// Splits `file_map` into the files to reprocess and the cached data of the
/// rest. Only valid when every cached project is still a project.
pub fn extract_cached_file_data(
    file_map: &FileMap,
    cache: &FileMapCache,
) -> (FileMap, CachedFileData) {
    let mut files_to_process = FileMap::default();
    let mut cached_file_data = CachedFileData::default();

    for (project, files) in &file_map.project_file_map {
        if files.is_empty() {
            continue;
        }
        let Some(cached_files) = cache.file_map.project_file_map.get(project) else {
            files_to_process
                .project_file_map
                .insert(project.clone(), files.clone());
            continue;
        };
        let from_cache: HashMap<&str, &FileData> =
            cached_files.iter().map(|f| (f.file.as_str(), f)).collect();
        let cached_for_project = cached_file_data
            .project_file_map
            .entry(project.clone())
            .or_default();
        for file in files {
            match from_cache.get(file.file.as_str()) {
                Some(cached) if cached.hash == file.hash => {
                    cached_for_project.insert(file.file.clone(), (*cached).clone());
                }
                _ => files_to_process
                    .project_file_map
                    .entry(project.clone())
                    .or_default()
                    .push(file.clone()),
            }
        }
    }

    let cached_non_project: HashMap<&str, &FileData> = cache
        .file_map
        .non_project_files
        .iter()
        .map(|f| (f.file.as_str(), f))
        .collect();
    for file in &file_map.non_project_files {
        match cached_non_project.get(file.file.as_str()) {
            Some(cached) if cached.hash == file.hash => {
                cached_file_data
                    .non_project_files
                    .insert(file.file.clone(), (*cached).clone());
            }
            _ => files_to_process.non_project_files.push(file.clone()),
        }
    }

    (files_to_process, cached_file_data)
}

/// `None` when the file is missing or unreadable, so the build runs uncached.
pub fn read_file_map_cache(path: &Path) -> Option<FileMapCache> {
    let file = fs::File::open(path).ok()?;
    match serde_json::from_reader(BufReader::new(file)) {
        Ok(cache) => Some(cache),
        Err(e) => {
            tracing::debug!("Ignoring unreadable file map cache {}: {e}", path.display());
            None
        }
    }
}

pub fn write_file_map_cache(cache: &FileMapCache, path: &Path) -> anyhow::Result<()> {
    let mut writer = BufWriter::new(fs::File::create(path)?);
    serde_json::to_writer(&mut writer, cache)?;
    writer.flush()?;
    Ok(())
}

fn nx_json_plugins_data(
    nx_json: &NxJsonConfiguration,
    package_json_deps: &IndexMap<String, String>,
) -> Vec<PluginData> {
    nx_json
        .plugins
        .iter()
        .flatten()
        .map(|plugin| {
            let (name, options) = match plugin {
                PluginConfiguration::Name(name) => (name.clone(), None),
                PluginConfiguration::Expanded(expanded) => {
                    (expanded.plugin.clone(), expanded.options.clone())
                }
            };
            PluginData {
                version: package_json_deps.get(&name).cloned(),
                name,
                options,
            }
        })
        .collect()
}

fn plugins_config(nx_json: &NxJsonConfiguration) -> Option<DaemonValue> {
    nx_json.plugins_config.as_ref().map(|config| {
        DaemonValue::Object(
            config
                .iter()
                .map(|(plugin, options)| (plugin.clone(), DaemonValue::Object(options.clone())))
                .collect(),
        )
    })
}

/// `JSON.stringify`, for comparisons the TS cache makes on that text.
fn json<T: Serialize + ?Sized>(value: &T) -> String {
    serde_json::to_string(value).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    /// The arguments of `should_recompute_whole_graph`, with a cache that
    /// matches them until a test changes one side.
    struct Case {
        cache: FileMapCache,
        projects: IndexMap<String, ProjectConfiguration>,
        nx_json: Value,
        inputs: CacheInputs,
        external_nodes_hash: String,
    }

    impl Case {
        fn new() -> Self {
            Self {
                cache: cache_with(json!({ "mylib": [] })),
                projects: serde_json::from_value(json!({ "mylib": { "root": "libs/mylib" } }))
                    .unwrap(),
                nx_json: json!({ "plugins": ["plugin"] }),
                inputs: serde_json::from_value(json!({
                    "nxVersion": "1.0.0",
                    "packageJsonDeps": { "@nx/workspace": "12.0.0", "plugin": "1.0.0" },
                    "pathMappings": { "mylib": ["libs/mylib/index.ts"] },
                    "lockFileHash": "lock",
                    "typescriptResolvable": true,
                    "catalogsHash": "catalogs"
                }))
                .unwrap(),
                external_nodes_hash: hash_of(json!({})),
            }
        }

        fn recomputes(&self) -> bool {
            should_recompute_whole_graph(
                &self.cache,
                &self.projects,
                &serde_json::from_value(self.nx_json.clone()).unwrap(),
                &self.inputs,
                &self.external_nodes_hash,
            )
        }
    }

    fn cache_with(project_file_map: Value) -> FileMapCache {
        serde_json::from_value(json!({
            "version": FILE_MAP_CACHE_VERSION,
            "nxVersion": "1.0.0",
            "pathMappings": { "mylib": ["libs/mylib/index.ts"] },
            "nxJsonPlugins": [{ "name": "plugin", "version": "1.0.0" }],
            "fileMap": { "nonProjectFiles": [], "projectFileMap": project_file_map },
            "externalNodesHash": hash_of(json!({})),
            "lockFileHash": "lock",
            "typescriptResolvable": true,
            "catalogsHash": "catalogs"
        }))
        .unwrap()
    }

    fn hash_of(versions: Value) -> String {
        let nodes = versions
            .as_object()
            .unwrap()
            .iter()
            .map(|(name, version)| {
                let node = json!({
                    "type": "npm",
                    "name": name,
                    "data": { "version": version, "packageName": name }
                });
                (name.clone(), serde_json::from_value(node).unwrap())
            })
            .collect();
        hash_external_nodes(&nodes)
    }

    #[test]
    fn reuses_the_cache_when_nothing_changes() {
        assert!(!Case::new().recomputes());
    }

    #[test]
    fn recomputes_when_the_cache_version_is_outdated() {
        let mut case = Case::new();
        case.cache.version = "4.0".into();
        assert!(case.recomputes());
    }

    #[test]
    fn recomputes_when_the_nx_version_changes() {
        let mut case = Case::new();
        case.cache.nx_version = "0.9.0".into();
        assert!(case.recomputes());
    }

    #[test]
    fn recomputes_when_a_cached_project_is_missing() {
        let mut case = Case::new();
        case.cache = cache_with(json!({ "renamed-mylib": [] }));
        assert!(case.recomputes());
    }

    #[test]
    fn recomputes_when_a_path_mapping_changes_or_goes_away() {
        let mut case = Case::new();
        case.inputs.path_mappings =
            serde_json::from_value(json!({ "mylib": ["libs/mylib/changed.ts"] })).unwrap();
        assert!(case.recomputes());

        case.inputs.path_mappings = IndexMap::new();
        assert!(case.recomputes());
    }

    #[test]
    fn recomputes_when_the_number_of_plugins_changes() {
        let mut case = Case::new();
        case.nx_json = json!({ "plugins": ["plugin", "plugin2"] });
        assert!(case.recomputes());
    }

    #[test]
    fn recomputes_when_a_plugin_version_changes() {
        let mut case = Case::new();
        case.inputs
            .package_json_deps
            .insert("plugin".into(), "2.0.0".into());
        assert!(case.recomputes());
    }

    #[test]
    fn recomputes_when_plugin_options_change() {
        let mut case = Case::new();
        case.nx_json = json!({ "plugins": [{ "plugin": "plugin", "options": { "a": 1 } }] });
        assert!(case.recomputes());
    }

    #[test]
    fn recomputes_when_plugins_config_changes() {
        let mut case = Case::new();
        case.nx_json = json!({
            "plugins": ["plugin"],
            "pluginsConfig": { "somePlugin": { "one": 1 } }
        });
        assert!(case.recomputes());
    }

    #[test]
    fn reuses_the_cache_when_external_nodes_did_not_change() {
        let mut case = Case::new();
        case.cache.external_nodes_hash = Some(hash_of(json!({ "npm:react": "18.0.0" })));
        case.external_nodes_hash = hash_of(json!({ "npm:react": "18.0.0" }));
        assert!(!case.recomputes());
    }

    #[test]
    fn recomputes_when_external_nodes_are_added_removed_or_updated() {
        let none = hash_of(json!({}));
        let react_18 = hash_of(json!({ "npm:react": "18.0.0" }));
        let react_19 = hash_of(json!({ "npm:react": "19.0.0" }));
        for (cached, current) in [
            (&none, &react_18),
            (&react_18, &none),
            (&react_18, &react_19),
        ] {
            let mut case = Case::new();
            case.cache.external_nodes_hash = Some(cached.clone());
            case.external_nodes_hash = current.clone();
            assert!(case.recomputes());
        }
    }

    #[test]
    fn recomputes_when_the_lock_files_change() {
        let mut case = Case::new();
        case.inputs.lock_file_hash = "lock-after-install".into();
        assert!(case.recomputes());
    }

    #[test]
    fn recomputes_when_typescript_becomes_resolvable() {
        let mut case = Case::new();
        case.cache.typescript_resolvable = Some(false);
        assert!(case.recomputes());
    }

    #[test]
    fn recomputes_when_the_catalog_definitions_change() {
        let mut case = Case::new();
        case.inputs.catalogs_hash = "catalogs-after-edit".into();
        assert!(case.recomputes());
    }

    fn extract(current: Value, cached: Value) -> (Value, Value) {
        let file_map = serde_json::from_value(json!({
            "nonProjectFiles": [],
            "projectFileMap": current
        }))
        .unwrap();
        let (files_to_process, cached_data) =
            extract_cached_file_data(&file_map, &cache_with(cached));
        assert!(files_to_process.non_project_files.is_empty());
        assert!(cached_data.non_project_files.is_empty());
        (
            serde_json::to_value(files_to_process.project_file_map).unwrap(),
            serde_json::to_value(cached_data.project_file_map).unwrap(),
        )
    }

    #[test]
    fn takes_every_file_from_the_cache_when_nothing_changed() {
        let files = json!({ "mylib": [{ "file": "index.ts", "hash": "hash1" }] });

        let (to_process, cached) = extract(files.clone(), files);

        assert_eq!(to_process, json!({}));
        assert_eq!(
            cached,
            json!({ "mylib": { "index.ts": { "file": "index.ts", "hash": "hash1" } } })
        );
    }

    #[test]
    fn processes_the_files_of_a_new_project() {
        let (to_process, cached) = extract(
            json!({
                "mylib": [{ "file": "index.ts", "hash": "hash1" }],
                "secondlib": [{ "file": "index.ts", "hash": "hash2" }]
            }),
            json!({ "mylib": [{ "file": "index.ts", "hash": "hash1" }] }),
        );

        assert_eq!(
            to_process,
            json!({ "secondlib": [{ "file": "index.ts", "hash": "hash2" }] })
        );
        assert_eq!(
            cached,
            json!({ "mylib": { "index.ts": { "file": "index.ts", "hash": "hash1" } } })
        );
    }

    #[test]
    fn processes_changed_and_added_files_and_forgets_deleted_ones() {
        let (to_process, cached) = extract(
            json!({ "mylib": [
                { "file": "index1.ts", "hash": "hash1" },
                { "file": "index2.ts", "hash": "hash2b" },
                { "file": "index4.ts", "hash": "hash4" }
            ] }),
            json!({ "mylib": [
                { "file": "index1.ts", "hash": "hash1" },
                { "file": "index2.ts", "hash": "hash2" },
                { "file": "index3.ts", "hash": "hash3" }
            ] }),
        );

        assert_eq!(
            to_process,
            json!({ "mylib": [
                { "file": "index2.ts", "hash": "hash2b" },
                { "file": "index4.ts", "hash": "hash4" }
            ] })
        );
        assert_eq!(
            cached,
            json!({ "mylib": { "index1.ts": { "file": "index1.ts", "hash": "hash1" } } })
        );
    }

    #[test]
    fn splits_non_project_files_by_hash() {
        let file_map = serde_json::from_value(json!({
            "nonProjectFiles": [
                { "file": "same.json", "hash": "1" },
                { "file": "changed.json", "hash": "2b" }
            ],
            "projectFileMap": {}
        }))
        .unwrap();
        let mut cache = cache_with(json!({}));
        cache.file_map.non_project_files = serde_json::from_value(json!([
            { "file": "same.json", "hash": "1" },
            { "file": "changed.json", "hash": "2" }
        ]))
        .unwrap();

        let (files_to_process, cached) = extract_cached_file_data(&file_map, &cache);

        assert_eq!(
            serde_json::to_value(files_to_process.non_project_files).unwrap(),
            json!([{ "file": "changed.json", "hash": "2b" }])
        );
        assert_eq!(
            cached.non_project_files.keys().collect::<Vec<_>>(),
            ["same.json"]
        );
    }
}
