//! Verifies the immutable files supplied by Nx Cloud before publishing a version.
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs::OpenOptions;
use std::io::Read;
use std::marker::PhantomData;
use std::path::Path;
use std::sync::Arc;

use anyhow::{Context, Result, ensure};
use rayon::prelude::*;
use serde::de::{Error, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};

use super::set::{CompactSet, RecordedInputs};

// The bundle budget covers the manifest, objects and dictionary pages on disk.
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_BUNDLE_BYTES: u64 = 512 * 1024 * 1024;
// Ocean's limit for one string configuration, including its JSON encoding.
const MAX_CONFIGURATION_BYTES: u64 = 8 * 1024 * 1024;

// Reject duplicate JSON keys: serde's default map keeps only the last value.
fn unique_map<'de, D, V>(de: D) -> Result<HashMap<String, V>, D::Error>
where
    D: Deserializer<'de>,
    V: Deserialize<'de>,
{
    struct Unique<V>(PhantomData<V>);
    impl<'de, V: Deserialize<'de>> Visitor<'de> for Unique<V> {
        type Value = HashMap<String, V>;
        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str("an object with unique keys")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut values = HashMap::new();
            while let Some((key, value)) = map.next_entry()? {
                if values.insert(key, value).is_some() {
                    return Err(A::Error::custom("duplicate key in Ultracache object"));
                }
            }
            Ok(values)
        }
    }
    de.deserialize_map(Unique(PhantomData))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    enabled: bool,
    #[serde(rename = "updatedAt")]
    _updated_at: i64,
    #[serde(deserialize_with = "unique_map")]
    tasks: HashMap<String, Task>,
    #[serde(deserialize_with = "unique_map")]
    artifacts: HashMap<String, Artifact>,
    #[serde(default, deserialize_with = "unique_map")]
    dictionary_pages: HashMap<String, Page>,
    /// Hash the folder state of each task's project beside its configuration.
    /// Absent means off. Older Nx versions ignore the field.
    #[serde(default)]
    hash_folder_state: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Task {
    #[serde(rename = "commit")]
    _commit: String,
    #[serde(rename = "project")]
    _project: String,
    artifact_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Artifact {
    size_bytes: u64,
    #[serde(default = "version_two")]
    storage_version: u32,
    object_checksum: Option<String>,
    #[serde(default)]
    dictionary_page_ids: Vec<String>,
}

fn version_two() -> u32 {
    2
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    size_bytes: u64,
}

#[derive(Deserialize, Serialize)]
struct Config<T> {
    inputs: T,
    outputs: T,
    #[serde(
        rename = "includeUnstableFiles",
        skip_serializing_if = "Option::is_none"
    )]
    include_unstable_files: Option<bool>,
}

fn check_sha(sha: &str) -> Result<()> {
    ensure!(
        sha.len() == 64
            && sha
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        "invalid Ultracache SHA-256"
    );
    Ok(())
}

fn read_file(path: &Path, expected: Option<u64>, budget: &mut u64) -> Result<Vec<u8>> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK);
    }
    let file = options
        .open(path)
        .with_context(|| format!("opening {}", path.display()))?;
    let metadata = file.metadata()?;
    let len = metadata.len();
    ensure!(
        metadata.is_file() && len <= MAX_FILE_BYTES && len <= *budget,
        "Ultracache file exceeds size limit or is not a regular file"
    );
    ensure!(
        expected.is_none_or(|size| size == len),
        "Ultracache file size mismatch"
    );
    let mut bytes = Vec::with_capacity(len as usize);
    file.take(len + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 == len,
        "Ultracache file changed during read"
    );
    *budget -= len;
    Ok(bytes)
}

fn read_object(dir: &Path, checksum: &str, size: u64, budget: &mut u64) -> Result<Vec<u8>> {
    check_sha(checksum)?;
    let bytes = read_file(&dir.join(format!("{checksum}.json")), Some(size), budget)?;
    ensure!(
        format!("{:x}", Sha256::digest(&bytes)) == checksum,
        "Ultracache object checksum mismatch: {checksum}"
    );
    Ok(bytes)
}

/// SHA-256 of the expanded config, fed in 64 KiB chunks so it is never held whole.
struct ChunkedHash<'a> {
    hash: Sha256,
    buf: &'a mut Vec<u8>,
    remaining: usize,
}

impl<'a> ChunkedHash<'a> {
    const CHUNK: usize = 64 * 1024;

    fn new(buf: &'a mut Vec<u8>) -> Self {
        buf.clear();
        ChunkedHash {
            hash: Sha256::new(),
            buf,
            remaining: MAX_CONFIGURATION_BYTES as usize,
        }
    }

    fn write(&mut self, bytes: &[u8]) -> Result<()> {
        self.remaining = self
            .remaining
            .checked_sub(bytes.len())
            .context("expanded Ultracache configuration exceeds size limit")?;
        if self.buf.len() + bytes.len() > Self::CHUNK {
            self.hash.update(&self.buf[..]);
            self.buf.clear();
        }
        self.buf.extend_from_slice(bytes);
        Ok(())
    }

    fn finish(self) -> String {
        let mut hash = self.hash;
        hash.update(&self.buf[..]);
        format!("{:x}", hash.finalize())
    }
}

const NO_SYMBOL: u32 = u32::MAX;

/// One dictionary page: wire id → interned glob. Dense when the page's ids
/// are, so a lookup is an index; sparse otherwise, so a hostile id can't force
/// a huge allocation.
enum PageMap {
    Dense(Vec<u32>),
    Sparse(HashMap<u32, u32>),
}

impl PageMap {
    fn new(entries: &[(u32, u32)]) -> Self {
        let max = entries.iter().map(|&(id, _)| id).max().unwrap_or(0) as usize;
        if max <= entries.len().saturating_mul(4) + 1024 {
            let mut dense = vec![NO_SYMBOL; max + 1];
            for &(id, symbol) in entries {
                dense[id as usize] = symbol;
            }
            PageMap::Dense(dense)
        } else {
            PageMap::Sparse(entries.iter().copied().collect())
        }
    }

    fn get(&self, id: u32) -> Option<u32> {
        match self {
            PageMap::Dense(dense) => dense.get(id as usize).copied().filter(|&s| s != NO_SYMBOL),
            PageMap::Sparse(sparse) => sparse.get(&id).copied(),
        }
    }
}

/// An artifact's verified inputs, before the v2 strings are interned.
enum Inputs {
    Symbols(Vec<u32>),
    Strings(Vec<String>),
}

struct Dictionaries<'a> {
    pages: Vec<PageMap>,
    page_indices: HashMap<String, usize>,
    globs: &'a [Arc<str>],
    /// JSON encodings of the few globs that need escaping.
    escaped: HashMap<u32, Box<[u8]>>,
}

impl Dictionaries<'_> {
    fn resolve(&self, id: u32, pages: &[usize]) -> Result<u32> {
        let mut matches = pages.iter().filter_map(|&page| self.pages[page].get(id));
        let symbol = matches
            .next()
            .context("unresolved Ultracache dictionary id")?;
        ensure!(
            matches.all(|other| other == symbol),
            "conflicting Ultracache dictionary id"
        );
        Ok(symbol)
    }

    fn encode_list(&self, ids: &[u32], out: &mut ChunkedHash) -> Result<()> {
        out.write(b"[")?;
        for (i, &id) in ids.iter().enumerate() {
            if i > 0 {
                out.write(b",")?;
            }
            match self.escaped.get(&id) {
                Some(encoded) => out.write(encoded)?,
                None => {
                    out.write(b"\"")?;
                    out.write(self.globs[id as usize].as_bytes())?;
                    out.write(b"\"")?;
                }
            }
        }
        out.write(b"]")
    }

    /// Verifies a v3 artifact by rebuilding the original config's JSON from the
    /// dictionary and checking it against the artifact's logical checksum.
    fn compact_inputs(
        &self,
        dir: &Path,
        sha: &str,
        artifact: &Artifact,
        buf: &mut Vec<u8>,
    ) -> Result<RecordedInputs<Inputs>> {
        let checksum = artifact
            .object_checksum
            .as_deref()
            .context("missing v3 Ultracache object checksum")?;
        let bytes = read_object(dir, checksum, artifact.size_bytes, &mut {
            artifact.size_bytes
        })?;
        let mut config: Config<Vec<u32>> = serde_json::from_slice(&bytes)?;
        let mut pages: Vec<usize> = artifact
            .dictionary_page_ids
            .iter()
            .map(|page| self.page_indices[page])
            .collect();
        pages.sort_unstable();
        pages.dedup();
        for id in config.inputs.iter_mut().chain(&mut config.outputs) {
            *id = self.resolve(*id, &pages)?;
        }
        let mut out = ChunkedHash::new(buf);
        out.write(br#"{"inputs":"#)?;
        self.encode_list(&config.inputs, &mut out)?;
        out.write(br#","outputs":"#)?;
        self.encode_list(&config.outputs, &mut out)?;
        // Ocean appends the optional flag last. An absent flag must leave
        // the logical SHA of existing configurations byte-for-byte intact.
        if let Some(include) = config.include_unstable_files {
            out.write(if include {
                br#","includeUnstableFiles":true"#
            } else {
                br#","includeUnstableFiles":false"#
            })?;
        }
        out.write(b"}")?;
        ensure!(
            out.finish() == sha,
            "Ultracache logical artifact checksum mismatch: {sha}"
        );
        Ok(RecordedInputs {
            inputs: Inputs::Symbols(config.inputs),
            include_unstable_files: config.include_unstable_files,
        })
    }
}

fn v2_inputs(dir: &Path, sha: &str, artifact: &Artifact) -> Result<RecordedInputs<Inputs>> {
    ensure!(
        artifact.size_bytes <= MAX_CONFIGURATION_BYTES,
        "expanded Ultracache configuration exceeds size limit"
    );
    ensure!(
        artifact
            .object_checksum
            .as_deref()
            .is_none_or(|checksum| checksum == sha)
            && artifact.dictionary_page_ids.is_empty(),
        "unexpected v2 Ultracache metadata"
    );
    let bytes = read_object(dir, sha, artifact.size_bytes, &mut { artifact.size_bytes })?;
    let config: Config<Vec<String>> = serde_json::from_slice(&bytes)?;
    Ok(RecordedInputs {
        inputs: Inputs::Strings(config.inputs),
        include_unstable_files: config.include_unstable_files,
    })
}

pub(super) struct ManifestFile {
    bytes: Vec<u8>,
    budget: u64,
    /// Names the whole bundle: the manifest holds a checksum of every object.
    pub sha: String,
}

pub(super) fn read_manifest(path: &Path) -> Result<ManifestFile> {
    read_manifest_with_budget(path, MAX_BUNDLE_BYTES)
}

fn read_manifest_with_budget(path: &Path, mut budget: u64) -> Result<ManifestFile> {
    let bytes = read_file(path, None, &mut budget)?;
    Ok(ManifestFile {
        sha: format!("{:x}", Sha256::digest(&bytes)),
        bytes,
        budget,
    })
}

pub(super) fn read(manifest: &ManifestFile, dir: &Path) -> Result<CompactSet> {
    let start = crate::native::profiler::start();
    let set = read_objects(manifest, dir);
    crate::native::profiler::record("ultracache::verify_files", start);
    set
}

fn read_objects(file: &ManifestFile, dir: &Path) -> Result<CompactSet> {
    let budget = file.budget;
    let manifest: Manifest = serde_json::from_slice(&file.bytes)?;
    if !manifest.enabled {
        ensure!(
            manifest.tasks.is_empty(),
            "disabled Ultracache manifest contains tasks"
        );
        return Ok(CompactSet::default());
    }

    // Each artifact and dictionary page is read once; their declared sizes
    // (checked on read) must fit what is left of the budget.
    let mut artifacts: Vec<(&str, &Artifact)> = Vec::new();
    let mut seen = HashSet::new();
    for task in manifest.tasks.values() {
        if seen.insert(task.artifact_id.as_str()) {
            let artifact = manifest
                .artifacts
                .get(&task.artifact_id)
                .context("missing Ultracache artifact")?;
            check_sha(&task.artifact_id)?;
            ensure!(
                matches!(artifact.storage_version, 2 | 3),
                "unsupported Ultracache storage version {}",
                artifact.storage_version
            );
            artifacts.push((task.artifact_id.as_str(), artifact));
        }
    }
    let mut page_shas: Vec<&str> = Vec::new();
    let mut page_indices = HashMap::new();
    for (_, artifact) in artifacts.iter().filter(|(_, a)| a.storage_version == 3) {
        for page in &artifact.dictionary_page_ids {
            if !page_indices.contains_key(page) {
                ensure!(
                    manifest.dictionary_pages.contains_key(page),
                    "missing Ultracache dictionary page"
                );
                page_indices.insert(page.clone(), page_shas.len());
                page_shas.push(page);
            }
        }
    }
    let needed = artifacts
        .iter()
        .map(|(_, a)| a.size_bytes)
        .chain(
            page_shas
                .iter()
                .map(|p| manifest.dictionary_pages[*p].size_bytes),
        )
        .try_fold(0u64, |sum, size| sum.checked_add(size))
        .context("Ultracache bundle size overflow")?;
    ensure!(
        needed <= budget,
        "Ultracache file exceeds size limit or is not a regular file"
    );

    #[derive(Deserialize)]
    struct Dictionary(#[serde(deserialize_with = "unique_map")] HashMap<String, u32>);
    let parsed: Vec<HashMap<String, u32>> = page_shas
        .par_iter()
        .map(|sha| {
            let size = manifest.dictionary_pages[*sha].size_bytes;
            let bytes = read_object(dir, sha, size, &mut { size })?;
            let Dictionary(entries) = serde_json::from_slice(&bytes)?;
            ensure!(
                entries.values().all(|&id| id <= i32::MAX as u32)
                    && entries.values().collect::<HashSet<_>>().len() == entries.len(),
                "invalid or duplicate id in Ultracache dictionary page"
            );
            Ok(entries)
        })
        .collect::<Result<_>>()?;

    let mut set = CompactSet::default();
    set.hash_folder_state = manifest.hash_folder_state;
    let mut pages = Vec::with_capacity(parsed.len());
    let mut escaped = HashMap::new();
    for entries in parsed {
        let mut symbols = Vec::with_capacity(entries.len());
        for (glob, id) in entries {
            let encoded = serde_json::to_vec(&glob)?;
            let symbol = set.intern_glob(glob);
            if encoded.len() != set.globs[symbol as usize].len() + 2 {
                escaped.insert(symbol, encoded.into_boxed_slice());
            }
            symbols.push((id, symbol));
        }
        pages.push(PageMap::new(&symbols));
    }
    let dictionaries = Dictionaries {
        pages,
        page_indices,
        globs: &set.globs,
        escaped,
    };

    let verified: Vec<_> = artifacts
        .par_iter()
        .map_init(Vec::new, |buf, &(sha, artifact)| {
            match artifact.storage_version {
                2 => v2_inputs(dir, sha, artifact),
                _ => dictionaries.compact_inputs(dir, sha, artifact, buf),
            }
        })
        .collect::<Result<_>>()?;

    let mut artifact_ids = HashMap::with_capacity(artifacts.len());
    for ((sha, _), artifact) in artifacts.iter().zip(verified) {
        let symbols = match artifact.inputs {
            Inputs::Symbols(symbols) => symbols,
            Inputs::Strings(globs) => globs.into_iter().map(|g| set.intern_glob(g)).collect(),
        };
        let id = set.intern_artifact(RecordedInputs {
            inputs: symbols,
            include_unstable_files: artifact.include_unstable_files,
        });
        artifact_ids.insert(*sha, id);
    }
    for (task_id, task) in &manifest.tasks {
        set.tasks
            .insert(task_id.clone(), artifact_ids[task.artifact_id.as_str()]);
    }
    Ok(set)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(manifest_path: &Path, dir: &Path) -> Result<CompactSet> {
        super::read(&read_manifest(manifest_path)?, dir)
    }

    fn read_with_budget(manifest_path: &Path, dir: &Path, budget: u64) -> Result<CompactSet> {
        super::read(&read_manifest_with_budget(manifest_path, budget)?, dir)
    }
    use serde_json::json;
    use std::fs;

    fn write_object(dir: &Path, bytes: &[u8]) -> String {
        let id = format!("{:x}", Sha256::digest(bytes));
        fs::write(dir.join(format!("{id}.json")), bytes).unwrap();
        id
    }

    #[test]
    fn combined_expanded_configurations_can_exceed_the_physical_bundle_budget() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let common = "shared/".repeat(300);
        let page = serde_json::to_vec(&json!({&common: 0, "a": 1, "b": 2, "c": 3})).unwrap();
        let page_sha = write_object(dir, &page);
        let mut manifest = json!({
            "enabled": true, "updatedAt": 1, "tasks": {}, "artifacts": {},
            "dictionaryPages": {&page_sha: {"sizeBytes": page.len()}}
        });
        let mut physical_bytes = page.len();
        let mut logical_sizes = Vec::new();
        for (i, unique) in ["a", "b", "c"].into_iter().enumerate() {
            let expanded =
                serde_json::to_vec(&json!({"inputs": [&common, unique], "outputs": []})).unwrap();
            let logical_id = format!("{:x}", Sha256::digest(&expanded));
            logical_sizes.push(expanded.len());
            let compact = serde_json::to_vec(&json!({"inputs": [0, i+1], "outputs": []})).unwrap();
            let checksum = write_object(dir, &compact);
            physical_bytes += compact.len();
            manifest["tasks"][unique] =
                json!({"project": unique, "commit": "head", "artifactId": logical_id});
            manifest["artifacts"][&logical_id] = json!({
                "storageVersion": 3, "sizeBytes": compact.len(),
                "objectChecksum": checksum, "dictionaryPageIds": [&page_sha]
            });
        }
        let manifest_path = dir.join("manifest.json");
        let bytes = serde_json::to_vec(&manifest).unwrap();
        physical_bytes += bytes.len();
        fs::write(&manifest_path, bytes).unwrap();
        assert!(logical_sizes.iter().all(|&size| size < physical_bytes));
        assert!(logical_sizes.iter().sum::<usize>() > physical_bytes);

        let set = read_with_budget(&manifest_path, dir, physical_bytes as u64).unwrap();
        assert_eq!(set.tasks.len(), 3);
        assert_eq!(set.globs.len(), 4);
        assert!(read_with_budget(&manifest_path, dir, physical_bytes as u64 - 1).is_err());
    }

    #[test]
    fn both_storage_versions_enforce_oceans_eight_mib_limit_per_configuration() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        // Each occurrence adds 1024 encoded bytes including quotes and the separator.
        let glob = "g".repeat(1021);
        let count = 8192;
        let expanded = serde_json::to_vec(&Config {
            inputs: vec![glob.as_str(); count],
            outputs: Vec::<&str>::new(),
            include_unstable_files: None,
        })
        .unwrap();
        assert!(expanded.len() > 8 * 1024 * 1024);
        let logical_id = write_object(dir, &expanded);
        let page = serde_json::to_vec(&json!({&glob: 0})).unwrap();
        let page_sha = write_object(dir, &page);
        let compact = serde_json::to_vec(&json!({"inputs": vec![0;count], "outputs": []})).unwrap();
        let checksum = write_object(dir, &compact);
        let path = dir.join("manifest.json");
        for artifact in [
            json!({"sizeBytes": expanded.len()}),
            json!({"sizeBytes": compact.len(), "storageVersion": 3, "objectChecksum": checksum, "dictionaryPageIds": [&page_sha]}),
        ] {
            let manifest = json!({
                "enabled": true, "updatedAt": 1,
                "tasks": {"a": {"commit": "head", "project": "a", "artifactId": logical_id}},
                "artifacts": {&logical_id: artifact}, "dictionaryPages": {&page_sha: {"sizeBytes": page.len()}}
            });
            fs::write(&path, serde_json::to_vec(&manifest).unwrap()).unwrap();
            let err = read(&path, dir).err().unwrap();
            assert!(
                err.to_string()
                    .contains("expanded Ultracache configuration exceeds size limit"),
                "{err}"
            );
        }
    }

    #[test]
    fn bounds_the_file_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("large.json");
        let file = std::fs::File::create(&path).unwrap();
        file.set_len(MAX_FILE_BYTES + 1).unwrap();
        let mut budget = MAX_BUNDLE_BYTES;
        assert!(read_file(&path, None, &mut budget).is_err());
        assert_eq!(budget, MAX_BUNDLE_BYTES);
        file.set_len(5).unwrap();
        budget = 4;
        assert!(read_file(&path, Some(5), &mut budget).is_err());
    }

    #[test]
    fn rebuilds_the_exact_json_serde_writes_for_the_original_config() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let globs = [
            "libs/a/**/*.ts",
            "quote\"and\\slash",
            "tab\tnewline\ncontrol\u{1}",
            "ünïcode/✓/path",
            "/leading/slash</script>",
        ];
        let expanded = serde_json::to_vec(&Config {
            inputs: globs.to_vec(),
            outputs: vec![globs[0]],
            include_unstable_files: None,
        })
        .unwrap();
        let logical_id = format!("{:x}", Sha256::digest(&expanded));
        let page = serde_json::to_vec(
            &globs
                .iter()
                .enumerate()
                .map(|(i, g)| (g.to_string(), i))
                .collect::<HashMap<_, _>>(),
        )
        .unwrap();
        let page_sha = write_object(dir, &page);
        let compact =
            serde_json::to_vec(&json!({"inputs": [0, 1, 2, 3, 4], "outputs": [0]})).unwrap();
        let checksum = write_object(dir, &compact);
        let manifest = json!({
            "enabled": true, "updatedAt": 1,
            "tasks": {"t": {"commit": "head", "project": "p", "artifactId": logical_id}},
            "artifacts": {&logical_id: {"sizeBytes": compact.len(), "storageVersion": 3,
                "objectChecksum": checksum, "dictionaryPageIds": [&page_sha]}},
            "dictionaryPages": {&page_sha: {"sizeBytes": page.len()}}
        });
        let path = dir.join("manifest.json");
        fs::write(&path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        let set = read(&path, dir).unwrap();
        let inputs = &set.artifacts.keys().next().unwrap().inputs;
        let mut read_back: Vec<&str> = inputs
            .iter()
            .map(|&id| set.globs[id as usize].as_ref())
            .collect();
        let mut expected = globs.to_vec();
        read_back.sort();
        expected.sort();
        assert_eq!(read_back, expected);
    }

    #[test]
    fn rejects_a_dictionary_that_maps_an_id_to_the_wrong_glob() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let expanded = serde_json::to_vec(&json!({"inputs": ["a", "b"], "outputs": []})).unwrap();
        let logical_id = format!("{:x}", Sha256::digest(&expanded));
        let page = serde_json::to_vec(&json!({"a": 0, "c": 1})).unwrap();
        let page_sha = write_object(dir, &page);
        let compact = serde_json::to_vec(&json!({"inputs": [0, 1], "outputs": []})).unwrap();
        let checksum = write_object(dir, &compact);
        let manifest = json!({
            "enabled": true, "updatedAt": 1,
            "tasks": {"t": {"commit": "head", "project": "p", "artifactId": logical_id}},
            "artifacts": {&logical_id: {"sizeBytes": compact.len(), "storageVersion": 3,
                "objectChecksum": checksum, "dictionaryPageIds": [&page_sha]}},
            "dictionaryPages": {&page_sha: {"sizeBytes": page.len()}}
        });
        let path = dir.join("manifest.json");
        fs::write(&path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        let err = read(&path, dir).err().unwrap();
        assert!(
            err.to_string()
                .contains("logical artifact checksum mismatch"),
            "{err}"
        );
    }
}
