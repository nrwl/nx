use super::below;
use super::moves::normalized;
use napi::bindgen_prelude::BigInt;
use regex::Regex;
use std::collections::HashSet;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};

/// Finished calls kept for their caller to read. Older ones read as untraced.
const MAX_FINISHED_CALLS: usize = 64;

/// The config module Vite writes, imports and deletes while it loads a config.
static VITE_TEMP: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\\/]node_modules[\\/]\.vite-temp([\\/]|$)").expect("valid"));

/// macOS's certificate stores and system preferences. Any process with an HTTPS
/// client reads them, as Nx's own does in each worker, and other programs write to
/// them all the time.
static MACOS_SYSTEM_STATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^(/private/var/db/mds|(/System|/Users/[^/]+)?/Library/(Keychains|Security|Preferences/([^/]+/)?com\.apple\.[^/]+))(/|$)",
    )
    .expect("valid")
});

/// Where Gradle and mvnd list their running daemons. A build that opens it hands
/// its work to one, whose reads are not traced when it was already running.
static BUILD_DAEMON_REGISTRY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\\/](daemon|mvnd[\\/]registry)[\\/][^\\/]+[\\/]registry\.bin(\.lock)?$")
        .expect("valid")
});

/// Normalized absolute paths, by how they were touched, without duplicates.
#[napi(object)]
#[derive(Clone, Default)]
pub struct TouchedPaths {
    pub reads: Vec<String>,
    /// Directories it listed.
    pub listings: Vec<String>,
    /// Paths it checked with `stat`, `access` or `readlink`.
    pub probes: Vec<String>,
    pub writes: Vec<String>,
}

impl TouchedPaths {
    /// Every path it could have learned something from.
    pub(super) fn seen(&self) -> impl Iterator<Item = &String> {
        self.reads.iter().chain(&self.listings).chain(&self.probes)
    }
}

/// What a worker touched for one call. The paths stay here, because there are
/// thousands and most are recorded without JavaScript looking at them.
#[napi]
#[derive(Clone)]
pub struct CallTrace {
    /// While it loaded the plugin, whose modules the call may use.
    pub(super) load: Arc<TouchedPaths>,
    /// For calls it answered before this one, with when each started.
    pub(super) earlier: Vec<(Arc<TouchedPaths>, i64)>,
    pub(super) own: Arc<TouchedPaths>,
    spawned: bool,
}

#[napi]
impl CallTrace {
    #[napi(constructor)]
    pub fn new(own: TouchedPaths, load: Option<TouchedPaths>, spawned: Option<bool>) -> Self {
        Self {
            load: Arc::new(load.unwrap_or_default()),
            earlier: Vec::new(),
            own: Arc::new(own),
            spawned: spawned.unwrap_or_default(),
        }
    }

    /// This call with what its worker read for an earlier one added, dated from when
    /// that one started, since the worker may still hold it. Add the oldest first.
    #[napi]
    pub fn with_earlier(&self, call: &CallTrace, started_ns: BigInt) -> CallTrace {
        let mut trace = self.clone();
        trace
            .earlier
            .push((Arc::clone(&call.own), started_ns.get_i64().0));
        trace.spawned |= call.spawned;
        trace
    }

    /// Whether it started a child process, whose environment reads go untraced.
    #[napi(getter)]
    pub fn spawned(&self) -> bool {
        self.spawned
    }

    #[napi(getter)]
    pub fn used_build_daemon(&self) -> bool {
        self.parts().any(|paths| {
            [&paths.reads, &paths.writes, &paths.probes]
                .into_iter()
                .flatten()
                .any(|path| BUILD_DAEMON_REGISTRY.is_match(path))
        })
    }

    /// The plugin's own cache files in `data_dir` that it touched.
    #[napi]
    pub fn plugin_caches(&self, data_dir: String) -> TouchedPaths {
        let of = |list: fn(&TouchedPaths) -> &Vec<String>| {
            let mut paths: Vec<String> = self
                .parts()
                .flat_map(list)
                .filter(|path| is_plugin_cache(path, &data_dir))
                .cloned()
                .collect();
            paths.sort_unstable();
            paths.dedup();
            paths
        };
        TouchedPaths {
            reads: of(|paths| &paths.reads),
            listings: Vec::new(),
            probes: of(|paths| &paths.probes),
            writes: of(|paths| &paths.writes),
        }
    }

    /// Everything it touched, in the order it was logged.
    #[napi]
    pub fn paths(&self) -> TouchedPaths {
        let of = |list: fn(&TouchedPaths) -> &Vec<String>| {
            let mut seen = HashSet::new();
            self.parts()
                .flat_map(list)
                .filter(|path| seen.insert(*path))
                .cloned()
                .collect()
        };
        TouchedPaths {
            reads: of(|paths| &paths.reads),
            listings: of(|paths| &paths.listings),
            probes: of(|paths| &paths.probes),
            writes: of(|paths| &paths.writes),
        }
    }
}

impl CallTrace {
    pub(super) fn parts(&self) -> impl Iterator<Item = &TouchedPaths> {
        std::iter::once(&*self.load)
            .chain(self.earlier.iter().map(|(paths, _)| &**paths))
            .chain(std::iter::once(&*self.own))
    }
}

/// Whether `path` is one a plugin keeps in Nx's data directory. The workspace
/// context's file index there is kept by Nx.
pub(super) fn is_plugin_cache(path: &str, data_dir: &str) -> bool {
    below(path, data_dir).is_some() && !is_workspace_index(path, data_dir)
}

pub(super) fn is_workspace_index(path: &str, data_dir: &str) -> bool {
    let name = Path::new(path).file_name().and_then(|name| name.to_str());
    name.is_some_and(|name| name.starts_with("nx_files")) && below(path, data_dir).is_some()
}

/// Paths in the order they were first logged.
#[derive(Default)]
struct Paths {
    seen: hashbrown::HashSet<String>,
    order: Vec<String>,
}

impl Paths {
    fn add(&mut self, path: &str) {
        if !self.seen.contains(path) {
            self.seen.insert(path.to_string());
            self.order.push(path.to_string());
        }
    }
}

impl Paths {
    fn without(&self, excluded: &Paths) -> Vec<String> {
        let mut paths = self.order.clone();
        paths.retain(|path| !excluded.seen.contains(path));
        paths
    }
}

#[derive(Default)]
struct Span {
    reads: Paths,
    listings: Paths,
    probes: Paths,
    writes: Paths,
    /// What a tool that reported its inputs wrote for the plugin to read back.
    outputs: Paths,
    spawned: bool,
    saw_worker_script: bool,
    distrusted: bool,
}

impl Span {
    fn touched(&self) -> Arc<TouchedPaths> {
        Arc::new(TouchedPaths {
            reads: self.reads.without(&self.outputs),
            listings: self.listings.without(&self.outputs),
            probes: self.probes.without(&self.outputs),
            writes: self.writes.without(&self.outputs),
        })
    }
}

/// A worker's read log, parsed off this thread as it grows. It stays readable once
/// it is removed.
#[napi]
pub struct ReadLog {
    parser: Arc<Mutex<Parser>>,
}

#[napi]
impl ReadLog {
    #[napi(constructor)]
    pub fn new(
        path: String,
        worker_script: String,
        ignored_dirs: Vec<String>,
    ) -> anyhow::Result<Self> {
        let parser = Parser::new(File::open(path)?, worker_script, ignored_dirs);
        Ok(Self {
            parser: Arc::new(Mutex::new(parser)),
        })
    }

    /// What the worker touched while loading the plugin, up to the first call. Read
    /// it once the load has answered, so everything that shaped the answer is
    /// already in the log.
    #[napi]
    pub async fn load(&self) -> napi::Result<ReadTrace> {
        self.read(|parser| parser.trace_of(None)).await
    }

    /// What the worker touched while loading the plugin and during the call, whose
    /// trace is then gone.
    #[napi]
    pub async fn take_call(&self, id: String) -> napi::Result<ReadTrace> {
        self.read(move |parser| {
            let position = parser.finished.iter().position(|(known, _)| *known == id)?;
            let (_, call) = parser.finished.remove(position);
            parser.trace_of(Some(call))
        })
        .await
    }
}

impl ReadLog {
    async fn read(
        &self,
        take: impl FnOnce(&mut Parser) -> Option<CallTrace> + Send + 'static,
    ) -> napi::Result<ReadTrace> {
        let parser = Arc::clone(&self.parser);
        let read = move || {
            let mut parser = parser.lock().unwrap_or_else(PoisonError::into_inner);
            let trace = parser.advance().ok().and_then(|()| take(&mut parser));
            ReadTrace {
                trace,
                distrusted: std::mem::take(&mut parser.distrusted),
            }
        };
        tokio::task::spawn_blocking(read)
            .await
            .map_err(|e| napi::Error::from_reason(e.to_string()))
    }
}

#[napi]
pub struct ReadTrace {
    trace: Option<CallTrace>,
    distrusted: Vec<String>,
}

#[napi]
impl ReadTrace {
    /// `null` when it may be incomplete.
    #[napi(getter)]
    pub fn trace(&self) -> Option<CallTrace> {
        self.trace.clone()
    }

    /// Why traces were found incomplete since the last read.
    #[napi(getter)]
    pub fn distrusted(&self) -> Vec<String> {
        self.distrusted.clone()
    }
}

/// The worker appends to its log for its whole life, so each read parses only the
/// complete lines added since the last.
struct Parser {
    log: File,
    /// The worker's entry script. Its absence means tracing never started.
    worker_script: String,
    /// Directories that change for reasons unrelated to what a plugin computes.
    ignored_dirs: Vec<String>,
    offset: u64,
    load: Span,
    /// `load` as traces hold it, until more is added.
    shared_load: Option<Arc<TouchedPaths>>,
    load_done: bool,
    active: Vec<(String, Span)>,
    finished: Vec<(String, Span)>,
    distrusted: Vec<String>,
}

impl Parser {
    fn new(log: File, worker_script: String, ignored_dirs: Vec<String>) -> Self {
        Self {
            log,
            worker_script,
            ignored_dirs,
            offset: 0,
            load: Span::default(),
            shared_load: None,
            load_done: false,
            active: Vec::new(),
            finished: Vec::new(),
            distrusted: Vec::new(),
        }
    }

    fn advance(&mut self) -> std::io::Result<()> {
        self.log.seek(SeekFrom::Start(self.offset))?;
        let mut added = Vec::new();
        self.log.read_to_end(&mut added)?;
        // A line still being written is left for the next read.
        let Some(end) = added.iter().rposition(|byte| *byte == b'\n') else {
            return Ok(());
        };
        self.offset += end as u64 + 1;
        for line in added[..end].split(|byte| *byte == b'\n') {
            match std::str::from_utf8(line) {
                Ok(line) => self.parse(line),
                // It would be fingerprinted under the wrong name.
                Err(_) => self.distrust("a logged path is not valid UTF-8".to_string()),
            }
        }
        Ok(())
    }

    /// The load plus `call`, or the load alone.
    fn trace_of(&mut self, call: Option<Span>) -> Option<CallTrace> {
        let call = call.unwrap_or_default();
        if self.load.distrusted
            || call.distrusted
            || !(self.load.saw_worker_script || call.saw_worker_script)
        {
            return None;
        }
        let load = self.shared_load.get_or_insert_with(|| self.load.touched());
        Some(CallTrace {
            load: Arc::clone(load),
            earlier: Vec::new(),
            own: call.touched(),
            spawned: self.load.spawned || call.spawned,
        })
    }

    /// Runs `add` on the load, or on every call open now: what the line being parsed
    /// belongs to.
    fn each_open(&mut self, add: impl Fn(&mut Span)) {
        if self.load_done {
            self.active.iter_mut().for_each(|(_, span)| add(span));
        } else {
            self.shared_load = None;
            add(&mut self.load);
        }
    }

    fn is_open(&self) -> bool {
        !self.load_done || !self.active.is_empty()
    }

    fn distrust(&mut self, reason: String) {
        if self.is_open() {
            self.distrusted.push(reason);
            self.each_open(|span| span.distrusted = true);
        }
    }

    fn parse(&mut self, line: &str) {
        if line.is_empty() || line.starts_with("!calls: ") {
            return;
        }
        if let Some(id) = line.strip_prefix("!begin ") {
            // Reads before any call marker are the worker loading the plugin.
            self.load_done = true;
            // A createNodes replay and the hook it runs for share an id, one after
            // the other.
            let again = self.finished.iter().position(|(known, _)| known == id);
            let span = again.map_or_else(Span::default, |i| self.finished.remove(i).1);
            self.active.push((id.to_string(), span));
            return;
        }
        if let Some(id) = line.strip_prefix("!end ") {
            if let Some(i) = self.active.iter().position(|(known, _)| known == id) {
                self.finished.push(self.active.remove(i));
                if self.finished.len() > MAX_FINISHED_CALLS {
                    self.finished.remove(0);
                }
            }
            return;
        }
        if !self.is_open() {
            return;
        }
        if let Some(reason) = line.strip_prefix("!untraced ") {
            return self.distrust(reason.to_string());
        }
        if line.starts_with("!exec ") {
            return self.each_open(|span| span.spawned = true);
        }
        let (kind, raw) = ["!list ", "!probe ", "!write ", "!failed ", "!output "]
            .into_iter()
            .find_map(|kind| Some((kind, line.strip_prefix(kind)?)))
            .unwrap_or(("", line));
        let Some(left) = parents_left_by_dot_dot(raw) else {
            return self.distrust(format!("{line} steps out of a symlink with .."));
        };
        for parent in &left.parents {
            self.record(parent, |span| &mut span.probes);
        }
        // It failed at the missing directory, so nothing past there was reached.
        if left.missing {
            return;
        }
        let path = resolved(raw);
        match kind {
            "!list " => self.record(&path, |span| &mut span.listings),
            "!probe " => self.record(&path, |span| &mut span.probes),
            "!write " => self.record(&path, |span| &mut span.writes),
            "!output " => self.each_open(|span| span.outputs.add(&path)),
            "!failed " => {
                if !self.is_noise(&path) {
                    self.distrust(format!(
                        "an open of {path} failed for a reason no fingerprint covers"
                    ));
                }
            }
            _ => {
                if same_path(&path, &self.worker_script) {
                    self.each_open(|span| span.saw_worker_script = true);
                }
                self.record(&path, |span| &mut span.reads);
            }
        }
    }

    fn record(&mut self, path: &str, of: impl Fn(&mut Span) -> &mut Paths) {
        if !self.is_noise(path) {
            self.each_open(|span| of(span).add(path));
        }
    }

    /// Whether the path changes for reasons unrelated to what a plugin computes.
    fn is_noise(&self, path: &str) -> bool {
        self.ignored_dirs
            .iter()
            .any(|dir| below(path, dir).is_some())
            || VITE_TEMP.is_match(path)
            || (cfg!(target_os = "macos") && MACOS_SYSTEM_STATE.is_match(path))
    }
}

fn same_path(a: &str, b: &str) -> bool {
    below(a, b) == Some("")
}

/// The logged path resolved, which nearly always it is already.
fn resolved(path: &str) -> String {
    let is_resolved = cfg!(unix)
        && path.starts_with('/')
        && !path.ends_with('/')
        && !path.contains("//")
        && !path.contains("/.");
    if is_resolved {
        return path.to_string();
    }
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.into());
    normalized(&absolute).to_string_lossy().into_owned()
}

#[derive(Default)]
struct Left {
    parents: Vec<String>,
    missing: bool,
}

/// The directories `raw` steps out of with each `name/..`, up to the first missing
/// one, where the kernel stops too. The kernel steps out of where `name` leads,
/// which is the same directory only while `name` is not a symlink, so those
/// directories are probed. `None` when one is neither a real directory nor missing.
/// Windows resolves `..` without looking at the disk.
fn parents_left_by_dot_dot(raw: &str) -> Option<Left> {
    let mut left = Left::default();
    if cfg!(windows) || !raw.starts_with('/') || !raw.contains("/..") {
        return Some(left);
    }
    for (at, _) in raw.match_indices("/..") {
        if !matches!(raw.as_bytes().get(at + 3), None | Some(b'/')) {
            continue;
        }
        let parent = normalized(Path::new(if at == 0 { "/" } else { &raw[..at] }));
        let found = std::fs::symlink_metadata(&parent);
        if found.as_ref().is_ok_and(|found| !found.is_dir()) {
            return None;
        }
        left.parents.push(parent.to_string_lossy().into_owned());
        if found.is_err() {
            left.missing = true;
            break;
        }
    }
    Some(left)
}
