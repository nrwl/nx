//! `mergeMetadata` in project-graph/utils/project-configuration/target-merging.ts,
//! for project metadata a `createMetadata` hook returns.

use indexmap::IndexMap;

use crate::native::ipc::message_pack;
use crate::native::ipc::value::DaemonValue;
use crate::native::models::project::ProjectMetadata;

/// A source-map key the merge attributed to the plugin, under `metadata`.
pub type SourceMapKey = String;

/// Merges `incoming` over `existing` and returns the keys the plugin now
/// owns, as `mergeMetadata` records them with `[null, plugin]`.
pub fn merge_project_metadata(
    existing: Option<&ProjectMetadata>,
    incoming: &ProjectMetadata,
) -> anyhow::Result<(ProjectMetadata, Vec<SourceMapKey>)> {
    let mut result = match existing {
        Some(existing) => to_object(existing)?,
        None => IndexMap::new(),
    };
    let mut keys = Vec::new();
    let base = "metadata";

    for (key, value) in to_object(incoming)? {
        let path = format!("{base}.{key}");
        let existing_value = result.get(&key).cloned();
        match (&value, existing_value) {
            (DaemonValue::Array(added), Some(DaemonValue::Array(mut merged))) => {
                let start = merged.len();
                merged.extend(added.iter().cloned());
                record_indexes(&mut keys, &path, start, merged.len());
                result.insert(key, DaemonValue::Array(merged));
            }
            (DaemonValue::Array(added), None) => {
                keys.push(path.clone());
                record_indexes(&mut keys, &path, 0, added.len());
                result.insert(key, value);
            }
            // `for...in` over null visits nothing.
            (DaemonValue::Null, Some(existing)) if is_object_like(&existing) => {}
            (DaemonValue::Object(_) | DaemonValue::Array(_), Some(mut merged))
                if is_object_like(&merged) =>
            {
                for (inner_key, inner_value) in entries(&value) {
                    let existing_inner = get(&merged, &inner_key).cloned();
                    match (&inner_value, existing_inner) {
                        (DaemonValue::Array(added), Some(DaemonValue::Array(mut combined))) => {
                            let start = combined.len();
                            combined.extend(added.iter().cloned());
                            record_indexes(
                                &mut keys,
                                &format!("{path}.{inner_key}"),
                                start,
                                combined.len(),
                            );
                            set(&mut merged, inner_key, DaemonValue::Array(combined));
                        }
                        _ => {
                            set(&mut merged, inner_key, inner_value);
                            keys.push(path.clone());
                        }
                    }
                }
                result.insert(key, merged);
            }
            _ => {
                keys.push(path.clone());
                for (inner_key, inner_value) in entries(&value) {
                    let inner_path = format!("{path}.{inner_key}");
                    if let DaemonValue::Array(items) = &inner_value {
                        keys.push(inner_path.clone());
                        record_indexes(&mut keys, &inner_path, 0, items.len());
                    } else {
                        keys.push(inner_path);
                    }
                }
                result.insert(key, value);
            }
        }
    }

    let merged = from_object(result)?;
    Ok((merged, keys))
}

fn record_indexes(keys: &mut Vec<SourceMapKey>, path: &str, start: usize, end: usize) {
    keys.extend((start..end).map(|i| format!("{path}.{i}")));
}

/// `typeof value === 'object'` for a value that is not null.
fn is_object_like(value: &DaemonValue) -> bool {
    matches!(value, DaemonValue::Object(_) | DaemonValue::Array(_))
}

/// The keys `for...in` visits, with their values.
fn entries(value: &DaemonValue) -> Vec<(String, DaemonValue)> {
    match value {
        DaemonValue::Object(map) => map.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
        DaemonValue::Array(items) => items
            .iter()
            .enumerate()
            .map(|(i, v)| (i.to_string(), v.clone()))
            .collect(),
        _ => Vec::new(),
    }
}

fn get<'a>(value: &'a DaemonValue, key: &str) -> Option<&'a DaemonValue> {
    match value {
        DaemonValue::Object(map) => map.get(key),
        DaemonValue::Array(items) => key.parse::<usize>().ok().and_then(|i| items.get(i)),
        _ => None,
    }
}

fn set(target: &mut DaemonValue, key: String, value: DaemonValue) {
    match target {
        DaemonValue::Object(map) => {
            map.insert(key, value);
        }
        // JS would leave holes past the end; only an append is kept.
        DaemonValue::Array(items) => match key.parse::<usize>() {
            Ok(index) if index < items.len() => items[index] = value,
            Ok(index) if index == items.len() => items.push(value),
            _ => {}
        },
        _ => {}
    }
}

fn to_object(metadata: &ProjectMetadata) -> anyhow::Result<IndexMap<String, DaemonValue>> {
    let bytes = message_pack::encode(metadata)?;
    match message_pack::deserialize::<DaemonValue>(&bytes, None)? {
        DaemonValue::Object(map) => Ok(map),
        _ => Ok(IndexMap::new()),
    }
}

fn from_object(object: IndexMap<String, DaemonValue>) -> anyhow::Result<ProjectMetadata> {
    let bytes = message_pack::encode(&DaemonValue::Object(object))?;
    Ok(message_pack::deserialize(&bytes, None)?)
}
