use super::*;
use crate::native::db::initialize::initialize_db;
use crate::native::ultracache::Entries;
use serde_json::{Value as Json, json};
use sha2::{Digest, Sha256};
use std::fs;
use tempfile::TempDir;

fn store(dir: &TempDir) -> UltracacheConfigurationStore {
    let conn = initialize_db(&dir.path().join("store.db")).unwrap();
    UltracacheConfigurationStore::new(&External::new(Arc::new(Mutex::new(conn)))).unwrap()
}

fn import(
    store: &UltracacheConfigurationStore,
    commit: &str,
    json: &str,
) -> napi::Result<UltracacheConfigurations, String> {
    store.import_set(UltracacheConfigurationImportOptions {
        requested_commit: commit.into(),
        configurations_json: json.into(),
        hash_folder_state: None,
    })
}

fn object(dir: &TempDir, bytes: &[u8]) -> String {
    let sha = format!("{:x}", Sha256::digest(bytes));
    fs::write(dir.path().join(format!("{sha}.json")), bytes).unwrap();
    sha
}

fn import_files(
    store: &UltracacheConfigurationStore,
    dir: &TempDir,
    manifest: &Json,
) -> napi::Result<UltracacheConfigurations, String> {
    let path = dir.path().join("manifest.json");
    fs::write(&path, serde_json::to_vec(manifest).unwrap()).unwrap();
    store.import_files(
        "head".into(),
        path.to_str().unwrap().into(),
        dir.path().to_str().unwrap().into(),
    )
}

fn inputs<'a>(entries: &'a Entries, task: &str) -> Vec<&'a str> {
    entries.tasks[task]
        .inputs
        .iter()
        .map(|&glob| &*entries.globs[glob as usize])
        .collect()
}

fn task(artifact: &str) -> Json {
    json!({"project":"p","commit":"parent","artifactId":artifact})
}

#[test]
fn legacy_imports_share_lists_and_each_version_stays_pinned() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    let first = import(
        &db,
        "head",
        r#"{
        "a":{"commit":"parent","inputs":["shared","a","a"],"outputs":["dist/a"],"includeUnstableFiles":false},
        "b":{"commit":"head","inputs":["a","shared"],"extra":true,"includeUnstableFiles":false}
    }"#,
    )
    .unwrap();
    let pinned = first.resolution().fetched_at;
    // The existing version may even be ahead of the wall clock.
    db.db
        .lock()
        .unwrap()
        .execute(
            "UPDATE io_snapshot_compact_versions SET fetched_at = ?1",
            [pinned + 1000],
        )
        .unwrap();
    let reopened = db.get_version("head".into(), pinned + 1000).unwrap();
    let latest = import(
        &db,
        "head",
        r#"{"a":{"commit":"head","inputs":["different"]}}"#,
    )
    .unwrap();
    assert_eq!(latest.resolution().fetched_at, pinned + 1001);
    assert_eq!(db.get("head".into()).unwrap().resolution().tasks, 1);
    let old = reopened.entries_for(&["a", "b", "c"]).unwrap();
    assert_eq!(old.tasks.len(), 2);
    assert_eq!(old.tasks["a"].include_unstable_files, Some(false));
    assert_eq!(old.tasks["b"].include_unstable_files, Some(false));
    assert_eq!(
        latest.entries_for(&["a"]).unwrap().tasks["a"].include_unstable_files,
        None
    );
    assert!(Arc::ptr_eq(&old.tasks["a"].inputs, &old.tasks["b"].inputs));
    assert_eq!(inputs(&old, "a"), ["a", "shared"]);
    assert!(latest.entries_for(&["b"]).unwrap().tasks.is_empty());
    assert!(db.get_version("other".into(), pinned + 1000).is_none());

    // Missing ids and hydrated artifacts are cached per handle.
    db.db
        .lock()
        .unwrap()
        .execute("DELETE FROM io_snapshot_compact_tasks", [])
        .unwrap();
    assert!(Arc::ptr_eq(
        &reopened.entries_for(&["b"]).unwrap().tasks["b"].inputs,
        &old.tasks["a"].inputs
    ));
    assert_eq!(reopened.cached_counts(), (3, 1, 2));
}

#[test]
fn a_glob_loaded_later_still_sorts_before_an_earlier_one() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    let stored = import(
        &db,
        "head",
        r#"{"first":{"commit":"head","inputs":["b"]},"second":{"commit":"head","inputs":["b","!a"]}}"#,
    )
    .unwrap();
    let first = stored.entries_for(&["first"]).unwrap();
    let second = stored.entries_for(&["second"]).unwrap();
    // "b" got the lower index by loading first; "!a" has the lower text order.
    assert_eq!(
        first.tasks["first"].inputs[0],
        second.tasks["second"].inputs[1]
    );
    assert!(second.tasks["second"].inputs[0] > second.tasks["second"].inputs[1]);
    assert_eq!(inputs(&second, "second"), ["!a", "b"]);
}

#[test]
fn reads_pre_dictionary_json_rows_and_reports_corruption() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    let pin = current_timestamp_millis() - 1000;
    let conn = db.db.lock().unwrap();
    conn.execute(
        "INSERT INTO io_snapshot_versions VALUES ('head', ?1, 3)",
        [pin],
    )
    .unwrap();
    for (task, row) in [
        ("a", r#"{"commit":"parent","inputs":["a","shared"]}"#),
        ("b", r#"{"commit":"head","inputs":["shared"]}"#),
        ("bad", "{"),
    ] {
        conn.execute(
            "INSERT INTO io_snapshot_entries VALUES ('head', ?1, ?2, ?3)",
            params![pin, task, row],
        )
        .unwrap();
    }
    drop(conn);
    let old = db.get("head".into()).unwrap();
    assert_eq!(old.resolution().fetched_at, pin);
    let first = old.entries_for(&["a"]).unwrap();
    let next = old.entries_for(&["b"]).unwrap();
    assert_eq!(inputs(&first, "a"), ["a", "shared"]);
    assert_eq!(first.tasks["a"].inputs[1], next.tasks["b"].inputs[0]);
    assert!(old.entries_for(&["bad"]).is_err());
    let fresh = import(&db, "head", "{}").unwrap();
    assert!(fresh.resolution().fetched_at > pin);
    assert!(db.get_version("head".into(), pin).is_some());
    db.db
        .lock()
        .unwrap()
        .execute("UPDATE io_snapshot_versions SET tasks = 'bad'", [])
        .unwrap();
    assert!(db.get_version("head".into(), pin).is_none());
    assert!(db.get("head".into()).is_some());
}

#[test]
fn refuses_a_pin_that_a_legacy_writer_reused_for_another_version() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    let pin = import(&db, "head", "{}").unwrap().resolution().fetched_at;
    db.db
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO io_snapshot_versions VALUES ('head', ?1, 0)",
            [pin],
        )
        .unwrap();
    assert!(db.get_version("head".into(), pin).is_none());
    assert!(db.get("head".into()).is_none());
}

#[test]
fn rejects_invalid_legacy_responses_before_writing() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    for payload in [
        "{",
        r#"{"task":{"commit":"head","inputs":{}}}"#,
        r#"{"task":{"commit":"head","inputs":[],"includeUnstableFiles":"false"}}"#,
    ] {
        assert_eq!(
            import(&db, "head", payload).err().unwrap().status,
            "INVALID_RESPONSE"
        );
    }
    assert!(db.get("head".into()).is_none());
}

#[test]
fn opening_an_existing_compact_store_preserves_its_configurations() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    let old = import(&db, "head", r#"{"p":{"commit":"head","inputs":["a"]}}"#).unwrap();
    // Simulate a v7 database created before recordings could specify this option.
    db.db
        .lock()
        .unwrap()
        .execute_batch(
            "DROP TRIGGER io_snapshot_delete_artifact_settings;
         DROP TABLE io_snapshot_compact_artifact_settings;",
        )
        .unwrap();
    let reopened = store(&dir);
    let warm = reopened.get("head".into()).unwrap();
    assert_eq!(warm.resolution().fetched_at, old.resolution().fetched_at);
    let entries = warm.entries_for(&["p"]).unwrap();
    assert_eq!(inputs(&entries, "p"), ["a"]);
    assert_eq!(entries.tasks["p"].include_unstable_files, None);
}

#[test]
fn the_artifact_policy_is_part_of_its_identity_and_stays_pinned() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    let plain = br#"{"inputs":["a"],"outputs":[]}"#;
    let off = br#"{"inputs":["a"],"outputs":[],"includeUnstableFiles":false}"#;
    let on = br#"{"inputs":["a"],"outputs":[],"includeUnstableFiles":true}"#;
    let plain_id = object(&dir, plain);
    let off_id = object(&dir, off);
    let on_id = object(&dir, on);
    let mut manifest = json!({
        "enabled": true, "updatedAt": 1,
        "tasks": {"a": task(&off_id), "b": task(&on_id), "c": task(&plain_id), "d": task(&off_id)},
        "artifacts": {
            &off_id: {"sizeBytes": off.len()},
            &on_id: {"sizeBytes": on.len()},
            &plain_id: {"sizeBytes": plain.len()}
        }
    });
    let first = import_files(&db, &dir, &manifest).unwrap().resolution();
    manifest["tasks"]["a"] = task(&on_id);
    let second = import_files(&db, &dir, &manifest).unwrap().resolution();
    assert!(second.fetched_at > first.fetched_at);

    let worker = store(&dir);
    let warm = worker.get("head".into()).unwrap();
    let pinned = worker.get_version("head".into(), first.fetched_at).unwrap();
    let entries = pinned.entries_for(&["a", "b", "c", "d"]).unwrap();
    // Four tasks share three configurations and one glob.
    assert_eq!(pinned.cached_counts(), (4, 3, 1));
    assert!(Arc::ptr_eq(
        &entries.tasks["a"].inputs,
        &entries.tasks["d"].inputs
    ));
    assert_eq!(entries.tasks["a"].include_unstable_files, Some(false));
    assert_eq!(entries.tasks["b"].include_unstable_files, Some(true));
    assert_eq!(entries.tasks["c"].include_unstable_files, None);
    assert_eq!(
        warm.entries_for(&["a"]).unwrap().tasks["a"].include_unstable_files,
        Some(true)
    );
}

#[test]
fn compact_checksums_cover_the_optional_flag_in_both_encodings() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    let page = br#"{"a":0,"out":1}"#;
    let page_id = object(&dir, page);
    let mut previous: Option<String> = None;
    for (flag, suffix) in [
        (None, ""),
        (Some(false), r#","includeUnstableFiles":false"#),
        (Some(true), r#","includeUnstableFiles":true"#),
    ] {
        let plain = format!(r#"{{"inputs":["a"],"outputs":["out"]{suffix}}}"#);
        let compact = format!(r#"{{"inputs":[0],"outputs":[1]{suffix}}}"#);
        let logical = format!("{:x}", Sha256::digest(plain.as_bytes()));
        let checksum = object(&dir, compact.as_bytes());
        let manifest = |id: &str| {
            json!({
                "enabled": true, "updatedAt": 1, "tasks": {"p": task(id)},
                "artifacts": {id: {"storageVersion": 3, "objectChecksum": checksum,
                  "sizeBytes": compact.len(), "dictionaryPageIds": [page_id]}},
                "dictionaryPages": {&page_id: {"sizeBytes": page.len()}}
            })
        };
        if let Some(old_id) = &previous {
            // Valid object checksum, but the logical id names a different policy.
            let err = import_files(&db, &dir, &manifest(old_id)).err().unwrap();
            assert!(err.reason.contains("logical artifact checksum mismatch"));
        }
        let handle = import_files(&db, &dir, &manifest(&logical)).unwrap();
        let entries = handle.entries_for(&["p"]).unwrap();
        assert_eq!(inputs(&entries, "p"), ["a"]);
        assert_eq!(entries.tasks["p"].include_unstable_files, flag);
        previous = Some(logical);
    }
}

#[test]
fn imports_a_large_mixed_bundle_once_and_reopens_only_the_requested_globs() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    let page = br#"{"a":1,"!*.bad":9,"dist/out":11,"unrelated":20}"#;
    let page_id = object(&dir, page);
    let compact = br#"{"inputs":[9,1],"outputs":[11]}"#;
    let compact_id = object(&dir, compact);
    let logical = format!(
        "{:x}",
        Sha256::digest(br#"{"inputs":["!*.bad","a"],"outputs":["dist/out"]}"#)
    );
    let v2 = br#"{"inputs":["unrelated","a"],"outputs":["elsewhere"]}"#;
    let v2_id = object(&dir, v2);
    let empty = br#"{"inputs":[],"outputs":[]}"#;
    let empty_id = object(&dir, empty);
    let mut manifest = json!({
        "enabled":true, "updatedAt":42, "tasks":{"v2":task(&v2_id), "empty":task(&empty_id)},
        "artifacts":{
            &logical: {"sizeBytes":compact.len(),"storageVersion":3,"objectChecksum":compact_id,"dictionaryPageIds":[page_id]},
            &v2_id: {"sizeBytes":v2.len()},
            &empty_id: {"sizeBytes":empty.len(),"storageVersion":3,"objectChecksum":empty_id}
        },
        "dictionaryPages":{&page_id: {"sizeBytes":page.len()}}
    });
    let tasks = manifest["tasks"].as_object_mut().unwrap();
    let ids: Vec<_> = (0..40_000).map(|i| format!("p{i}:build")).collect();
    for id in &ids {
        tasks.insert(id.clone(), task(&logical));
    }
    let imported = import_files(&db, &dir, &manifest).unwrap();
    assert_eq!(imported.resolution().tasks, 40_002);
    assert_eq!(imported.cached_counts(), (0, 0, 0));
    fs::remove_file(dir.path().join(format!("{page_id}.json"))).unwrap();
    let worker = store(&dir)
        .get_version("head".into(), imported.resolution().fetched_at)
        .unwrap();
    let one = worker.entries_for(&["p0:build"]).unwrap();
    assert_eq!(inputs(&one, "p0:build"), ["!*.bad", "a"]);
    assert_eq!(worker.cached_counts(), (1, 1, 2));
    let other = worker.entries_for(&["v2", "empty"]).unwrap();
    assert!(other.tasks["empty"].inputs.is_empty());
    assert_eq!(inputs(&other, "v2"), ["a", "unrelated"]);
    assert_eq!(one.tasks["p0:build"].inputs[1], other.tasks["v2"].inputs[0]);
    assert_eq!(worker.cached_counts(), (3, 3, 3));
    let many = worker
        .entries_for(&ids.iter().map(String::as_str).collect::<Vec<_>>())
        .unwrap();
    assert_eq!(many.tasks.len(), 40_000);
    assert!(
        many.tasks
            .values()
            .all(|entry| Arc::ptr_eq(&entry.inputs, &one.tasks["p0:build"].inputs))
    );
    assert_eq!(worker.cached_counts(), (40_002, 3, 3));
}

#[test]
fn importing_a_commits_newest_bundle_again_reuses_it_without_reading_its_objects() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    let config = br#"{"inputs":["a"],"outputs":[]}"#;
    let id = object(&dir, config);
    let manifest = |updated_at: u32| {
        json!({"enabled":true,"updatedAt":updated_at,
        "tasks":{"p":task(&id)},"artifacts":{&id:{"sizeBytes":config.len()}}})
    };
    let pin = |manifest: &Json| {
        import_files(&db, &dir, manifest)
            .unwrap()
            .resolution()
            .fetched_at
    };
    let first = pin(&manifest(1));
    fs::remove_file(dir.path().join(format!("{id}.json"))).unwrap();
    let again = import_files(&db, &dir, &manifest(1)).unwrap();
    assert_eq!(again.resolution().fetched_at, first);
    assert_eq!(again.resolution().tasks, 1);
    assert!(import_files(&db, &dir, &manifest(2)).is_err());
    let path = dir.path().join("manifest.json");
    let other_commit = |db: &UltracacheConfigurationStore| {
        db.import_files(
            "other".into(),
            path.to_str().unwrap().into(),
            dir.path().to_str().unwrap().into(),
        )
    };
    fs::write(&path, serde_json::to_vec(&manifest(1)).unwrap()).unwrap();
    assert!(other_commit(&db).is_err());
    object(&dir, config);
    assert!(other_commit(&db).is_ok());

    let second = pin(&manifest(2));
    assert!(second > first);
    let third = pin(&manifest(1));
    assert!(third > second);
    assert_eq!(pin(&manifest(1)), third);
    db.db
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO io_snapshot_versions VALUES ('head', ?1, 0)",
            [third + 1],
        )
        .unwrap();
    assert!(pin(&manifest(1)) > third + 1);
}

#[test]
fn publishing_deletes_the_versions_fetched_more_than_a_day_before() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    let config = br#"{"inputs":["a"],"outputs":[],"includeUnstableFiles":false}"#;
    let id = object(&dir, config);
    let manifest = json!({"enabled":true,"updatedAt":1,
        "tasks":{"p":task(&id)},"artifacts":{&id:{"sizeBytes":config.len()}}});
    let pin = import_files(&db, &dir, &manifest)
        .unwrap()
        .resolution()
        .fetched_at
        - (RETENTION_MILLIS + 1);
    import(&db, "kept", r#"{"p":{"commit":"kept","inputs":["a"]}}"#).unwrap();
    {
        let conn = db.db.lock().unwrap();
        conn.execute(
            "UPDATE io_snapshot_compact_versions SET fetched_at = fetched_at - ?1 WHERE commit_sha = 'head'",
            [RETENTION_MILLIS + 1],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO io_snapshot_versions VALUES ('legacy', 3, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO io_snapshot_entries VALUES ('legacy', 3, 'p', '{}')",
            [],
        )
        .unwrap();
    }
    // Too old to start a run from, and still there for a run that pinned it.
    assert!(db.get("head".into()).is_none());
    assert!(db.get_version("head".into(), pin).is_some());
    assert!(db.get_version("legacy".into(), 3).is_some());

    import(&db, "next", "{}").unwrap();
    assert!(db.get_version("head".into(), pin).is_none());
    assert!(db.get_version("legacy".into(), 3).is_none());
    let rows: Vec<i64> = [
        "io_snapshot_compact_versions",
        "io_snapshot_compact_tasks",
        "io_snapshot_compact_artifacts",
        "io_snapshot_compact_globs",
        "io_snapshot_compact_manifests",
        "io_snapshot_compact_artifact_settings",
        "io_snapshot_versions",
        "io_snapshot_entries",
    ]
    .iter()
    .map(|table| {
        db.db
            .lock()
            .unwrap()
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap()
            .unwrap()
    })
    .collect();
    assert_eq!(rows, [2, 1, 1, 1, 0, 0, 0, 0]);
}

#[test]
fn imports_a_bundle_again_once_its_stored_set_is_half_way_to_expiring() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    let config = br#"{"inputs":["a"],"outputs":[]}"#;
    let id = object(&dir, config);
    let manifest = json!({"enabled":true,"updatedAt":1,
        "tasks":{"p":task(&id)},"artifacts":{&id:{"sizeBytes":config.len()}}});
    let first = import_files(&db, &dir, &manifest)
        .unwrap()
        .resolution()
        .fetched_at;
    let age = |millis: i64| {
        db.db
            .lock()
            .unwrap()
            .execute(
                "UPDATE io_snapshot_compact_versions SET fetched_at = ?1",
                [first - millis],
            )
            .unwrap();
    };
    age(RETENTION_MILLIS / 2 - 60_000);
    let reused = import_files(&db, &dir, &manifest).unwrap();
    assert_eq!(
        reused.resolution().fetched_at,
        first - (RETENTION_MILLIS / 2 - 60_000)
    );
    age(RETENTION_MILLIS / 2 + 1);
    let fresh = import_files(&db, &dir, &manifest).unwrap();
    assert!(fresh.resolution().fetched_at >= first);
}

#[test]
fn a_version_dated_in_the_future_does_not_expire_other_commits() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    import(&db, "kept", r#"{"p":{"commit":"kept","inputs":["a"]}}"#).unwrap();
    import(&db, "skewed", "{}").unwrap();
    db.db
        .lock()
        .unwrap()
        .execute(
            "UPDATE io_snapshot_compact_versions SET fetched_at = fetched_at + ?1 WHERE commit_sha = 'skewed'",
            [RETENTION_MILLIS * 2],
        )
        .unwrap();
    import(&db, "skewed", "{}").unwrap();
    assert!(db.get("kept".into()).is_some());
}

#[test]
fn rejects_corrupt_objects_references_and_versions_atomically() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    let existing = import(&db, "head", "{}").unwrap().resolution().fetched_at;
    let page = br#"{"glob":0}"#;
    let page_id = object(&dir, page);
    let logical = format!(
        "{:x}",
        Sha256::digest(br#"{"inputs":["glob"],"outputs":[]}"#)
    );
    let wire = br#"{"inputs":[0],"outputs":[]}"#;
    let checksum = object(&dir, wire);
    let artifact = json!({"storageVersion":3,"objectChecksum":checksum,"sizeBytes":wire.len(),"dictionaryPageIds":[page_id]});
    let base = json!({"enabled":true,"updatedAt":1,"tasks":{"p":task(&logical)},"artifacts":{&logical:artifact},"dictionaryPages":{&page_id:{"sizeBytes":page.len()}}});
    let reject = |manifest: &Json| {
        assert_eq!(
            import_files(&db, &dir, manifest).err().unwrap().status,
            "INVALID_RESPONSE"
        );
        assert_eq!(
            db.get("head".into()).unwrap().resolution().fetched_at,
            existing
        );
    };
    for (field, value) in [
        ("storageVersion", json!(4)),
        ("sizeBytes", json!(wire.len() + 1)),
        ("objectChecksum", json!("../bad")),
        ("objectChecksum", Json::Null),
        ("dictionaryPageIds", json!([])),
        ("dictionaryPageIds", json!(["0".repeat(64)])),
    ] {
        let mut bad = base.clone();
        bad["artifacts"][&logical][field] = value;
        reject(&bad);
    }
    let mut missing = base.clone();
    missing["tasks"]["p"] = task(&"a".repeat(64));
    reject(&missing);
    for wrong_page in [
        br#"{"wrong":0}"#.as_slice(),
        br#"{"glob":0,"other":0}"#,
        br#"{"glob":1,"glob":0}"#,
        br#"{"glob":-1}"#,
    ] {
        let other = object(&dir, wrong_page);
        let mut bad = base.clone();
        bad["artifacts"][&logical]["dictionaryPageIds"] = json!([other]);
        bad["dictionaryPages"] = json!({other:{"sizeBytes":wrong_page.len()}});
        reject(&bad);
    }
    let mut bad_output = base.clone();
    let bytes = br#"{"inputs":[0],"outputs":[10]}"#;
    bad_output["artifacts"][&logical]["objectChecksum"] = json!(object(&dir, bytes));
    bad_output["artifacts"][&logical]["sizeBytes"] = json!(bytes.len());
    reject(&bad_output);
    fs::write(
        dir.path().join(format!("{checksum}.json")),
        vec![b' '; wire.len()],
    )
    .unwrap();
    reject(&base);
    object(&dir, wire);
    fs::write(
        dir.path().join(format!("{page_id}.json")),
        vec![b' '; page.len()],
    )
    .unwrap();
    reject(&base);
    object(&dir, page);
    assert!(import_files(&db, &dir, &base).is_ok());
}

#[test]
fn verifies_sparse_pages_conflicting_ids_and_configurations_longer_than_a_chunk() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    let v3 = |names: &[String], wire_ids: &[u32], pages: &[&[u8]]| {
        let logical = format!(
            "{:x}",
            Sha256::digest(json!({"inputs":names,"outputs":[]}).to_string())
        );
        let wire = json!({"inputs":wire_ids,"outputs":[]}).to_string();
        let page_ids: Vec<String> = pages.iter().map(|page| object(&dir, page)).collect();
        let sizes: serde_json::Map<String, Json> = page_ids
            .iter()
            .zip(pages)
            .map(|(id, page)| (id.clone(), json!({"sizeBytes":page.len()})))
            .collect();
        json!({"enabled":true,"updatedAt":1,"tasks":{"p":task(&logical)},
            "artifacts":{&logical:{"storageVersion":3,"objectChecksum":object(&dir, wire.as_bytes()),
                "sizeBytes":wire.len(),"dictionaryPageIds":page_ids}},
            "dictionaryPages":sizes})
    };
    let glob = ["glob".to_string()];

    let far = import_files(
        &db,
        &dir,
        &v3(&glob, &[5_000_000], &[br#"{"glob":5000000}"#]),
    );
    let far = far.unwrap().entries_for(&["p"]).unwrap();
    assert_eq!(inputs(&far, "p"), ["glob"]);

    let conflict = v3(&glob, &[0], &[br#"{"glob":0}"#, br#"{"other":0}"#]);
    assert!(
        import_files(&db, &dir, &conflict)
            .err()
            .unwrap()
            .reason
            .contains("conflicting Ultracache dictionary id")
    );

    let names: Vec<String> = (0..8_000).map(|i| format!("libs/p{i:05}/src/**")).collect();
    let page: serde_json::Map<String, Json> = names
        .iter()
        .enumerate()
        .map(|(id, name)| (name.clone(), json!(id)))
        .collect();
    let ids: Vec<u32> = (0..8_000).collect();
    let long = v3(&names, &ids, &[Json::Object(page).to_string().as_bytes()]);
    let stored = import_files(&db, &dir, &long).unwrap();
    assert_eq!(
        stored.entries_for(&["p"]).unwrap().tasks["p"].inputs.len(),
        8_000
    );
}

#[test]
fn a_broken_stored_reference_is_never_used_as_an_empty_input_list() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    let imported = import(&db, "head", r#"{"p":{"commit":"head","inputs":["input"]}}"#).unwrap();
    db.db
        .lock()
        .unwrap()
        .execute("DELETE FROM io_snapshot_compact_globs", [])
        .unwrap();
    assert!(imported.entries_for(&["p"]).is_err());
    db.db
        .lock()
        .unwrap()
        .execute("DELETE FROM io_snapshot_compact_artifacts", [])
        .unwrap();
    assert!(imported.entries_for(&["p"]).is_err());
}

#[test]
fn distinct_artifacts_intern_shared_page_strings_on_disk_and_in_the_worker() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    const SHARED: usize = 256;
    const ARTIFACTS: usize = 128;
    let common: Vec<_> = (0..SHARED)
        .map(|i| format!("!libs/shared/long/path/{i}/**"))
        .collect();
    let individual: Vec<_> = (0..ARTIFACTS).map(|i| format!("libs/p{i}/**")).collect();
    let page = |strings: &[String], offset: usize| {
        let entries: HashMap<&str, usize> = strings
            .iter()
            .enumerate()
            .map(|(i, glob)| (glob.as_str(), offset + i))
            .collect();
        let bytes = serde_json::to_vec(&entries).unwrap();
        (object(&dir, &bytes), json!({"sizeBytes":bytes.len()}))
    };
    let (common_id, common_page) = page(&common, 0);
    let (individual_id, individual_page) = page(&individual, SHARED);
    let mut manifest = json!({"enabled":true,"updatedAt":5,"tasks":{},"artifacts":{},
        "dictionaryPages":{&common_id:common_page,&individual_id:individual_page}});
    for (i, glob) in individual.iter().enumerate() {
        let strings: Vec<_> = common.iter().chain([glob]).collect();
        let logical = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&json!({"inputs":strings,"outputs":[]})).unwrap())
        );
        let ids: Vec<_> = (0..SHARED).chain([SHARED + i]).collect();
        let bytes = serde_json::to_vec(&json!({"inputs":ids,"outputs":[]})).unwrap();
        let checksum = object(&dir, &bytes);
        manifest["artifacts"][&logical] = json!({"storageVersion":3,"objectChecksum":checksum,
            "dictionaryPageIds":[&common_id,&individual_id],"sizeBytes":bytes.len()});
        manifest["tasks"][format!("p{i}")] = task(&logical);
    }
    let imported = import_files(&db, &dir, &manifest).unwrap();
    let counts: (i64, i64) = db.db.lock().unwrap().query_row(
        "SELECT (SELECT COUNT(*) FROM io_snapshot_compact_globs), SUM(length(inputs)) FROM io_snapshot_compact_artifacts",
        [], |row| Ok((row.get(0)?, row.get(1)?)),
    ).unwrap().unwrap();
    assert_eq!(
        counts,
        (
            (SHARED + ARTIFACTS) as i64,
            (4 * (SHARED + 1) * ARTIFACTS) as i64
        )
    );
    let reopened = store(&dir)
        .get_version("head".into(), imported.resolution().fetched_at)
        .unwrap();
    let a = reopened.entries_for(&["p0"]).unwrap();
    let b = reopened.entries_for(&["p1"]).unwrap();
    assert_eq!(reopened.cached_counts(), (2, 2, SHARED + 2));
    for i in 0..SHARED {
        assert_eq!(a.tasks["p0"].inputs[i], b.tasks["p1"].inputs[i]);
    }
}

#[test]
fn the_folder_state_switch_is_pinned_with_its_version() {
    let dir = tempfile::tempdir().unwrap();
    let db = store(&dir);
    let config = br#"{"inputs":["a"],"outputs":[]}"#;
    let id = object(&dir, config);
    let manifest = |switch: Option<bool>| {
        let mut manifest = json!({
            "enabled":true, "updatedAt":1, "tasks":{"p:lint":task(&id)},
            "artifacts":{&id: {"sizeBytes":config.len()}}
        });
        if let Some(on) = switch {
            manifest["hashFolderState"] = json!(on);
        }
        manifest
    };
    let on = import_files(&db, &dir, &manifest(Some(true))).unwrap();
    let off = import_files(&db, &dir, &manifest(Some(false))).unwrap();
    let absent = import_files(&db, &dir, &manifest(None)).unwrap();
    assert!(on.hashes_folder_state());
    assert!(!off.hashes_folder_state());
    assert!(!absent.hashes_folder_state());

    let reopen = |imported: &UltracacheConfigurations| {
        store(&dir)
            .get_version("head".into(), imported.resolution().fetched_at)
            .unwrap()
            .hashes_folder_state()
    };
    assert!(reopen(&on));
    assert!(!reopen(&off));
    assert!(!reopen(&absent));
    assert!(!db.get("head".into()).unwrap().hashes_folder_state());

    let json = r#"{"p:lint":{"commit":"c","inputs":["a"]}}"#;
    let legacy = import(&db, "legacy", json).unwrap();
    assert!(!legacy.hashes_folder_state());
    assert!(!reopen_commit(&dir, "legacy", &legacy));

    // The JSON import the Nx Cloud client re-imports a run with takes the switch too.
    let rehashed = db
        .import_set(UltracacheConfigurationImportOptions {
            requested_commit: "rehash".into(),
            configurations_json: json.into(),
            hash_folder_state: Some(true),
        })
        .unwrap();
    assert!(rehashed.hashes_folder_state());
    assert!(reopen_commit(&dir, "rehash", &rehashed));
    // A later import of the same commit is a new pin; the earlier one keeps its switch.
    let later = import(&db, "rehash", json).unwrap();
    assert_ne!(
        later.resolution().fetched_at,
        rehashed.resolution().fetched_at
    );
    assert!(!reopen_commit(&dir, "rehash", &later));
    assert!(reopen_commit(&dir, "rehash", &rehashed));
}

fn reopen_commit(dir: &TempDir, commit: &str, imported: &UltracacheConfigurations) -> bool {
    store(dir)
        .get_version(commit.into(), imported.resolution().fetched_at)
        .unwrap()
        .hashes_folder_state()
}
