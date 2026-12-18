//! A built graph's source maps and JSON, kept in Rust. The graph and source
//! maps are serialized once, on a background thread, for the graph cache and
//! daemon clients; the source maps become JS only for a caller that reads them.

use std::fs;
use std::hash::{BuildHasher, RandomState};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;

use super::cache::{FileMapCache, write_file_map_cache};
use crate::profiler;
use crate::project_graph::ProjectGraph;
use crate::project_graph::configuration::source_maps::ConfigurationSourceMaps;

pub type NativeGraphOutput = Arc<GraphOutput>;

pub struct GraphOutput {
    source_maps: Arc<ConfigurationSourceMaps>,
    serializing: Mutex<Option<JoinHandle<std::result::Result<SerializedGraph, String>>>>,
    serialized: OnceLock<std::result::Result<SerializedGraph, String>>,
}

pub struct SerializedGraph {
    pub project_graph: String,
    pub source_maps: String,
}

impl GraphOutput {
    pub fn new(graph: Arc<ProjectGraph>, source_maps: Arc<ConfigurationSourceMaps>) -> Self {
        let maps = Arc::clone(&source_maps);
        let output = Self {
            source_maps,
            serializing: Mutex::new(None),
            serialized: OnceLock::new(),
        };
        match std::thread::Builder::new()
            .name("nx-graph-json".into())
            .spawn(move || serialize(&graph, &maps))
        {
            Ok(handle) => *output.serializing.lock().unwrap() = Some(handle),
            Err(e) => {
                let _ = output.serialized.set(Err(e.to_string()));
            }
        }
        output
    }

    pub fn source_maps(&self) -> &Arc<ConfigurationSourceMaps> {
        &self.source_maps
    }

    pub fn serialized(&self) -> Result<&SerializedGraph, String> {
        self.serialized
            .get_or_init(|| {
                let handle = self.serializing.lock().unwrap().take();
                match handle.map(JoinHandle::join) {
                    Some(Ok(serialized)) => serialized,
                    Some(Err(_)) => Err("Serializing the project graph panicked".into()),
                    None => Err("The project graph was not serialized".into()),
                }
            })
            .as_ref()
            .map_err(Clone::clone)
    }
}

fn serialize(
    graph: &ProjectGraph,
    source_maps: &ConfigurationSourceMaps,
) -> std::result::Result<SerializedGraph, String> {
    let span = profiler::start();
    let serialized = SerializedGraph {
        project_graph: serde_json::to_string(graph).map_err(|e| e.to_string())?,
        source_maps: serde_json::to_string(source_maps).map_err(|e| e.to_string())?,
    };
    profiler::record("projectGraph::serialize", span);
    Ok(serialized)
}

pub struct GraphCachePaths {
    pub project_graph: String,
    pub source_maps: String,
    pub file_map: String,
}

/// Writes the graph cache files from the serialized graph. The file map is
/// written only when a cache is given.
pub fn write_graph_cache(
    output: &GraphOutput,
    file_map_cache: Option<&FileMapCache>,
    paths: &GraphCachePaths,
    computed_at: i64,
) -> anyhow::Result<()> {
    let span = profiler::start();
    let serialized = output.serialized().map_err(anyhow::Error::msg)?;
    // `{ ...projectGraph, errors: [], computedAt }`, as the TS writer has it.
    let graph = serialized
        .project_graph
        .strip_suffix('}')
        .ok_or_else(|| anyhow::anyhow!("The project graph is not a JSON object"))?;
    let tail = format!(",\"errors\":[],\"computedAt\":{computed_at}}}");
    write_atomically(
        Path::new(&paths.project_graph),
        &[graph.as_bytes(), tail.as_bytes()],
    )?;
    write_atomically(
        Path::new(&paths.source_maps),
        &[serialized.source_maps.as_bytes()],
    )?;
    if let Some(cache) = file_map_cache {
        let path = Path::new(&paths.file_map);
        let tmp = tmp_path(path);
        write_file_map_cache(cache, &tmp)
            .and_then(|()| fs::rename(&tmp, path).map_err(Into::into))
            .inspect_err(|_| {
                let _ = fs::remove_file(&tmp);
            })?;
    }
    profiler::record("projectGraph::writeCache", span);
    Ok(())
}

/// Writes beside `path` and renames over it, so a reader never sees half a file.
fn write_atomically(path: &Path, parts: &[&[u8]]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = tmp_path(path);
    let written = (|| {
        let mut writer = BufWriter::new(fs::File::create_new(&tmp)?);
        for part in parts {
            writer.write_all(part)?;
        }
        writer.flush()?;
        drop(writer);
        fs::rename(&tmp, path)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written
}

fn tmp_path(path: &Path) -> PathBuf {
    // Random, since containers sharing a workspace can share a pid.
    let unique = RandomState::new().hash_one(std::process::id());
    let mut name = path.as_os_str().to_owned();
    name.push(format!("~{unique:016x}"));
    PathBuf::from(name)
}
