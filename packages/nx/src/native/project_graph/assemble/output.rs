//! A built graph's source maps and JSON, kept in Rust. The graph and source
//! maps are serialized once, on a background thread, for the graph cache and
//! daemon clients; the source maps become JS only for a caller that reads them.

use napi::bindgen_prelude::*;
use std::fs;
use std::hash::{BuildHasher, RandomState};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;

use super::cache::{FileMapCache, write_file_map_cache};
use super::napi::Shared;
use crate::native::ipc::js::Js;
use crate::native::profiler;
use crate::native::project_graph::ProjectGraph;
use crate::native::project_graph::configuration::source_maps::ConfigurationSourceMaps;

pub type NativeGraphOutput = Arc<GraphOutput>;

pub struct GraphOutput {
    source_maps: Arc<ConfigurationSourceMaps>,
    serializing: Mutex<Option<JoinHandle<std::result::Result<SerializedGraph, String>>>>,
    serialized: OnceLock<std::result::Result<SerializedGraph, String>>,
}

struct SerializedGraph {
    project_graph: String,
    source_maps: String,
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

    fn serialized(&self) -> Result<&SerializedGraph> {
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
            .map_err(|reason| Error::from_reason(reason.clone()))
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

fn to_error(e: impl std::fmt::Display) -> Error {
    Error::from_reason(e.to_string())
}

#[napi(
    ts_return_type = "import('../project-graph/utils/project-configuration/source-maps').ConfigurationSourceMaps"
)]
pub fn read_native_source_maps(
    #[napi(ts_arg_type = "ExternalObject<NativeGraphOutput>")] output: &External<NativeGraphOutput>,
) -> Js<Shared<ConfigurationSourceMaps>> {
    Js(Shared(Arc::clone(&output.source_maps)))
}

#[napi(object, object_from_js = false)]
pub struct NativeSerializedGraph {
    pub project_graph: String,
    pub source_maps: String,
}

/// The graph and source maps as `JSON.stringify` would write them.
#[napi]
pub fn serialize_native_graph(
    #[napi(ts_arg_type = "ExternalObject<NativeGraphOutput>")] output: &External<NativeGraphOutput>,
) -> Result<NativeSerializedGraph> {
    let serialized = output.serialized()?;
    Ok(NativeSerializedGraph {
        project_graph: serialized.project_graph.clone(),
        source_maps: serialized.source_maps.clone(),
    })
}

#[napi(object)]
pub struct NativeGraphCachePaths {
    pub project_graph: String,
    pub source_maps: String,
    pub file_map: String,
}

pub struct WriteGraphCache {
    output: NativeGraphOutput,
    file_map_cache: Option<Arc<FileMapCache>>,
    paths: NativeGraphCachePaths,
    computed_at: i64,
}

impl Task for WriteGraphCache {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> Result<()> {
        let span = profiler::start();
        let serialized = self.output.serialized()?;
        // `{ ...projectGraph, errors: [], computedAt }`, as the TS writer has it.
        let graph = serialized
            .project_graph
            .strip_suffix('}')
            .ok_or_else(|| Error::from_reason("The project graph is not a JSON object"))?;
        let tail = format!(",\"errors\":[],\"computedAt\":{}}}", self.computed_at);
        write_atomically(
            Path::new(&self.paths.project_graph),
            &[graph.as_bytes(), tail.as_bytes()],
        )
        .map_err(to_error)?;
        write_atomically(
            Path::new(&self.paths.source_maps),
            &[serialized.source_maps.as_bytes()],
        )
        .map_err(to_error)?;
        if let Some(cache) = &self.file_map_cache {
            let path = Path::new(&self.paths.file_map);
            let tmp = tmp_path(path);
            write_file_map_cache(cache, &tmp)
                .and_then(|()| fs::rename(&tmp, path).map_err(Into::into))
                .inspect_err(|_| {
                    let _ = fs::remove_file(&tmp);
                })
                .map_err(to_error)?;
        }
        profiler::record("projectGraph::writeCache", span);
        Ok(())
    }

    fn resolve(&mut self, _env: Env, _output: ()) -> Result<()> {
        Ok(())
    }
}

/// Writes the graph cache files from the serialized graph, off the JS
/// thread. The file map is written only when a cache is given.
#[napi(ts_return_type = "Promise<void>")]
pub fn write_native_graph_cache(
    #[napi(ts_arg_type = "ExternalObject<NativeGraphOutput>")] output: &External<NativeGraphOutput>,
    #[napi(ts_arg_type = "ExternalObject<NativeFileMapCache> | null")] file_map_cache: Option<
        &External<Arc<FileMapCache>>,
    >,
    paths: NativeGraphCachePaths,
    computed_at: i64,
) -> AsyncTask<WriteGraphCache> {
    AsyncTask::new(WriteGraphCache {
        output: Arc::clone(output),
        file_map_cache: file_map_cache.map(|cache| Arc::clone(cache)),
        paths,
        computed_at,
    })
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
