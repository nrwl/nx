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
