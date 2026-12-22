use std::collections::HashMap;
use std::sync::Arc;

use anyhow::*;
use tracing::{trace, trace_span};

use super::disk_expansion::{PathIndex, fold_files, match_file_map};
use super::once_cache::OnceCache;
use super::tracked_batch::TrackedBatch;
use crate::native::types::FileData;

/// Compute-once cache for project fileset hashes. Holds only the hash, so
/// retaining it for the TaskHasher lifetime stays O(projects), not O(files).
pub(crate) type ProjectFileSetCache = OnceCache<String>;

/// Compute-once cache for the matched file *indices* of a project fileset,
/// into that project's `project_file_map` vec. Persistable: 4 bytes/file and
/// references the immutable FileData snapshot, so it never goes stale (the
/// same guarantee `ProjectFileSetCache` relies on). Paths are expanded from it
/// per call and freed once handed to the input subscriber.
pub(crate) type ProjectFileIndicesCache = OnceCache<Vec<u32>>;

fn project_file_set_cache_key(project_name: &str, file_sets: &[String]) -> String {
    let mut sorted_file_sets: Vec<&str> = file_sets.iter().map(String::as_str).collect();
    sorted_file_sets.sort();

    format!(
        "{project_name}\0{}\0{}",
        sorted_file_sets.len(),
        sorted_file_sets.join("\0")
    )
}

fn project_files<'a>(
    project_name: &str,
    project_file_map: &'a HashMap<String, Vec<FileData>>,
) -> Result<&'a [FileData]> {
    project_file_map
        .get(project_name)
        .map(Vec::as_slice)
        .ok_or_else(|| anyhow!("project {} not found", project_name))
}

/// Hashes the files a project fileset matches, in path order.
/// Token resolution ({projectRoot}, {projectName}) is handled upstream by the HashPlanner,
/// so file_sets are expected to contain already-resolved paths.
pub fn hash_project_files(
    project_name: &str,
    file_sets: &[String],
    project_file_map: &HashMap<String, Vec<FileData>>,
) -> Result<String> {
    let _span = trace_span!("hash_project_files", project_name).entered();
    let indices = collect_project_file_indices(project_name, file_sets, project_file_map)?;
    trace!("collected_files: {:?}", indices.len());
    let files = project_files(project_name, project_file_map)?;
    Ok(fold_files(indices.iter().map(|&i| &files[i as usize])))
}

pub(crate) fn hash_project_files_cached(
    project_name: &str,
    file_sets: &[String],
    project_file_map: &HashMap<String, Vec<FileData>>,
    cache: &ProjectFileSetCache,
    batch: Option<&TrackedBatch>,
) -> Result<Arc<String>> {
    cache.get_or_try_init(project_file_set_cache_key(project_name, file_sets), || {
        let selected = batch.map(|b| b.select_indices(Some(project_name), file_sets));
        match selected.transpose()?.flatten() {
            Some((files, ids)) => Ok(fold_files(ids.iter().map(|&i| &files[i as usize]))),
            None => hash_project_files(project_name, file_sets, project_file_map),
        }
    })
}

/// The matched file paths of a project fileset, in path order (the same
/// order hashing folds them).
pub fn collect_project_file_paths(
    project_name: &str,
    file_sets: &[String],
    project_file_map: &HashMap<String, Vec<FileData>>,
) -> Result<Vec<String>> {
    let files = project_files(project_name, project_file_map)?;
    Ok(
        collect_project_file_indices(project_name, file_sets, project_file_map)?
            .into_iter()
            .map(|i| files[i as usize].file.clone())
            .collect(),
    )
}

/// The matched files of a project fileset, in path order.
pub(crate) fn collect_project_files<'a>(
    project_name: &str,
    file_sets: &[String],
    project_file_map: &'a HashMap<String, Vec<FileData>>,
) -> Result<Vec<&'a FileData>> {
    let files = project_files(project_name, project_file_map)?;
    Ok(
        collect_project_file_indices(project_name, file_sets, project_file_map)?
            .into_iter()
            .map(|i| &files[i as usize])
            .collect(),
    )
}

/// The matched file indices of a project fileset, into `project_file_map[project_name]`,
/// in the path order `collect_project_file_paths` yields.
fn collect_project_file_indices(
    project_name: &str,
    file_sets: &[String],
    project_file_map: &HashMap<String, Vec<FileData>>,
) -> Result<Vec<u32>> {
    let files = project_files(project_name, project_file_map)?;
    match_file_map(file_sets, files, &PathIndex::new(files))
}

fn collect_project_file_indices_cached(
    project_name: &str,
    file_sets: &[String],
    project_file_map: &HashMap<String, Vec<FileData>>,
    cache: &ProjectFileIndicesCache,
    batch: Option<&TrackedBatch>,
) -> Result<Arc<Vec<u32>>> {
    cache.get_or_try_init(project_file_set_cache_key(project_name, file_sets), || {
        let selected = batch.map(|b| b.select_indices(Some(project_name), file_sets));
        match selected.transpose()?.flatten() {
            Some((_, ids)) => Ok(ids),
            None => collect_project_file_indices(project_name, file_sets, project_file_map),
        }
    })
}

/// Expands the cached matched-file indices into owned paths. Only the compact
/// indices persist in `cache`; the returned paths are transient and freed by
/// the caller once handed to the input subscriber.
pub(crate) fn collect_project_file_paths_cached(
    project_name: &str,
    file_sets: &[String],
    project_file_map: &HashMap<String, Vec<FileData>>,
    cache: &ProjectFileIndicesCache,
    batch: Option<&TrackedBatch>,
) -> Result<Vec<String>> {
    let indices = collect_project_file_indices_cached(
        project_name,
        file_sets,
        project_file_map,
        cache,
        batch,
    )?;
    let files = project_files(project_name, project_file_map)?;
    Ok(indices
        .iter()
        .map(|&i| files[i as usize].file.clone())
        .collect())
}

#[cfg(test)]
mod tests {
    use crate::native::hasher::hash;

    use super::*;
    use std::collections::HashMap;

    // A path with no glob pattern means that file, or that directory and
    // everything under it, whether the entries are expanded from the file map
    // or from the disk. The two sources answer "is this a file" differently,
    // so this is what stops them drifting apart.
    #[test]
    fn a_directory_entry_means_the_same_on_both_roads() {
        use crate::native::tasks::hashing::hashers::disk_expansion::tests::expand_files;
        use assert_fs::TempDir;
        use assert_fs::prelude::*;

        let temp = TempDir::new().unwrap();
        // `@`, `+` and `,` are ordinary characters in a path. A directory
        // named with one used to expand on the disk road and match nothing on
        // the file map road, because the two disagreed on what a pattern is.
        let mut files = vec![
            "libs/x/src/a.ts",
            "libs/x/src/nested/b.ts",
            "libs/x/src/@types/c.d.ts",
            "libs/x/src/+state/d.ts",
            "libs/x/src/co,ma/e.ts",
            "libs/x/src/bra]cket/f.ts",
            "libs/x/src/paren)/g.ts",
            "libs/x/other.ts",
        ];
        // Windows forbids `|` in a file name.
        if cfg!(unix) {
            files.push("libs/x/src/pi|pe/h.ts");
        }
        for file in &files {
            temp.child(file).write_str(file).unwrap();
        }
        let mut file_map = HashMap::new();
        file_map.insert(
            "x".to_string(),
            files
                .iter()
                .map(|file| FileData {
                    file: (*file).into(),
                    hash: Default::default(),
                })
                .collect::<Vec<_>>(),
        );

        let mut groups: Vec<&[&str]> = vec![
            &["libs/x/src"],
            &["libs/x/src/"],
            &["libs/x/src/**/*"],
            &["libs/x/other.ts"],
            &["libs/x/src/@types"],
            &["libs/x/src/+state"],
            &["libs/x/src/co,ma"],
            &["libs/x/src/bra]cket"],
            &["libs/x/src/paren)"],
            // A negation naming a directory has to drop the same files.
            &["libs/x/src", "!libs/x/src/@types"],
            &["libs/x/src", "!libs/x/src/nested"],
        ];
        if cfg!(unix) {
            groups.push(&["libs/x/src/pi|pe"]);
        }
        for group in groups {
            let entries: Vec<String> = group.iter().map(|g| (*g).to_string()).collect();
            let tracked = collect_project_file_paths("x", &entries, &file_map).unwrap();
            let from_disk = expand_files(temp.path(), &entries).unwrap().files;
            assert_eq!(tracked, from_disk, "{group:?}");
            assert!(!tracked.is_empty(), "{group:?} matched nothing at all");
        }

        // A path that is not there matches nothing on either road, rather
        // than one road inventing an entry for it.
        for missing in ["libs/x/src/absent", "libs/x/absent.ts"] {
            let entries = vec![missing.to_string()];
            assert!(
                collect_project_file_paths("x", &entries, &file_map)
                    .unwrap()
                    .is_empty(),
                "{missing}"
            );
            assert!(
                expand_files(temp.path(), &entries)
                    .unwrap()
                    .files
                    .is_empty(),
                "{missing}"
            );
        }
    }

    #[test]
    fn test_collect_files() {
        let proj_name = "test_project";
        // Tokens are pre-resolved by the HashPlanner before reaching these functions
        let file_sets = &[
            "!test/root/**/?(*.)+(spec|test).[jt]s?(x)?(.snap)".to_string(),
            "test/root/**/*".to_string(),
        ];
        let mut file_map = HashMap::new();
        let tsfile_1 = FileData {
            file: "test/root/test1.ts".into(),
            hash: Default::default(),
        };
        let testfile_1 = FileData {
            file: "test/root/test.spec.ts".into(),
            hash: Default::default(),
        };
        let tsfile_2 = FileData {
            file: "test/root/src/module/test3.ts".into(),
            hash: Default::default(),
        };
        let testfile_2 = FileData {
            file: "test/root/test.spec.tsx.snap".into(),
            hash: Default::default(),
        };
        file_map.insert(
            String::from(proj_name),
            vec![
                tsfile_1.clone(),
                testfile_1.clone(),
                tsfile_2.clone(),
                testfile_2.clone(),
            ],
        );

        let result = collect_project_file_paths(proj_name, file_sets, &file_map).unwrap();

        assert_eq!(result, vec![tsfile_2.file.clone(), tsfile_1.file.clone()]);

        let result =
            collect_project_file_paths(proj_name, &["!test/root/**/*.spec.ts".into()], &file_map)
                .unwrap();
        assert_eq!(
            result,
            vec![
                tsfile_2.file.clone(),
                /* testfile_2 is included because it ends with spectsx.snap */
                testfile_2.file.clone(),
                tsfile_1.file.clone(),
            ]
        );
    }

    #[test]
    fn should_hash_deterministically() {
        let proj_name = "test_project";
        let file_sets = &[
            "!test/root/**/?(*.)+(spec|test).[jt]s?(x)?(.snap)".to_string(),
            "test/root/**/*".to_string(),
        ];
        let mut file_map = HashMap::new();
        let file_data1 = FileData {
            file: "test/root/test1.ts".into(),
            hash: "file_data1".into(),
        };
        let file_data2 = FileData {
            file: "test/root/test.spec.ts".into(),
            hash: "file_data2".into(),
        };
        let file_data3 = FileData {
            file: "test/root/test3.ts".into(),
            hash: "file_data3".into(),
        };
        let file_data4 = FileData {
            file: "test/root/test.spec.tsx.snap".into(),
            hash: "file_data4".into(),
        };
        file_map.insert(
            String::from(proj_name),
            vec![
                file_data1.clone(),
                file_data2.clone(),
                file_data3.clone(),
                file_data4.clone(),
            ],
        );
        let result = hash_project_files(proj_name, file_sets, &file_map).unwrap();
        assert_eq!(
            result,
            hash(
                &[
                    file_data1.file.as_bytes(),
                    file_data1.hash.as_bytes(),
                    file_data3.file.as_bytes(),
                    file_data3.hash.as_bytes()
                ]
                .concat()
            )
        );
    }

    #[test]
    fn should_hash_projects_with_root_as_dot() {
        let proj_name = "test_project";
        // Having "." as the project root means a standalone project.
        // The HashPlanner strips "{projectRoot}/" entirely for these projects,
        // so file_sets arrive here with bare glob patterns.
        let file_sets = &[
            "!**/?(*.)+(spec|test).[jt]s?(x)?(.snap)".to_string(),
            "**/*".to_string(),
        ];
        let mut file_map = HashMap::new();
        let file_data1 = FileData {
            file: "test/root/test1.ts".into(),
            hash: "file_data1".into(),
        };
        let file_data2 = FileData {
            file: "test/root/test.spec.ts".into(),
            hash: "file_data2".into(),
        };
        let file_data3 = FileData {
            file: "test/root/test3.ts".into(),
            hash: "file_data3".into(),
        };
        let file_data4 = FileData {
            file: "test/root/test.spec.tsx.snap".into(),
            hash: "file_data4".into(),
        };
        file_map.insert(
            String::from(proj_name),
            vec![
                file_data1.clone(),
                file_data2.clone(),
                file_data3.clone(),
                file_data4.clone(),
            ],
        );
        let result = hash_project_files(proj_name, file_sets, &file_map).unwrap();
        assert_eq!(
            result,
            hash(
                &[
                    file_data1.file.as_bytes(),
                    file_data1.hash.as_bytes(),
                    file_data3.file.as_bytes(),
                    file_data3.hash.as_bytes(),
                ]
                .concat()
            )
        );
    }

    #[test]
    fn should_collect_file_paths_in_path_order() {
        let proj_name = "test_project";
        let file_sets = &["!test/root/**/*.spec.ts".to_string()];
        let mut file_map = HashMap::new();
        file_map.insert(
            String::from(proj_name),
            vec![
                FileData {
                    file: "test/root/test3.ts".into(),
                    hash: "file_data3".into(),
                },
                FileData {
                    file: "test/root/test.spec.ts".into(),
                    hash: "file_data2".into(),
                },
                FileData {
                    file: "test/root/test1.ts".into(),
                    hash: "file_data1".into(),
                },
            ],
        );

        let paths = collect_project_file_paths(proj_name, file_sets, &file_map).unwrap();
        assert_eq!(paths, vec!["test/root/test1.ts", "test/root/test3.ts"]);
    }

    #[test]
    fn indices_expand_to_the_same_paths_as_direct_collection() {
        let proj_name = "test_project";
        let file_sets = &["!test/root/**/*.spec.ts".to_string()];
        let mut file_map = HashMap::new();
        file_map.insert(
            String::from(proj_name),
            vec![
                FileData {
                    file: "test/root/test1.ts".into(),
                    hash: "file_data1".into(),
                },
                FileData {
                    file: "test/root/test.spec.ts".into(),
                    hash: "file_data2".into(),
                },
                FileData {
                    file: "test/root/test3.ts".into(),
                    hash: "file_data3".into(),
                },
            ],
        );

        let indices = collect_project_file_indices(proj_name, file_sets, &file_map).unwrap();
        // Positions of the non-spec files within the project vec.
        assert_eq!(indices, vec![0, 2]);

        let files = &file_map[proj_name];
        let expanded: Vec<String> = indices
            .iter()
            .map(|&i| files[i as usize].file.clone())
            .collect();
        let direct = collect_project_file_paths(proj_name, file_sets, &file_map).unwrap();
        assert_eq!(expanded, direct);
    }

    #[test]
    fn should_cache_by_project_and_fileset_combo_regardless_of_order() {
        let proj_name = "test_project";
        let first_file_sets = &[
            "test/root/**/*".to_string(),
            "!test/root/**/*.spec.ts".to_string(),
        ];
        let second_file_sets = &[
            "!test/root/**/*.spec.ts".to_string(),
            "test/root/**/*".to_string(),
        ];
        let mut file_map = HashMap::new();
        file_map.insert(
            String::from(proj_name),
            vec![
                FileData {
                    file: "test/root/test1.ts".into(),
                    hash: "file_data1".into(),
                },
                FileData {
                    file: "test/root/test.spec.ts".into(),
                    hash: "file_data2".into(),
                },
            ],
        );

        let cache = ProjectFileSetCache::new();
        let first =
            hash_project_files_cached(proj_name, first_file_sets, &file_map, &cache, None).unwrap();
        let second =
            hash_project_files_cached(proj_name, second_file_sets, &file_map, &cache, None)
                .unwrap();

        assert_eq!(cache.len(), 1);
        assert!(Arc::ptr_eq(&first, &second));

        let indices_cache = ProjectFileIndicesCache::new();
        let first = collect_project_file_indices_cached(
            proj_name,
            first_file_sets,
            &file_map,
            &indices_cache,
            None,
        )
        .unwrap();
        let second = collect_project_file_indices_cached(
            proj_name,
            second_file_sets,
            &file_map,
            &indices_cache,
            None,
        )
        .unwrap();

        assert_eq!(indices_cache.len(), 1);
        assert!(Arc::ptr_eq(&first, &second));

        // Paths expand identically regardless of which fileset ordering asks for them.
        let paths_first = collect_project_file_paths_cached(
            proj_name,
            first_file_sets,
            &file_map,
            &indices_cache,
            None,
        )
        .unwrap();
        let paths_second = collect_project_file_paths_cached(
            proj_name,
            second_file_sets,
            &file_map,
            &indices_cache,
            None,
        )
        .unwrap();
        assert_eq!(paths_first, paths_second);
    }
}
