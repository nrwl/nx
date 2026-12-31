use super::busy_dirs::stamp;
use super::read_log::CallTrace;
use super::snapshot::{Snapshot, Step, Touched, changed_since};
use super::{below, parent};
use crate::native::hasher::hash_file_path;
use crate::native::utils::path_stat::see;
use crossbeam_channel::{Receiver, Sender, unbounded};
use napi::bindgen_prelude::BigInt;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{MAIN_SEPARATOR_STR, Path};
use std::sync::{Condvar, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

/// Workers need the same disk and cores, so recording takes few of them until
/// something waits for it.
const THREADS: usize = 2;
/// How long to wait for more calls to record with the ones at hand, after the last
/// one and in all. Plugins load and answer in bursts, and touch mostly the same
/// paths.
const LULL: Duration = Duration::from_millis(40);
const MAX_WAIT: Duration = Duration::from_millis(200);

/// The directories that decide how a path is stored and checked.
#[napi(object)]
#[derive(Clone, PartialEq)]
pub struct RecordingDirs {
    pub workspace_root: String,
    pub home: String,
    /// Nx's data directory for the workspace, whose listings and plugin caches are
    /// no inputs.
    pub data_dir: String,
    /// As `startStamp` takes them.
    pub stamp_dir: String,
    pub busy_dirs: Vec<String>,
}

/// How to record a call.
#[napi(object)]
pub struct RecordingOptions {
    pub started_ns: BigInt,
    /// When the worker started loading the plugin. Paths it touched then date from
    /// it, since the result may come from what it kept of them.
    pub load_started_ns: Option<BigInt>,
    /// The record of the entry whose paths this call's result rests on too.
    pub carried: Option<String>,
    /// The files the call was asked to process, with the hash Nx gave each. Those it
    /// read are stored with the result as `processed` instead of recorded as inputs.
    pub to_process: Option<HashedFiles>,
}

#[napi(object)]
pub struct HashedFiles {
    /// The directory `files` are relative to.
    pub root: String,
    pub files: Vec<String>,
    pub hashes: Vec<String>,
    /// The JSON `[file, hash]` pairs of earlier calls that the result rests on too.
    pub carried: String,
    /// An instant before Nx hashed them. One that has not changed since has its hash.
    pub hashed_since_ns: BigInt,
}

/// What a result depended on, or why that cannot be told.
#[derive(Default)]
pub struct RecordedPaths {
    refused: Option<String>,
    /// `[file, hash]` of each file processed, when the call was given any to process.
    processed: Option<String>,
    /// JSON arrays sorted by path: `[path, fingerprint]` of each file, in terms that
    /// hold in any checkout, `[directory, fingerprint]` of each listing and
    /// `[path, kind]` of each path checked.
    inputs: String,
    listings: String,
    probes: String,
    /// The stat each input had here, in the same order.
    stats: String,
}

impl RecordedPaths {
    fn refuse(reason: String) -> Self {
        Self {
            refused: Some(reason),
            ..Default::default()
        }
    }

    /// Why the result cannot be stored.
    pub fn refused(&self) -> Option<&str> {
        self.refused.as_deref()
    }

    /// `result`, JSON of the form `{"result":{…}}`, with the files processed added to
    /// the inner object.
    pub fn with_processed(&self, result: String) -> anyhow::Result<String> {
        let Some(processed) = &self.processed else {
            return Ok(result);
        };
        let open = result
            .strip_suffix("}}")
            .ok_or_else(|| anyhow::anyhow!("the result is not an object"))?;
        Ok(format!(r#"{open},"processed":{processed}}}}}"#))
    }

    /// The record that holds in any checkout, with the fields of the JSON object
    /// `extra`.
    pub fn record(&self, extra: &str) -> String {
        let fields = extra.trim().strip_prefix('{').unwrap_or("}");
        let comma = if fields.trim_start() == "}" { "" } else { "," };
        format!(
            r#"{{"inputs":{},"listings":{},"probes":{}{comma}{fields}"#,
            self.inputs, self.listings, self.probes
        )
    }

    pub fn stats(&self) -> &str {
        &self.stats
    }
}

#[derive(Deserialize)]
struct Carried {
    inputs: Vec<(String, String)>,
    listings: Vec<(String, String)>,
    probes: Vec<(String, String)>,
}

struct Call {
    trace: CallTrace,
    started: i64,
    load_started: Option<i64>,
    carried: Carried,
    to_process: Option<ToProcess>,
}

struct ToProcess {
    /// Each file and its hash, by its path.
    by_path: HashMap<String, (String, String)>,
    carried: Vec<(String, String)>,
    hashed_since: i64,
}

enum Message {
    Record {
        call: Box<Call>,
        dirs: RecordingDirs,
        answer: oneshot::Sender<RecordedPaths>,
    },
    Hurry(bool),
}

/// How many calls are being recorded and stored.
static IN_FLIGHT: Mutex<usize> = Mutex::new(0);
static LANDED: Condvar = Condvar::new();

/// Counts a call until its result is stored or cannot be.
pub struct InFlight(());

impl InFlight {
    fn new() -> Self {
        *IN_FLIGHT.lock().unwrap_or_else(PoisonError::into_inner) += 1;
        Self(())
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        *IN_FLIGHT.lock().unwrap_or_else(PoisonError::into_inner) -= 1;
        LANDED.notify_all();
    }
}

/// Fingerprints what a call that has ended touched, on another thread.
pub fn record_call(
    trace: &CallTrace,
    options: RecordingOptions,
    dirs: RecordingDirs,
) -> anyhow::Result<(InFlight, oneshot::Receiver<RecordedPaths>)> {
    let (answer, recorded) = oneshot::channel();
    let call = Box::new(Call::new(trace.clone(), options, &dirs)?);
    let in_flight = InFlight::new();
    send(Message::Record { call, dirs, answer })?;
    Ok((in_flight, recorded))
}

/// Blocks until every result handed over is stored, for a process about to exit.
#[napi]
pub fn finish_recordings() -> napi::Result<()> {
    let mut in_flight = IN_FLIGHT.lock().unwrap_or_else(PoisonError::into_inner);
    if *in_flight > 0 {
        send(Message::Hurry(true))?;
    }
    while *in_flight > 0 {
        in_flight = LANDED
            .wait(in_flight)
            .unwrap_or_else(PoisonError::into_inner);
    }
    Ok(())
}

/// Notes that something started or stopped waiting for a recording. While anything
/// does, none waits for more calls.
#[napi]
pub fn hurry_recordings(hurry: bool) -> napi::Result<()> {
    Ok(send(Message::Hurry(hurry))?)
}

fn send(message: Message) -> anyhow::Result<()> {
    static RECORDER: OnceLock<Sender<Message>> = OnceLock::new();
    if RECORDER.get().is_none() {
        let (sender, messages) = unbounded();
        // One that loses the race to be kept stops as its channel closes.
        std::thread::Builder::new()
            .name("nx-plugin-recorder".into())
            .spawn(move || record_all(&messages))?;
        let _ = RECORDER.set(sender);
    }
    RECORDER
        .get()
        .expect("just set")
        .send(message)
        .map_err(|_| anyhow::anyhow!("the plugin recorder stopped"))
}

fn record_all(messages: &Receiver<Message>) {
    let Ok(pool) = rayon::ThreadPoolBuilder::new().num_threads(THREADS).build() else {
        return;
    };
    let mut next = None;
    // How many waits are under way.
    let mut waits = 0usize;
    while let Some(message) = next.take().or_else(|| messages.recv().ok()) {
        let (call, dirs, answer) = match message {
            Message::Record { call, dirs, answer } => (call, dirs, answer),
            Message::Hurry(hurry) => {
                waits = count_wait(waits, hurry);
                continue;
            }
        };
        let (mut calls, mut answers) = (vec![*call], vec![answer]);
        let give_up = Instant::now() + MAX_WAIT;
        loop {
            let wait = if waits > 0 { Duration::ZERO } else { LULL };
            match messages.recv_deadline(give_up.min(Instant::now() + wait)) {
                Ok(Message::Record {
                    call,
                    dirs: same,
                    answer,
                }) if same == dirs => {
                    calls.push(*call);
                    answers.push(answer);
                }
                Ok(Message::Hurry(hurry)) => waits = count_wait(waits, hurry),
                Ok(other) => {
                    next = Some(other);
                    break;
                }
                Err(_) => break,
            }
        }
        let record = || record(&calls, &dirs, |_| {});
        let recorded = if waits > 0 {
            record()
        } else {
            pool.install(record)
        };
        for (recorded, answer) in recorded.into_iter().zip(answers) {
            // A caller that stopped waiting needs no answer.
            let _ = answer.send(recorded);
        }
    }
}

fn count_wait(waits: usize, started: bool) -> usize {
    if started {
        waits + 1
    } else {
        waits.saturating_sub(1)
    }
}

impl Call {
    fn new(
        trace: CallTrace,
        options: RecordingOptions,
        dirs: &RecordingDirs,
    ) -> anyhow::Result<Self> {
        let started = options.started_ns.get_i64().0;
        let mut carried = match options.carried {
            Some(record) => serde_json::from_str(&record)?,
            None => Carried {
                inputs: Vec::new(),
                listings: Vec::new(),
                probes: Vec::new(),
            },
        };
        for (path, _) in [
            &mut carried.inputs,
            &mut carried.listings,
            &mut carried.probes,
        ]
        .into_iter()
        .flatten()
        {
            *path = from_stored(path, dirs);
        }
        let to_process = match options.to_process {
            Some(files) => Some(ToProcess {
                carried: serde_json::from_str(&files.carried)?,
                hashed_since: files.hashed_since_ns.get_i64().0,
                by_path: files
                    .files
                    .into_iter()
                    .zip(files.hashes)
                    .map(|(file, hash)| {
                        let below_root = file.replace('/', MAIN_SEPARATOR_STR);
                        let path = format!("{}{MAIN_SEPARATOR_STR}{below_root}", files.root);
                        (path, (file, hash))
                    })
                    .collect(),
            }),
            None => None,
        };
        Ok(Self {
            trace,
            started,
            load_started: options.load_started_ns.map(|load| load.get_i64().0),
            carried,
            to_process,
        })
    }

    fn started_of<'a>(&'a self) -> impl Fn(&str) -> i64 + 'a {
        let mut earlier: HashMap<&str, i64> = HashMap::new();
        let loaded = std::iter::once((&self.trace.load, self.load_started.unwrap_or_default()));
        let calls = self.trace.earlier.iter();
        for (paths, started) in loaded.chain(calls.map(|(paths, started)| (paths, *started))) {
            for path in paths.seen() {
                earlier.entry(path).or_insert(started);
            }
        }
        move |path| earlier.get(path).copied().unwrap_or(self.started)
    }

    /// Files it read, except the ones it was asked to process.
    /// Leaves out Nx's data directory. Plugin caches there are checked apart, and
    /// the file index changes with every file, whichever ones the plugin asked for.
    fn reads<'a>(&'a self, dirs: &'a RecordingDirs) -> impl Iterator<Item = &'a str> {
        self.trace
            .parts()
            .flat_map(|paths| &paths.reads)
            .filter(|path| {
                below(path, &dirs.data_dir).is_none()
                    && !self
                        .to_process
                        .as_ref()
                        .is_some_and(|files| files.by_path.contains_key(*path))
            })
            .chain(self.carried.inputs.iter().map(|(path, _)| path))
            .map(String::as_str)
    }

    fn listings<'a>(&'a self, dirs: &'a RecordingDirs) -> impl Iterator<Item = &'a str> {
        self.trace
            .parts()
            .flat_map(|paths| &paths.listings)
            // Plugin caches list their own directory as they rewrite it.
            .filter(|dir| below(dir, &dirs.data_dir).is_none())
            .chain(self.carried.listings.iter().map(|(dir, _)| dir))
            .map(String::as_str)
    }

    fn probes<'a>(&'a self, dirs: &'a RecordingDirs) -> impl Iterator<Item = &'a str> {
        self.trace
            .parts()
            .flat_map(|paths| &paths.probes)
            .filter(|path| below(path, &dirs.data_dir).is_none())
            .chain(self.carried.probes.iter().map(|(path, _)| path))
            .map(String::as_str)
    }

    /// The files it processed, or `Err` with one that no longer has the hash Nx gave
    /// it, so the result may not match the key it would be stored under.
    fn processed(&self, snapshot: &mut Snapshot) -> Result<Option<String>, &str> {
        let Some(files) = &self.to_process else {
            return Ok(None);
        };
        let read: HashSet<&String> = self.trace.parts().flat_map(|paths| &paths.reads).collect();
        let read: Vec<(&str, &(String, String), bool)> = Vec::from_iter(read)
            .into_par_iter()
            .filter_map(|path| {
                let file = files.by_path.get(path)?;
                let settled = see(Path::new(path), false).is_some_and(|seen| {
                    !seen.is_symlink && seen.ctime.is_some_and(|at| at < files.hashed_since)
                });
                Some((path.as_str(), file, settled))
            })
            .collect();
        let carried = files.carried.iter();
        let processed: BTreeMap<&String, &String> = carried
            .map(|(file, hash)| (file, hash))
            .chain(read.iter().map(|(_, (file, hash), _)| (file, hash)))
            .collect();
        let processed = to_json(&Vec::from_iter(processed));
        let unsettled: Vec<_> = read
            .into_iter()
            .filter(|(path, _, settled)| {
                !settled
                    || parent(path).is_some_and(|dir| snapshot.moved_since(dir, files.hashed_since))
            })
            .collect();
        match unsettled
            .into_par_iter()
            .find_any(|(path, (_, hash), _)| hash_file_path(path).as_ref() != Some(hash))
        {
            Some((path, _, _)) => Err(path),
            None => Ok(Some(processed)),
        }
    }
}

fn record(calls: &[Call], dirs: &RecordingDirs, before: impl Fn(Step)) -> Vec<RecordedPaths> {
    let reads: HashSet<&str> = calls.iter().flat_map(|call| call.reads(dirs)).collect();
    let probes: HashSet<&str> = calls.iter().flat_map(|call| call.probes(dirs)).collect();
    let touched = Touched {
        files: reads.union(&probes).copied().collect(),
        reads,
        dirs: calls.iter().flat_map(|call| call.listings(dirs)).collect(),
        probes: probes.into_iter().collect(),
    };
    let refresh = || {
        stamp(&dirs.stamp_dir, &dirs.busy_dirs);
    };
    let mut snapshot = Snapshot::take(touched, &dirs.busy_dirs, refresh, before);
    calls
        .iter()
        .map(|call| fingerprint(call, dirs, &mut snapshot).unwrap_or_else(RecordedPaths::refuse))
        .collect()
}

/// `Err` says why the result cannot be stored.
fn fingerprint(
    call: &Call,
    dirs: &RecordingDirs,
    snapshot: &mut Snapshot,
) -> Result<RecordedPaths, String> {
    let changed = |path: &str| format!("{path} changed while it ran");
    if call.load_started.is_none() && call.trace.load.seen().next().is_some() {
        return Err("the worker's load has no start time to check its reads against".to_string());
    }
    let processed = call
        .processed(snapshot)
        .map_err(|path| format!("{path}, which it processed, changed after Nx hashed it"))?;
    let started_of = call.started_of();
    let written: HashSet<&str> = call
        .trace
        .parts()
        .flat_map(|paths| &paths.writes)
        .map(String::as_str)
        .collect();
    let probes: HashSet<&str> = call.probes(dirs).collect();
    let mut listings: HashSet<&str> = call.listings(dirs).collect();
    let mut files: HashSet<&str> = call.reads(dirs).collect();
    // The tracers log a `stat` as a probe, and it reports what an edit changes, so
    // a probed file is checked as if read.
    files.extend(probes.iter().filter(|path| {
        !written.contains(**path) && snapshot.files.get(**path).is_some_and(|f| f.seen.is_file)
    }));

    let mut inputs: HashMap<&str, (String, String)> = HashMap::with_capacity(files.len());
    for path in files {
        let started = started_of(path);
        let Some(file) = snapshot.files.get(path) else {
            // Gone because the run removed what it wrote: absent is what it left.
            if !written.contains(path) && snapshot.added_or_removed_since(path, started) {
                return Err(changed(path));
            }
            inputs.insert(path, ("-".to_string(), String::new()));
            continue;
        };
        // A tracer can log a directory open as a read, as Windows does for the open
        // behind readdir. Checking it as a listing makes one the call could not open
        // miss once it can be listed.
        if file.seen.is_dir {
            listings.insert(path);
            continue;
        }
        let Some(portable) = file.portable.clone() else {
            return Err(changed(path));
        };
        let input = (portable, file.stat.clone());
        if changed_since(&file.seen, started) || snapshot.moved_since(path, started) {
            return Err(changed(path));
        }
        inputs.insert(path, input);
    }
    if let Some(dir) = listings
        .iter()
        .find(|dir| snapshot.listing_changed_since(dir, started_of(dir)))
    {
        return Err(changed(dir));
    }
    if let Some(path) = probes.iter().find(|path| {
        !written.contains(**path) && snapshot.added_or_removed_since(path, started_of(path))
    }) {
        return Err(changed(path));
    }
    let portables = |path: &str| inputs.get(path).map(|(portable, _)| portable.clone());
    if let Some(path) = changed_carried_path(call, &listings, &probes, portables, snapshot) {
        return Err(format!(
            "{path} changed, and the call answered without reading it again"
        ));
    }

    // Stored paths sort the same in every checkout, so equal content is one entry.
    let mut inputs: Vec<(String, String, String)> = inputs
        .into_iter()
        .map(|(path, (portable, stat))| (stored(path, dirs), portable, stat))
        .collect();
    inputs.sort_unstable();
    let by_path = |paths: HashSet<&str>, found: &HashMap<&str, String>| {
        let mut parts: Vec<(String, &String)> = paths
            .into_iter()
            .map(|path| (stored(path, dirs), &found[path]))
            .collect();
        parts.sort_unstable();
        to_json(&parts)
    };
    Ok(RecordedPaths {
        refused: None,
        processed,
        listings: by_path(listings, &snapshot.listings),
        probes: by_path(probes, &snapshot.kinds),
        stats: to_json(&Vec::from_iter(inputs.iter().map(|(_, _, stat)| stat))),
        inputs: to_json(&Vec::from_iter(
            inputs.iter().map(|(path, portable, _)| (path, portable)),
        )),
    })
}

/// A path the carried entry recorded that this call did not touch and that has
/// changed since. The call may have answered from what the worker kept of the old
/// version, such as a module `require` cached.
fn changed_carried_path<'a>(
    call: &'a Call,
    listings: &HashSet<&str>,
    probes: &HashSet<&str>,
    input: impl Fn(&str) -> Option<String>,
    snapshot: &mut Snapshot,
) -> Option<&'a str> {
    let Carried {
        inputs: carried_inputs,
        listings: carried_listings,
        probes: carried_probes,
    } = &call.carried;
    if carried_inputs.is_empty() && carried_listings.is_empty() && carried_probes.is_empty() {
        return None;
    }
    let touched: HashSet<&String> = call
        .trace
        .parts()
        .flat_map(|paths| paths.seen().chain(&paths.writes))
        .collect();
    let differs = carried_inputs
        .iter()
        .filter(|(path, before)| input(path).as_ref() != Some(before))
        .chain(carried_listings.iter().filter(|(dir, before)| {
            !listings.contains(dir.as_str()) || snapshot.listings.get(dir.as_str()) != Some(before)
        }))
        .chain(carried_probes.iter().filter(|(path, before)| {
            !probes.contains(path.as_str()) || snapshot.kinds.get(path.as_str()) != Some(before)
        }))
        .map(|(path, _)| path)
        .filter(|path| !touched.contains(path))
        .collect::<Vec<_>>();
    // A worker that started after the change cannot have kept the old version.
    differs
        .into_iter()
        .find(|path| {
            call.load_started
                .is_none_or(|started| !snapshot.unchanged_since(path, started))
        })
        .map(String::as_str)
}

fn to_json(value: &impl Serialize) -> String {
    serde_json::to_string(value).expect("strings serialize")
}

/// How a path is stored: relative to the workspace, or to the home directory as
/// `~/...`, so an entry restored on another machine names the same files.
pub(crate) fn stored(path: &str, dirs: &RecordingDirs) -> String {
    match below(path, &dirs.workspace_root) {
        Some("") => ".".to_string(),
        Some(below) => below.replace(MAIN_SEPARATOR_STR, "/"),
        None => below(path, &dirs.home).map_or(path.to_string(), |below| {
            format!("~/{}", below.replace(MAIN_SEPARATOR_STR, "/"))
        }),
    }
}

pub(crate) fn from_stored(stored: &str, dirs: &RecordingDirs) -> String {
    let (dir, below) = match stored.strip_prefix("~/") {
        Some(below) => (&dirs.home, below),
        None if Path::new(stored).is_absolute() => return stored.to_string(),
        None if stored == "." => return dirs.workspace_root.clone(),
        None => (&dirs.workspace_root, stored),
    };
    format!(
        "{}{MAIN_SEPARATOR_STR}{}",
        dir.trim_end_matches(MAIN_SEPARATOR_STR),
        below.replace('/', MAIN_SEPARATOR_STR)
    )
}

#[cfg(all(test, unix))]
mod tests {
    use super::super::busy_dirs::start_stamp;
    use super::super::read_log::TouchedPaths;
    use super::*;
    use assert_fs::TempDir;
    use std::cell::Cell;
    use std::fs::{create_dir_all, remove_file, rename, write};
    use std::thread::sleep;
    use std::time::Duration;

    struct Workspace {
        temp: TempDir,
        dirs: RecordingDirs,
    }

    impl Workspace {
        fn new() -> Self {
            let temp = TempDir::new().unwrap();
            let root = dunce::canonicalize(temp.path()).unwrap();
            let at = |name: &str| root.join(name).to_str().unwrap().to_string();
            create_dir_all(at("ws/data")).unwrap();
            // Made by the first stamp, it would date the root to that stamp's tick.
            create_dir_all(at("stamps")).unwrap();
            let dirs = RecordingDirs {
                workspace_root: at("ws"),
                home: at("home"),
                data_dir: at("ws/data"),
                stamp_dir: at("stamps"),
                busy_dirs: vec![],
            };
            Self { temp, dirs }
        }

        fn at(&self, name: &str) -> String {
            format!("{}/{name}", self.dirs.workspace_root)
        }

        fn write(&self, name: &str, content: &str) -> String {
            let path = self.at(name);
            create_dir_all(parent_of(&path)).unwrap();
            write(&path, content).unwrap();
            path
        }

        /// A stamp that follows every write made so far.
        fn stamp(&self) -> BigInt {
            let _ = &self.temp;
            sleep(Duration::from_millis(20));
            start_stamp(self.dirs.stamp_dir.clone(), vec![]).unwrap()
        }

        fn call(&self, own: TouchedPaths, started_ns: BigInt) -> Call {
            self.call_after(TouchedPaths::default(), started_ns.clone(), own, started_ns)
        }

        fn call_after(
            &self,
            load: TouchedPaths,
            load_started_ns: BigInt,
            own: TouchedPaths,
            started_ns: BigInt,
        ) -> Call {
            let options = RecordingOptions {
                started_ns,
                load_started_ns: Some(load_started_ns),
                carried: None,
                to_process: None,
            };
            Call::new(CallTrace::new(own, Some(load), None), options, &self.dirs).unwrap()
        }

        fn record(&self, call: Call, before: impl Fn(Step)) -> RecordedPaths {
            record(&[call], &self.dirs, before).pop().unwrap()
        }
    }

    fn changed(path: &str) -> Option<String> {
        Some(format!("{path} changed while it ran"))
    }

    fn parent_of(path: &str) -> &Path {
        Path::new(path).parent().unwrap()
    }

    #[test]
    fn stores_paths_relative_to_the_workspace_and_home() {
        let ws = Workspace::new();
        let file = ws.write("a.json", "{}");
        let missing = format!("{}/.npmrc", ws.dirs.home);
        let recorded = ws.record(
            ws.call(
                TouchedPaths {
                    reads: vec![file.clone(), missing],
                    listings: vec![ws.dirs.workspace_root.clone()],
                    probes: vec![file],
                    ..Default::default()
                },
                ws.stamp(),
            ),
            |_| {},
        );

        assert_eq!(recorded.refused, None);
        let hash = hash_file_path(ws.at("a.json")).unwrap();
        assert_eq!(
            recorded.inputs,
            format!(r#"[["a.json","hash:{hash}"],["~/.npmrc","-"]]"#)
        );
        assert_eq!(recorded.stats, r#"["racy",""]"#);
        assert!(recorded.listings.starts_with(r#"[[".","#));
        assert!(recorded.probes.starts_with(r#"[["a.json","f"#));
    }

    #[test]
    fn refuses_only_the_calls_that_a_change_overlapped() {
        let ws = Workspace::new();
        let edited = ws.write("edited", "one");
        let same = ws.write("same", "one");
        let before = ws.stamp();
        write(&edited, "two").unwrap();
        let after = ws.stamp();
        let reads = |paths: &[&String], started: &BigInt| {
            let reads = paths.iter().map(|path| path.to_string()).collect();
            let own = TouchedPaths {
                reads,
                ..Default::default()
            };
            ws.call(own, started.clone())
        };
        let calls = [
            reads(&[&edited, &same], &before),
            reads(&[&same], &before),
            reads(&[&edited], &after),
        ];

        let refused: Vec<_> = record(&calls, &ws.dirs, |_| {})
            .into_iter()
            .map(|recorded| recorded.refused)
            .collect();
        assert_eq!(refused, [changed(&edited), None, None]);
    }

    #[test]
    fn dates_a_path_from_when_it_could_first_be_seen() {
        let ws = Workspace::new();
        let file = ws.write("a", "one");
        let load = ws.stamp();
        write(&file, "two").unwrap();
        let started = ws.stamp();
        let read = || TouchedPaths {
            reads: vec![file.clone()],
            ..Default::default()
        };
        let loaded = ws.call_after(read(), load.clone(), read(), started.clone());
        assert_eq!(ws.record(loaded, |_| {}).refused, changed(&file));

        let mut call = ws.call(read(), started);
        let earlier = CallTrace::new(read(), None, None);
        call.trace = call.trace.with_earlier(&earlier, load);
        let recorded = ws.record(call, |_| {});

        assert_eq!(recorded.refused, changed(&file));
    }

    #[test]
    fn refuses_a_file_edited_between_its_stat_and_its_hash() {
        let ws = Workspace::new();
        let file = ws.write("a", "one");
        let started = ws.stamp();
        let recorded = ws.record(
            ws.call(
                TouchedPaths {
                    reads: vec![file.clone()],
                    ..Default::default()
                },
                started,
            ),
            |step| {
                if step == Step::Contents {
                    write(&file, "edited").unwrap();
                }
            },
        );

        assert_eq!(recorded.refused, changed(&file));
    }

    #[test]
    fn refuses_a_directory_moved_into_place_during_the_checks() {
        for step in [Step::Listings, Step::Kinds] {
            let ws = Workspace::new();
            ws.write("staged/package.json", "{}");
            create_dir_all(ws.at("staged/src")).unwrap();
            let started = ws.stamp();
            let recorded = ws.record(
                ws.call(
                    TouchedPaths {
                        listings: vec![ws.at("pkg/src")],
                        probes: vec![ws.at("pkg/package.json")],
                        ..Default::default()
                    },
                    started,
                ),
                |at| {
                    if at == step {
                        rename(ws.at("staged"), ws.at("pkg")).unwrap();
                    }
                },
            );
            assert!(recorded.refused.is_some(), "moved before {step:?}");
        }
    }

    #[test]
    fn refuses_a_listing_that_gains_an_entry_once_it_is_listed() {
        let ws = Workspace::new();
        ws.write("dir/one", "");
        let started = ws.stamp();
        let recorded = ws.record(
            ws.call(
                TouchedPaths {
                    listings: vec![ws.at("dir")],
                    ..Default::default()
                },
                started,
            ),
            |step| {
                if step == Step::Kinds {
                    ws.write("dir/two", "");
                }
            },
        );

        assert_eq!(recorded.refused, changed(&ws.at("dir")));
    }

    #[test]
    fn refuses_a_probed_path_that_appears_once_it_is_checked() {
        let ws = Workspace::new();
        let flag = ws.at("FLAG");
        let started = ws.stamp();
        let created = Cell::new(false);
        let recorded = ws.record(
            ws.call(
                TouchedPaths {
                    probes: vec![flag.clone()],
                    ..Default::default()
                },
                started,
            ),
            |step| {
                if step == Step::Times {
                    write(&flag, "").unwrap();
                    created.set(true);
                }
            },
        );

        assert!(created.get());
        assert_eq!(recorded.refused, changed(&flag));
    }

    #[test]
    fn keeps_a_file_the_call_wrote_and_removed_as_absent() {
        let ws = Workspace::new();
        let started = ws.stamp();
        let made = ws.write("made", "");
        remove_file(&made).unwrap();
        let recorded = ws.record(
            ws.call(
                TouchedPaths {
                    reads: vec![made.clone()],
                    writes: vec![made],
                    ..Default::default()
                },
                started,
            ),
            |_| {},
        );

        assert_eq!(recorded.refused, None);
        assert_eq!(recorded.inputs, r#"[["made","-"]]"#);
    }

    #[test]
    fn refuses_a_carried_path_that_changed_unless_the_worker_started_later() {
        let ws = Workspace::new();
        let file = ws.write("a", "one");
        let carry = |load_started: BigInt| {
            let mut call = ws.call(TouchedPaths::default(), load_started);
            call.carried.inputs = vec![(file.clone(), "hash:old".to_string())];
            ws.record(call, |_| {})
        };
        let before = {
            let stamp = ws.stamp();
            write(&file, "two").unwrap();
            stamp
        };

        assert!(carry(before).refused.is_some());
        let kept = carry(ws.stamp());
        assert_eq!(kept.refused, None);
        assert!(kept.inputs.contains(r#"["a","hash:"#));
    }

    #[test]
    fn answers_the_files_it_processed_apart_from_its_inputs() {
        let ws = Workspace::new();
        let (one, two) = (ws.write("one", "1"), ws.write("two", "2"));
        let started = ws.stamp();
        let hash = hash_file_path(&two).unwrap();
        let process = |hash: &str, hashed_since_ns: &BigInt| {
            let own = TouchedPaths {
                reads: vec![one.clone(), two.clone()],
                ..Default::default()
            };
            let mut call = ws.call(own, started.clone());
            call.to_process = Some(ToProcess {
                by_path: HashMap::from([(two.clone(), ("two".into(), hash.to_string()))]),
                carried: vec![("earlier".into(), "h".into())],
                hashed_since: hashed_since_ns.get_i64().0,
            });
            ws.record(call, |_| {})
        };

        let before_any = BigInt::from(1i64);
        let recorded = process(&hash, &before_any);
        assert_eq!(recorded.refused, None);
        assert_eq!(
            recorded
                .with_processed(r#"{"result":{"a":1}}"#.into())
                .unwrap(),
            format!(r#"{{"result":{{"a":1,"processed":[["earlier","h"],["two","{hash}"]]}}}}"#)
        );
        assert!(recorded.inputs.contains("one") && !recorded.inputs.contains("two"));
        assert!(process("stale", &before_any).refused.is_some());
        // Unchanged since before Nx hashed it, so its content is not read again.
        assert_eq!(process("trusted", &started).refused, None);
    }

    #[test]
    fn leaves_the_data_dir_out() {
        let ws = Workspace::new();
        let (cache, index) = (
            ws.write("data/x.hash", "{}"),
            ws.write("data/nx_files.nxt", ""),
        );
        let own = TouchedPaths {
            reads: vec![cache.clone(), index],
            listings: vec![ws.dirs.data_dir.clone()],
            probes: vec![cache],
            ..Default::default()
        };
        let recorded = ws.record(ws.call(own, ws.stamp()), |_| {});

        assert_eq!(recorded.refused, None);
        assert_eq!(
            [recorded.inputs, recorded.listings, recorded.probes],
            ["[]", "[]", "[]"]
        );
    }
}
