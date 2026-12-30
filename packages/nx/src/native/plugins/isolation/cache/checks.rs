//! Whether the paths a stored result rests on are still as they were.

use rayon::prelude::*;
use serde::Deserialize;
use std::borrow::Cow;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Instant;

use crate::native::plugins::recording::{File, RecordingDirs, from_stored, listing_fingerprint};
use crate::native::utils::path_kind::path_kind;
use crate::native::utils::path_stat::{Seen, see};

/// A stored record: the paths `RecordedPaths::record` writes, and what a
/// `createNodes` entry adds.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Record {
    pub inputs: Vec<(String, String)>,
    pub listings: Vec<(String, String)>,
    pub probes: Vec<(String, String)>,
    #[serde(default)]
    pub config_files: Vec<String>,
    #[serde(default)]
    pub project_roots: Vec<String>,
    #[serde(default)]
    pub listing_hash: String,
}

/// What each path was, with an instant no later than the look at it.
type Looks<T> = HashMap<String, (Instant, T)>;

/// What lookups in progress found. Plugins load, and answer each hook, together,
/// and rest on mostly the same paths.
#[derive(Default)]
struct Found {
    lookups: usize,
    stats: Looks<Option<Seen>>,
    listings: Looks<String>,
    kinds: Looks<String>,
}

static FOUND: Mutex<Option<Found>> = Mutex::new(None);

/// One lookup. It takes what others found only since it began, so it misses no
/// change made before then.
pub(super) struct Lookup {
    since: Instant,
}

impl Lookup {
    pub fn begin() -> Self {
        found().get_or_insert_default().lookups += 1;
        Self {
            since: Instant::now(),
        }
    }

    /// The stats to record for the inputs when every path still matches, or what
    /// changed. `stats` are those this checkout recorded.
    pub fn holds(
        &self,
        paths: &Record,
        stats: &[String],
        dirs: &RecordingDirs,
    ) -> Result<Vec<String>, String> {
        let inputs = self.inputs(&paths.inputs, stats, dirs)?;
        let listings = self.look(
            &paths.listings,
            dirs,
            |found| &mut found.listings,
            listing_fingerprint,
        );
        if let Some(dir) = first_changed(&paths.listings, &listings) {
            return Err(format!("{dir} entries changed"));
        }
        let kinds = self.look(
            &paths.probes,
            dirs,
            |found| &mut found.kinds,
            |path| path_kind(Path::new(path)),
        );
        match first_changed(&paths.probes, &kinds) {
            Some(path) => Err(format!(
                "{path} was added, removed, replaced or changed permissions"
            )),
            None => Ok(inputs),
        }
    }

    fn inputs(
        &self,
        inputs: &[(String, String)],
        stats: &[String],
        dirs: &RecordingDirs,
    ) -> Result<Vec<String>, String> {
        let seen = self.look(
            inputs,
            dirs,
            |found| &mut found.stats,
            |path| see(Path::new(path), true),
        );
        inputs
            .par_iter()
            .zip(seen)
            .enumerate()
            .with_min_len(64)
            .map(|(i, ((path, portable), seen))| {
                let recorded = stats.get(i).map(String::as_str).unwrap_or_default();
                let Some(seen) = seen else {
                    return if portable == "-" {
                        Ok(String::new())
                    } else {
                        Err(format!("{path} changed"))
                    };
                };
                if portable != "-" {
                    if seen.describe() == recorded {
                        return Ok(recorded.to_string());
                    }
                    // Another checkout's file, or one written again as it was.
                    let file = File::of(&from_stored(path, dirs), seen);
                    if file.portable.as_ref() == Some(portable) {
                        return Ok(file.stat);
                    }
                }
                Err(format!("{path} changed"))
            })
            .collect()
    }

    /// What each path is now, in their order.
    fn look<T: Clone + Send>(
        &self,
        paths: &[(String, String)],
        dirs: &RecordingDirs,
        of: impl FnOnce(&mut Found) -> &mut Looks<T>,
        look: impl Fn(&str) -> T + Sync,
    ) -> Vec<T> {
        let paths: Vec<Cow<str>> = paths
            .iter()
            .map(|(path, _)| Cow::from(from_stored(path, dirs)))
            .collect();
        // Held while looking, so lookups that want the same paths wait for them.
        let mut found = found();
        let looks = of(found.get_or_insert_default());
        let missing: Vec<&str> = paths
            .iter()
            .map(|path| &**path)
            .filter(|path| looks.get(*path).is_none_or(|(at, _)| *at < self.since))
            .collect();
        let at = Instant::now();
        let new: Vec<(String, (Instant, T))> = missing
            .into_par_iter()
            .with_min_len(64)
            .map(|path| (path.to_string(), (at, look(path))))
            .collect();
        looks.extend(new);
        paths.iter().map(|path| looks[&**path].1.clone()).collect()
    }
}

impl Drop for Lookup {
    fn drop(&mut self) {
        let mut found = found();
        if let Some(last) = &mut *found {
            last.lookups -= 1;
            if last.lookups == 0 {
                *found = None;
            }
        }
    }
}

fn found() -> MutexGuard<'static, Option<Found>> {
    FOUND.lock().unwrap_or_else(PoisonError::into_inner)
}

fn first_changed<'a>(recorded: &'a [(String, String)], now: &[String]) -> Option<&'a str> {
    recorded
        .iter()
        .zip(now)
        .find(|((_, before), now)| before != *now)
        .map(|((path, _), _)| path.as_str())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use assert_fs::TempDir;
    use std::cell::Cell;
    use std::fs::write;

    fn dirs(temp: &TempDir) -> RecordingDirs {
        let root = temp.path().to_str().unwrap().to_string();
        RecordingDirs {
            home: format!("{root}/home"),
            data_dir: format!("{root}/data"),
            stamp_dir: format!("{root}/data/reads"),
            busy_dirs: vec![],
            workspace_root: root,
        }
    }

    fn record(inputs: &[(&str, &str)], probes: &[(&str, &str)]) -> Record {
        let owned = |pairs: &[(&str, &str)]| {
            pairs
                .iter()
                .map(|(a, b)| (a.to_string(), b.to_string()))
                .collect()
        };
        Record {
            inputs: owned(inputs),
            probes: owned(probes),
            ..Default::default()
        }
    }

    fn hash_of(content: &str) -> String {
        format!("hash:{}", crate::native::hasher::hash(content.as_bytes()))
    }

    #[test]
    fn a_file_holds_by_its_content_when_its_stat_is_another_checkouts() {
        let temp = TempDir::new().unwrap();
        write(temp.path().join("a"), "one").unwrap();
        let record = record(&[("a", &hash_of("one")), ("gone", "-")], &[]);

        assert!(Lookup::begin().holds(&record, &[], &dirs(&temp)).is_ok());

        write(temp.path().join("a"), "two").unwrap();
        assert_eq!(
            Lookup::begin().holds(&record, &[], &dirs(&temp)),
            Err("a changed".to_string())
        );
    }

    #[test]
    fn a_file_added_where_there_was_none_is_a_change() {
        let temp = TempDir::new().unwrap();
        write(temp.path().join("gone"), "").unwrap();
        let changed = Lookup::begin().holds(&record(&[("gone", "-")], &[]), &[], &dirs(&temp));
        assert_eq!(changed, Err("gone changed".to_string()));
        let probed = Lookup::begin().holds(&record(&[], &[("gone", "-")]), &[], &dirs(&temp));
        assert!(probed.unwrap_err().starts_with("gone was added"));
    }

    #[test]
    fn lookups_that_overlap_share_only_looks_made_since_each_began() {
        let temp = TempDir::new().unwrap();
        let dirs = dirs(&temp);
        let paths = [("shared-look".to_string(), String::new())];
        thread_local!(static LOOKS: Cell<usize> = const { Cell::new(0) });
        let look = |lookup: &Lookup| {
            lookup.look(
                &paths,
                &dirs,
                |found| &mut found.kinds,
                |_| {
                    LOOKS.set(LOOKS.get() + 1);
                    String::new()
                },
            );
        };
        // On this thread, so the count is only this test's.
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(1)
            .use_current_thread()
            .build()
            .unwrap();
        pool.install(|| {
            let (first, second) = (Lookup::begin(), Lookup::begin());
            look(&first);
            look(&second);
            assert_eq!(LOOKS.get(), 1);

            std::thread::sleep(std::time::Duration::from_millis(1));
            look(&Lookup::begin());
            assert_eq!(LOOKS.get(), 2);
        });
    }
}
