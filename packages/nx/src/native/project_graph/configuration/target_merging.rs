//! project-graph/utils/project-configuration/target-merging.ts. `deepClone`
//! is `Clone`.

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;
use serde::Serialize;

use super::source_maps::{
    SourceInformation, SourceMap, read_object_property_source_info,
    record_source_map_keys_by_index, record_target_identity_source_map_info,
};
use super::utils::{
    IntegerLikeSpreadKeyError, NX_SPREAD_TOKEN, SourceMapContext, SpreadToken,
    assert_no_integer_like_spread_key, first_js_key, get_merge_value_result, get_property,
    matches_integer_like_key_pattern, merge_array_value, own_keys, record_replaced_primitive,
    unique_keys_in_objects, write_top_level_source_map,
};
use nx_ipc::serde_value::to_value;
use nx_project_graph::config::project::{
    InputEntry, ProjectConfiguration, ProjectMetadata, ProjectMetadataJs, Spread,
    TargetConfiguration, TargetDependency, TargetMetadata, TargetMetadataHelp,
    TargetUltracacheSettings,
};
use nx_project_graph::config::tolerant::{TolerantObject, spread_object};
use nx_project_graph::value::{
    Object, Value, is_truthy, is_typeof_object, js_insert, js_to_string,
};

/// The TS messages of `ExecutorAndCommand` and `MisplacedWorkspaceRoot`
/// start with `NX_PREFIX` and a space; the caller adds the prefix, since its
/// colors depend on the terminal.
#[derive(Debug, thiserror::Error)]
pub enum TargetMergingError {
    #[error(transparent)]
    IntegerLikeSpreadKey(#[from] IntegerLikeSpreadKeyError),
    #[error("Project at {0} should not have executor and command both configured.")]
    ExecutorAndCommand(String),
    #[error("The {{workspaceRoot}} token is only valid at the beginning of an option. ({0})")]
    MisplacedWorkspaceRoot(String),
    /// A JS `TypeError` the TS would throw, with V8's message.
    #[error("{0}")]
    TypeError(String),
}

type Result<T> = std::result::Result<T, TargetMergingError>;

impl SpreadToken for TargetDependency {
    fn is_spread_token(&self) -> bool {
        matches!(self, TargetDependency::Target(t) if t == NX_SPREAD_TOKEN)
    }
}

impl SpreadToken for InputEntry {
    fn is_spread_token(&self) -> bool {
        matches!(self, InputEntry::Named(n) if n == NX_SPREAD_TOKEN)
    }
}

pub fn resolve_command_syntactic_sugar(
    target: TargetConfiguration,
    key: &str,
) -> Result<TargetConfiguration> {
    if !names_runner(&target, "command") {
        return Ok(target);
    }
    if names_runner(&target, "executor") {
        return Err(TargetMergingError::ExecutorAndCommand(key.to_string()));
    }

    let mut config = target;
    let command = match config.command.take() {
        Some(command) => Value::String(command),
        None => config
            .rest
            .shift_remove("command")
            .expect("an off-type command is in `rest`"),
    };
    let mut options = config
        .options
        .as_ref()
        .map(spread_entries)
        .unwrap_or_default();
    js_insert(&mut options, "command".into(), command);
    config.set("executor", Value::String("nx:run-commands".into()));
    config.options = Some(Value::Object(options));
    Ok(config)
}

/// Writes `mergeMetadata`'s source map entries when both the map and the
/// source are given.
struct MetadataRecorder<'a> {
    source_map: Option<&'a mut SourceMap>,
    source_information: Option<&'a SourceInformation>,
}

impl MetadataRecorder<'_> {
    fn key(&mut self, path: &str) {
        if let (Some(source_map), Some(info)) =
            (self.source_map.as_deref_mut(), self.source_information)
        {
            source_map.insert(path.to_string(), info.clone());
        }
    }

    fn indexes(&mut self, path: &str, len: usize, start_index: usize) {
        if let (Some(source_map), Some(info)) =
            (self.source_map.as_deref_mut(), self.source_information)
        {
            record_source_map_keys_by_index(source_map, path, len, info, start_index);
        }
    }
}

/// `ProjectMetadata` or `TargetMetadata`, merged key by key as `mergeMetadata`
/// does.
pub trait MergeableMetadata: Clone + Default + Serialize + TolerantObject {
    /// Merges `self` over `base`, writing into `base` where the TS does.
    fn merge_onto(
        &self,
        base: &mut Self,
        path: &str,
        source_map: Option<&mut SourceMap>,
        source_information: Option<&SourceInformation>,
    ) -> Result<Self>;
}

/// Merges `metadata` over `matching_metadata`. Like the TS, it appends to the
/// base's arrays and writes into the base's nested objects in place; the
/// result holds those values plus the keys `metadata` replaced.
pub fn merge_metadata<M: MergeableMetadata>(
    source_map: Option<&mut SourceMap>,
    source_information: Option<&SourceInformation>,
    base_source_map_path: &str,
    metadata: &M,
    matching_metadata: Option<&mut M>,
) -> Result<M> {
    let mut empty = M::default();
    let base = matching_metadata.unwrap_or(&mut empty);
    if !metadata.holds_off_type() && !base.holds_off_type() {
        return metadata.merge_onto(base, base_source_map_path, source_map, source_information);
    }

    let mut base_object = into_object(js_object(base));
    let merged = merge_metadata_rest(
        &mut base_object,
        &into_object(js_object(metadata)),
        base_source_map_path,
        &mut MetadataRecorder {
            source_map,
            source_information,
        },
    )?;
    *base = M::from_object(base_object);
    Ok(M::from_object(merged))
}

impl MergeableMetadata for ProjectMetadata {
    fn merge_onto(
        &self,
        base: &mut Self,
        path: &str,
        source_map: Option<&mut SourceMap>,
        source_information: Option<&SourceInformation>,
    ) -> Result<Self> {
        let metadata = self;
        let recorder = &mut MetadataRecorder {
            source_map,
            source_information,
        };
        Ok(ProjectMetadata {
            description: merge_scalar_entry(
                &base.description,
                metadata.description.as_ref(),
                &format!("{path}.description"),
                recorder,
            ),
            technologies: merge_array_entry(
                &mut base.technologies,
                metadata.technologies.as_ref(),
                &format!("{path}.technologies"),
                recorder,
            ),
            target_groups: merge_object_entry(
                &mut base.target_groups,
                metadata.target_groups.as_ref(),
                &format!("{path}.targetGroups"),
                recorder,
            )?,
            js: merge_object_entry(
                &mut base.js,
                metadata.js.as_ref(),
                &format!("{path}.js"),
                recorder,
            )?,
            rest: merge_metadata_rest(&mut base.rest, &metadata.rest, path, recorder)?,
        })
    }
}

impl MergeableMetadata for TargetMetadata {
    fn merge_onto(
        &self,
        base: &mut Self,
        path: &str,
        source_map: Option<&mut SourceMap>,
        source_information: Option<&SourceInformation>,
    ) -> Result<Self> {
        let metadata = self;
        let recorder = &mut MetadataRecorder {
            source_map,
            source_information,
        };
        Ok(TargetMetadata {
            description: merge_scalar_entry(
                &base.description,
                metadata.description.as_ref(),
                &format!("{path}.description"),
                recorder,
            ),
            technologies: merge_array_entry(
                &mut base.technologies,
                metadata.technologies.as_ref(),
                &format!("{path}.technologies"),
                recorder,
            ),
            non_atomized_target: merge_scalar_entry(
                &base.non_atomized_target,
                metadata.non_atomized_target.as_ref(),
                &format!("{path}.nonAtomizedTarget"),
                recorder,
            ),
            help: merge_object_entry(
                &mut base.help,
                metadata.help.as_ref(),
                &format!("{path}.help"),
                recorder,
            )?,
            rest: merge_metadata_rest(&mut base.rest, &metadata.rest, path, recorder)?,
        })
    }
}

/// A metadata key holding a primitive: the incoming value replaces the base's.
fn merge_scalar_entry<T: Clone>(
    base: &Option<T>,
    value: Option<&T>,
    path: &str,
    recorder: &mut MetadataRecorder,
) -> Option<T> {
    let Some(value) = value else {
        return base.clone();
    };
    recorder.key(path);
    Some(value.clone())
}

/// A metadata key holding an array: appended to the base's array in place.
fn merge_array_entry<T: Clone>(
    base: &mut Option<Vec<T>>,
    value: Option<&Vec<T>>,
    path: &str,
    recorder: &mut MetadataRecorder,
) -> Option<Vec<T>> {
    let Some(value) = value else {
        return base.clone();
    };
    match base {
        Some(existing) => {
            let start_index = existing.len();
            existing.extend(value.iter().cloned());
            recorder.indexes(path, existing.len(), start_index);
            base.clone()
        }
        None => {
            recorder.key(path);
            recorder.indexes(path, value.len(), 0);
            Some(value.clone())
        }
    }
}

/// A metadata value that is an object, merged one level deep.
trait MetadataObject: Clone {
    /// The present keys in `for...in` order, with the length of each array value.
    fn entry_shapes(&self) -> Vec<(String, Option<usize>)>;

    /// Appends where both sides hold an array and assigns otherwise, writing
    /// into `base`.
    fn merge_into(&self, base: &mut Self, path: &str, recorder: &mut MetadataRecorder);
}

/// A metadata key holding an object: merged into the base's object in place,
/// or taken whole when the base has none.
fn merge_object_entry<T: MetadataObject>(
    base: &mut Option<T>,
    value: Option<&T>,
    path: &str,
    recorder: &mut MetadataRecorder,
) -> Result<Option<T>> {
    let Some(value) = value else {
        return Ok(base.clone());
    };
    match base {
        Some(existing) => {
            value.merge_into(existing, path, recorder);
            Ok(base.clone())
        }
        None => {
            recorder.key(path);
            for (key, array_len) in value.entry_shapes() {
                let entry_path = format!("{path}.{key}");
                recorder.key(&entry_path);
                if let Some(len) = array_len {
                    recorder.indexes(&entry_path, len, 0);
                }
            }
            Ok(Some(value.clone()))
        }
    }
}

impl MetadataObject for IndexMap<String, Vec<String>> {
    fn entry_shapes(&self) -> Vec<(String, Option<usize>)> {
        self.iter()
            .map(|(k, v)| (k.clone(), Some(v.len())))
            .collect()
    }

    fn merge_into(&self, base: &mut Self, path: &str, recorder: &mut MetadataRecorder) {
        for (key, value) in self {
            match base.get_mut(key) {
                Some(existing) => {
                    let start_index = existing.len();
                    existing.extend(value.iter().cloned());
                    recorder.indexes(&format!("{path}.{key}"), existing.len(), start_index);
                }
                None => {
                    base.insert(key.clone(), value.clone());
                    recorder.key(path);
                }
            }
        }
    }
}

impl MetadataObject for ProjectMetadataJs {
    fn entry_shapes(&self) -> Vec<(String, Option<usize>)> {
        let mut shapes = Vec::new();
        push_shape(&mut shapes, "packageName", &self.package_name);
        push_shape(&mut shapes, "packageVersion", &self.package_version);
        if let Some(exports) = &self.package_exports {
            shapes.push(("packageExports".into(), array_len(exports)));
        }
        push_shape(&mut shapes, "packageMain", &self.package_main);
        push_shape(
            &mut shapes,
            "isInPackageManagerWorkspaces",
            &self.is_in_package_manager_workspaces,
        );
        push_rest_shapes(&mut shapes, &self.rest);
        shapes
    }

    fn merge_into(&self, base: &mut Self, path: &str, recorder: &mut MetadataRecorder) {
        assign_entry(&mut base.package_name, &self.package_name, path, recorder);
        assign_entry(
            &mut base.package_version,
            &self.package_version,
            path,
            recorder,
        );
        if let Some(exports) = &self.package_exports {
            merge_inner_value(
                &mut base.package_exports,
                exports,
                &format!("{path}.packageExports"),
                path,
                recorder,
            );
        }
        assign_entry(&mut base.package_main, &self.package_main, path, recorder);
        assign_entry(
            &mut base.is_in_package_manager_workspaces,
            &self.is_in_package_manager_workspaces,
            path,
            recorder,
        );
        merge_inner_rest(&mut base.rest, &self.rest, path, recorder);
    }
}

impl MetadataObject for TargetMetadataHelp {
    fn entry_shapes(&self) -> Vec<(String, Option<usize>)> {
        let mut shapes = Vec::new();
        push_shape(&mut shapes, "command", &self.command);
        push_shape(&mut shapes, "example", &self.example);
        push_rest_shapes(&mut shapes, &self.rest);
        shapes
    }

    fn merge_into(&self, base: &mut Self, path: &str, recorder: &mut MetadataRecorder) {
        assign_entry(&mut base.command, &self.command, path, recorder);
        assign_entry(&mut base.example, &self.example, path, recorder);
        merge_inner_rest(&mut base.rest, &self.rest, path, recorder);
    }
}

fn push_shape<T>(shapes: &mut Vec<(String, Option<usize>)>, key: &str, value: &Option<T>) {
    if value.is_some() {
        shapes.push((key.to_string(), None));
    }
}

fn push_rest_shapes(shapes: &mut Vec<(String, Option<usize>)>, rest: &Object) {
    shapes.extend(rest.iter().map(|(k, v)| (k.clone(), array_len(v))));
}

fn array_len(value: &Value) -> Option<usize> {
    match value {
        Value::Array(items) => Some(items.len()),
        _ => None,
    }
}

fn assign_entry<T: Clone>(
    base: &mut Option<T>,
    value: &Option<T>,
    path: &str,
    recorder: &mut MetadataRecorder,
) {
    if let Some(value) = value {
        *base = Some(value.clone());
        recorder.key(path);
    }
}

/// One untyped entry of a nested metadata object. `object_path` is the
/// metadata key's path, which an assignment attributes.
fn merge_inner_value(
    base: &mut Option<Value>,
    value: &Value,
    entry_path: &str,
    object_path: &str,
    recorder: &mut MetadataRecorder,
) {
    if let (Value::Array(added), Some(Value::Array(combined))) = (value, base.as_mut()) {
        let start_index = combined.len();
        combined.extend(added.iter().cloned());
        recorder.indexes(entry_path, combined.len(), start_index);
        return;
    }
    *base = Some(value.clone());
    recorder.key(object_path);
}

fn merge_inner_rest(base: &mut Object, rest: &Object, path: &str, recorder: &mut MetadataRecorder) {
    for (key, value) in rest {
        if let (Value::Array(added), Some(Value::Array(combined))) = (value, base.get_mut(key)) {
            let start_index = combined.len();
            combined.extend(added.iter().cloned());
            recorder.indexes(&format!("{path}.{key}"), combined.len(), start_index);
            continue;
        }
        js_insert(base, key.clone(), value.clone());
        recorder.key(path);
    }
}

/// Undeclared metadata keys, merged with `mergeMetadata`'s rules for any JS
/// value.
fn merge_metadata_rest(
    base: &mut Object,
    rest: &Object,
    base_path: &str,
    recorder: &mut MetadataRecorder,
) -> Result<Object> {
    let mut replaced: Vec<(String, Value)> = Vec::new();

    for (metadata_key, value) in rest {
        let path = format!("{base_path}.{metadata_key}");
        match (value, base.get_mut(metadata_key)) {
            (Value::Array(added), Some(Value::Array(merged))) => {
                let start_index = merged.len();
                merged.extend(added.iter().cloned());
                recorder.indexes(&path, merged.len(), start_index);
            }
            (Value::Array(added), None) => {
                recorder.key(&path);
                recorder.indexes(&path, added.len(), 0);
                replaced.push((metadata_key.clone(), value.clone()));
            }
            (value, Some(existing)) if is_typeof_object(value) && is_typeof_object(existing) => {
                for key in own_keys(value) {
                    let incoming = get_property(value, &key).expect("own key").into_owned();
                    match (incoming, get_property_mut(existing, &key)) {
                        (Value::Array(added), Some(Value::Array(combined))) => {
                            let start_index = combined.len();
                            combined.extend(added);
                            recorder.indexes(&format!("{path}.{key}"), combined.len(), start_index);
                        }
                        (incoming, _) => {
                            set_property(existing, key, incoming)?;
                            recorder.key(&path);
                        }
                    }
                }
            }
            (value, _) => {
                recorder.key(&path);
                if is_typeof_object(value) {
                    for key in own_keys(value) {
                        let inner_path = format!("{path}.{key}");
                        recorder.key(&inner_path);
                        if let Some(Value::Array(items)) = get_property(value, &key).as_deref() {
                            recorder.indexes(&inner_path, items.len(), 0);
                        }
                    }
                }
                replaced.push((metadata_key.clone(), value.clone()));
            }
        }
    }

    let mut result = base.clone();
    for (key, value) in replaced {
        js_insert(&mut result, key, value);
    }
    Ok(result)
}

fn merge_options(
    new_options: Option<&Value>,
    base_options: Option<&Value>,
    mut source_map: Option<&mut SourceMap>,
    source_information: Option<&SourceInformation>,
    target_identifier: Option<&str>,
    defer_spreads_without_base: bool,
) -> Result<Value> {
    let ident = display_identifier(target_identifier);
    if new_options.is_some_and(is_spread_value) {
        let key = format!("{ident}.options");
        let merged = get_merge_value_result(
            base_options,
            new_options,
            context(source_map, source_information, &key),
            defer_spreads_without_base,
        )?;
        return Ok(merged.expect("a spread object merges to an object"));
    }

    let mut merged_options = Object::new();
    for option_key in unique_keys_in_objects(&[base_options, new_options]) {
        let key = format!("{ident}.options.{option_key}");
        let merged = get_merge_value_result(
            truthy_property(base_options, &option_key).as_deref(),
            truthy_property(new_options, &option_key).as_deref(),
            context(source_map.as_deref_mut(), source_information, &key),
            defer_spreads_without_base,
        )?;
        if let Some(merged) = merged {
            js_insert(&mut merged_options, option_key, merged);
        }
    }
    Ok(Value::Object(merged_options))
}

/// Merges one named configuration, keyed under its own identifier such as
/// `targets.build.configurations.prod`.
fn merge_configuration_value(
    new_config: Option<&Value>,
    base_config: Option<&Value>,
    mut source_map: Option<&mut SourceMap>,
    source_information: Option<&SourceInformation>,
    config_identifier: Option<&str>,
    defer_spreads_without_base: bool,
) -> Result<Value> {
    if new_config.is_some_and(is_spread_value) {
        let merged = get_merge_value_result(
            base_config,
            new_config,
            config_identifier.and_then(|key| context(source_map, source_information, key)),
            defer_spreads_without_base,
        )?;
        return Ok(merged.expect("a spread object merges to an object"));
    }

    let mut merged = Object::new();
    for key in unique_keys_in_objects(&[base_config, new_config]) {
        let source_key = config_identifier.map(|id| format!("{id}.{key}"));
        let value = get_merge_value_result(
            truthy_property(base_config, &key).as_deref(),
            truthy_property(new_config, &key).as_deref(),
            source_key.as_deref().and_then(|source_key| {
                context(source_map.as_deref_mut(), source_information, source_key)
            }),
            defer_spreads_without_base,
        )?;
        if let Some(value) = value {
            js_insert(&mut merged, key, value);
        }
    }
    Ok(Value::Object(merged))
}

const ULTRACACHE_FIELDS: [&str; 6] = [
    "mode",
    "collectStats",
    "ignoreReads",
    "ignoreWrites",
    "includeUnstableFiles",
    "excludeFolderStateHash",
];

/// `Object.keys` of an ultracache object.
fn ultracache_keys(ultracache: &TargetUltracacheSettings) -> Vec<String> {
    let settings = &ultracache.settings;
    let declared = [
        settings.mode.is_some(),
        settings.collect_stats.is_some(),
        settings.ignore_reads.is_some(),
        settings.ignore_writes.is_some(),
        settings.include_unstable_files.is_some(),
        settings.exclude_folder_state_hash.is_some(),
    ];
    let present = ULTRACACHE_FIELDS
        .iter()
        .zip(declared)
        .filter(|(_, present)| *present)
        .map(|(name, _)| name.to_string())
        .chain(ultracache.rest.keys().cloned())
        .collect();
    keys_around_spread(present, ultracache.spread.as_ref())
}

fn ultracache_has(ultracache: &TargetUltracacheSettings, key: &str) -> bool {
    match key {
        "mode" => ultracache.settings.mode.is_some(),
        "collectStats" => ultracache.settings.collect_stats.is_some(),
        "ignoreReads" => ultracache.settings.ignore_reads.is_some(),
        "ignoreWrites" => ultracache.settings.ignore_writes.is_some(),
        "includeUnstableFiles" => ultracache.settings.include_unstable_files.is_some(),
        "excludeFolderStateHash" => ultracache.settings.exclude_folder_state_hash.is_some(),
        NX_SPREAD_TOKEN => ultracache.spread.is_some(),
        key => ultracache.rest.contains_key(key),
    }
}

/// `to[key] = from[key]` for a key `from` has.
fn ultracache_copy(to: &mut TargetUltracacheSettings, from: &TargetUltracacheSettings, key: &str) {
    match key {
        "mode" => to.settings.mode.clone_from(&from.settings.mode),
        "collectStats" => to.settings.collect_stats = from.settings.collect_stats,
        "ignoreReads" => to
            .settings
            .ignore_reads
            .clone_from(&from.settings.ignore_reads),
        "ignoreWrites" => to
            .settings
            .ignore_writes
            .clone_from(&from.settings.ignore_writes),
        "includeUnstableFiles" => {
            to.settings.include_unstable_files = from.settings.include_unstable_files
        }
        "excludeFolderStateHash" => {
            to.settings.exclude_folder_state_hash = from.settings.exclude_folder_state_hash
        }
        NX_SPREAD_TOKEN => to.spread.clone_from(&from.spread),
        key => {
            if let Some(value) = from.rest.get(key) {
                js_insert(&mut to.rest, key.to_string(), value.clone());
            }
        }
    }
}

/// `getMergeValueResult` for an ultracache object that spreads.
fn merge_ultracache_with_spread(
    base: Option<&TargetUltracacheSettings>,
    new: &TargetUltracacheSettings,
    mut ctx: Option<SourceMapContext<'_>>,
    defer_spreads_without_base: bool,
) -> Result<TargetUltracacheSettings> {
    let new_keys = ultracache_keys(new);
    if let Some(first) = first_js_key(new_keys.iter().map(String::as_str))
        .filter(|first| matches_integer_like_key_pattern(first))
    {
        let error_context = match ctx.as_ref() {
            Some(ctx) if !ctx.key.is_empty() => format!("Object at \"{}\"", ctx.key),
            _ => "Object".to_string(),
        };
        return Err(IntegerLikeSpreadKeyError::new(first, &error_context).into());
    }

    let empty = TargetUltracacheSettings::default();
    let base_object = base.unwrap_or(&empty);
    let mut result = TargetUltracacheSettings::default();
    // Base sources of shared keys written before `'...'`, which the spread
    // restores after the new layer has overwritten them.
    let mut captured_base_sources: HashMap<&str, Option<SourceInformation>> = HashMap::new();

    for new_key in &new_keys {
        if new_key == NX_SPREAD_TOKEN {
            if defer_spreads_without_base && base.is_none() {
                result.spread.clone_from(&new.spread);
                continue;
            }
            for base_key in ultracache_keys(base_object) {
                ultracache_copy(&mut result, base_object, &base_key);
                if let Some(ctx) = ctx.as_mut() {
                    let base_source = match captured_base_sources.get(base_key.as_str()) {
                        Some(captured) => captured.clone(),
                        None => {
                            read_object_property_source_info(ctx.source_map, ctx.key, &base_key)
                                .cloned()
                        }
                    };
                    if let Some(base_source) = base_source {
                        ctx.source_map
                            .insert(format!("{}.{base_key}", ctx.key), base_source);
                    }
                }
            }
            continue;
        }

        if let Some(ctx) = ctx.as_mut()
            && ultracache_has(base_object, new_key)
            && !captured_base_sources.contains_key(new_key.as_str())
        {
            captured_base_sources.insert(
                new_key,
                read_object_property_source_info(ctx.source_map, ctx.key, new_key).cloned(),
            );
        }

        ultracache_copy(&mut result, new, new_key);
        if let Some(ctx) = ctx.as_mut() {
            ctx.source_map.insert(
                format!("{}.{new_key}", ctx.key),
                ctx.source_information.clone(),
            );
        }
    }

    write_top_level_source_map(ctx.as_mut());
    Ok(result)
}

/// `ultracache` replaces unless it spreads, but keys authored as arrays are
/// merged again on their own, so a nested `'...'` expands against the base.
fn merge_ultracache(
    new_ultracache: Option<&TargetUltracacheSettings>,
    base_ultracache: Option<&TargetUltracacheSettings>,
    mut source_map: Option<&mut SourceMap>,
    source_information: Option<&SourceInformation>,
    target_identifier: Option<&str>,
    defer_spreads_without_base: bool,
) -> Result<Option<TargetUltracacheSettings>> {
    let Some(new_ultracache) = new_ultracache else {
        return Ok(base_ultracache.cloned());
    };
    let ident = display_identifier(target_identifier);
    let key = format!("{ident}.ultracache");
    let ctx = context(source_map.as_deref_mut(), source_information, &key);

    let mut resolved = if new_ultracache.spread.is_some() {
        merge_ultracache_with_spread(
            base_ultracache,
            new_ultracache,
            ctx,
            defer_spreads_without_base,
        )?
    } else {
        let mut ctx = ctx;
        write_top_level_source_map(ctx.as_mut());
        new_ultracache.clone()
    };

    // Keys authored before `'...'` let the base win, as at the target level.
    let keys_before_spread: HashSet<&str> = new_ultracache
        .spread
        .iter()
        .flat_map(|spread| spread.before.iter().map(String::as_str))
        .collect();
    let base_wins = |key: &str| {
        keys_before_spread.contains(key) && base_ultracache.is_some_and(|b| ultracache_has(b, key))
    };

    for (name, authored, inherited, resolved_globs) in [
        (
            "ignoreReads",
            new_ultracache.settings.ignore_reads.as_ref(),
            base_ultracache.and_then(|b| b.settings.ignore_reads.as_ref()),
            &mut resolved.settings.ignore_reads,
        ),
        (
            "ignoreWrites",
            new_ultracache.settings.ignore_writes.as_ref(),
            base_ultracache.and_then(|b| b.settings.ignore_writes.as_ref()),
            &mut resolved.settings.ignore_writes,
        ),
    ] {
        let Some(authored) = authored else { continue };
        if resolved_globs.is_none() || base_wins(name) {
            continue;
        }
        let source_key = format!("{ident}.ultracache.{name}");
        *resolved_globs = Some(merge_array_value(
            inherited.map(Vec::as_slice),
            authored,
            context(source_map.as_deref_mut(), source_information, &source_key),
            defer_spreads_without_base,
        ));
    }

    let resolved_rest_keys: Vec<String> = resolved.rest.keys().cloned().collect();
    for key in resolved_rest_keys {
        let Some(authored @ Value::Array(_)) = new_ultracache.rest.get(&key) else {
            continue;
        };
        if base_wins(&key) {
            continue;
        }
        let source_key = format!("{ident}.ultracache.{key}");
        let value = get_merge_value_result(
            base_ultracache.and_then(|b| b.rest.get(&key)),
            Some(authored),
            context(source_map.as_deref_mut(), source_information, &source_key),
            defer_spreads_without_base,
        )?;
        if let Some(value) = value {
            js_insert(&mut resolved.rest, key, value);
        }
    }

    Ok(Some(resolved))
}

fn has_off_type_ultracache(target: &TargetConfiguration) -> bool {
    target.rest.contains_key("ultracache")
        || target
            .ultracache
            .as_ref()
            .is_some_and(|ultracache| ultracache.holds_off_type())
}

/// [`merge_ultracache`] for a side whose settings the model cannot hold.
fn merge_untyped_ultracache(
    new: Option<Value>,
    base: Option<Value>,
    mut source_map: Option<&mut SourceMap>,
    source_information: Option<&SourceInformation>,
    target_identifier: Option<&str>,
    defer_spreads_without_base: bool,
) -> Result<Option<Value>> {
    let Some(new) = new else {
        return Ok(base);
    };
    let ident = display_identifier(target_identifier);
    let merged = get_merge_value_result(
        base.as_ref(),
        Some(&new),
        context(
            source_map.as_deref_mut(),
            source_information,
            &format!("{ident}.ultracache"),
        ),
        defer_spreads_without_base,
    )?;
    let (Some(Value::Object(mut resolved)), Value::Object(authored)) = (merged.clone(), &new)
    else {
        return Ok(merged);
    };

    let spread_position = authored.get_index_of(NX_SPREAD_TOKEN).unwrap_or(0);
    for (position, (key, value)) in authored.iter().enumerate() {
        if !matches!(value, Value::Array(_)) || !resolved.contains_key(key) {
            continue;
        }
        let inherited = base.as_ref().and_then(|base| base.get(key));
        // Keys authored before `'...'` let the base win.
        if position < spread_position && inherited.is_some() {
            continue;
        }
        let value = get_merge_value_result(
            inherited,
            Some(value),
            context(
                source_map.as_deref_mut(),
                source_information,
                &format!("{ident}.ultracache.{key}"),
            ),
            defer_spreads_without_base,
        )?;
        if let Some(value) = value {
            js_insert(&mut resolved, key.clone(), value);
        }
    }
    Ok(Some(Value::Object(resolved)))
}

fn merge_configurations(
    new_configurations: Option<&Object>,
    base_configurations: Option<&Object>,
    mut source_map: Option<&mut SourceMap>,
    source_information: Option<&SourceInformation>,
    target_identifier: Option<&str>,
    defer_spreads_without_base: bool,
) -> Result<Object> {
    let mut merged_configurations = Object::new();
    let target_identifier = target_identifier.filter(|id| !id.is_empty());

    let new_keys: Vec<&String> = new_configurations
        .map(|n| n.keys().collect())
        .unwrap_or_default();
    let spread_position = new_keys.iter().position(|k| *k == NX_SPREAD_TOKEN);
    let has_spread = spread_position.is_some();
    let keys_before_spread: HashSet<&str> = match spread_position {
        Some(position) => new_keys[..position].iter().map(|k| k.as_str()).collect(),
        None => HashSet::new(),
    };

    if let Some(first) = first_js_key(new_keys.iter().map(|k| k.as_str()))
        .filter(|first| has_spread && matches_integer_like_key_pattern(first))
    {
        let context = match target_identifier {
            Some(id) => format!("Configurations at \"{id}.configurations\""),
            None => "Configurations".to_string(),
        };
        return Err(IntegerLikeSpreadKeyError::new(first, &context).into());
    }

    // An unresolved `'...'` kept in authored position lets a later layer with
    // a base classify the keys around it.
    let preserve_spread_sentinel =
        has_spread && defer_spreads_without_base && base_configurations.is_none();

    let mut process_config_name =
        |config_name: &str, merged_configurations: &mut Object| -> Result<()> {
            let config_identifier =
                target_identifier.map(|id| format!("{id}.configurations.{config_name}"));
            let new_config = new_configurations.and_then(|n| n.get(config_name));
            let base_config = base_configurations.and_then(|b| b.get(config_name));

            if has_spread && keys_before_spread.contains(config_name) {
                if let Some(base_config) = base_config {
                    let context = match &config_identifier {
                        Some(id) => format!("Object at \"{id}\""),
                        None => "Object".to_string(),
                    };
                    assert_no_integer_like_spread_key(new_config, &context)?;
                    js_insert(
                        merged_configurations,
                        config_name.to_string(),
                        base_config.clone(),
                    );
                } else {
                    let merged = merge_configuration_value(
                        new_config,
                        None,
                        source_map.as_deref_mut(),
                        source_information,
                        config_identifier.as_deref(),
                        defer_spreads_without_base,
                    )?;
                    js_insert(merged_configurations, config_name.to_string(), merged);
                    if let (Some(source_map), Some(info), Some(id)) = (
                        source_map.as_deref_mut(),
                        source_information,
                        &config_identifier,
                    ) {
                        source_map.insert(id.clone(), info.clone());
                    }
                }
                return Ok(());
            }

            let merged = merge_configuration_value(
                new_config,
                base_config,
                source_map.as_deref_mut(),
                source_information,
                config_identifier.as_deref(),
                defer_spreads_without_base,
            )?;
            js_insert(merged_configurations, config_name.to_string(), merged);
            if let (Some(source_map), Some(info), Some(id)) = (
                source_map.as_deref_mut(),
                source_information,
                &config_identifier,
            ) && new_config.is_some()
                && base_config.is_none()
            {
                source_map.insert(id.clone(), info.clone());
            }
            Ok(())
        };

    if has_spread {
        // Base-only names sit where `'...'` was authored, with the pre-spread
        // names.
        let base_only_keys: Vec<&String> = base_configurations
            .map(|base| {
                base.keys()
                    .filter(|k| {
                        *k != NX_SPREAD_TOKEN
                            && !new_configurations.is_some_and(|n| n.contains_key(*k))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let mut base_only_inserted = false;
        for config_name in &new_keys {
            if *config_name == NX_SPREAD_TOKEN {
                if !base_only_inserted {
                    base_only_inserted = true;
                    for name in &base_only_keys {
                        process_config_name(name, &mut merged_configurations)?;
                    }
                }
                if preserve_spread_sentinel {
                    js_insert(
                        &mut merged_configurations,
                        NX_SPREAD_TOKEN.to_string(),
                        Value::Bool(true),
                    );
                }
                continue;
            }
            process_config_name(config_name, &mut merged_configurations)?;
        }
        if !base_only_inserted {
            for name in &base_only_keys {
                process_config_name(name, &mut merged_configurations)?;
            }
        }
    } else {
        // `{ ...base, ...new }` order: shared names stay at the base's position.
        if let Some(base) = base_configurations {
            for config_name in base.keys() {
                if config_name == NX_SPREAD_TOKEN {
                    continue;
                }
                process_config_name(config_name, &mut merged_configurations)?;
            }
        }
        for config_name in &new_keys {
            if *config_name == NX_SPREAD_TOKEN || merged_configurations.contains_key(*config_name) {
                continue;
            }
            process_config_name(config_name, &mut merged_configurations)?;
        }
    }

    Ok(merged_configurations)
}

const SKIP_FOR_OWN_MERGE: [&str; 4] = ["options", "configurations", "ultracache", NX_SPREAD_TOKEN];

/// `Object.keys` of a target.
fn target_keys(target: &TargetConfiguration) -> Vec<String> {
    keys_around_spread(
        target.present_keys().map(str::to_string).collect(),
        target.spread.as_ref(),
    )
}

/// The present keys of an object with `'...'` in its authored position.
/// Present keys the spread does not mention follow it.
fn keys_around_spread(present: Vec<String>, spread: Option<&Spread>) -> Vec<String> {
    let Some(spread) = spread else {
        return present;
    };
    let mut keys: Vec<String> = spread
        .before
        .iter()
        .filter(|k| present.contains(k))
        .cloned()
        .collect();
    keys.push(NX_SPREAD_TOKEN.to_string());
    let mentioned_after = spread.after.iter().filter(|k| present.contains(k));
    for key in mentioned_after.chain(present.iter()) {
        if !keys.contains(key) {
            keys.push(key.clone());
        }
    }
    keys
}

/// A target property merged by `getMergeValueResult`.
trait TargetValue: Clone {
    /// `getMergeValueResult(base, new)`.
    fn merge(
        base: Option<&Self>,
        new: &Self,
        ctx: Option<SourceMapContext<'_>>,
        defer_spreads_without_base: bool,
    ) -> Result<Self>;

    /// `assertNoIntegerLikeSpreadKey(value)`.
    fn assert_no_integer_like_spread_key(&self, _error_context: &str) -> Result<()> {
        Ok(())
    }
}

fn merge_primitive<T: Clone + PartialEq>(
    base: Option<&T>,
    new: &T,
    ctx: Option<SourceMapContext<'_>>,
) -> T {
    record_replaced_primitive(ctx, base == Some(new));
    new.clone()
}

impl TargetValue for String {
    fn merge(
        base: Option<&Self>,
        new: &Self,
        ctx: Option<SourceMapContext<'_>>,
        _: bool,
    ) -> Result<Self> {
        Ok(merge_primitive(base, new, ctx))
    }
}

impl TargetValue for bool {
    fn merge(
        base: Option<&Self>,
        new: &Self,
        ctx: Option<SourceMapContext<'_>>,
        _: bool,
    ) -> Result<Self> {
        Ok(merge_primitive(base, new, ctx))
    }
}

impl<T: SpreadToken> TargetValue for Vec<T> {
    fn merge(
        base: Option<&Self>,
        new: &Self,
        ctx: Option<SourceMapContext<'_>>,
        defer_spreads_without_base: bool,
    ) -> Result<Self> {
        Ok(merge_array_value(
            base.map(Vec::as_slice),
            new,
            ctx,
            defer_spreads_without_base,
        ))
    }
}

/// The merged value is discarded: `metadata` is merged again by
/// [`merge_metadata`] once the other keys are done, so only the source map
/// entries and errors of this pass matter.
impl TargetValue for Box<TargetMetadata> {
    fn merge(
        base: Option<&Self>,
        new: &Self,
        mut ctx: Option<SourceMapContext<'_>>,
        defer_spreads_without_base: bool,
    ) -> Result<Self> {
        if new.rest.get(NX_SPREAD_TOKEN) == Some(&Value::Bool(true)) {
            get_merge_value_result(
                base.map(|b| js_object(&**b)).as_ref(),
                Some(&js_object(&**new)),
                ctx,
                defer_spreads_without_base,
            )?;
        } else {
            write_top_level_source_map(ctx.as_mut());
        }
        Ok(new.clone())
    }

    fn assert_no_integer_like_spread_key(&self, error_context: &str) -> Result<()> {
        if self.rest.get(NX_SPREAD_TOKEN) != Some(&Value::Bool(true)) {
            return Ok(());
        }
        Ok(assert_no_integer_like_spread_key(
            Some(&js_object(&**self)),
            error_context,
        )?)
    }
}

impl TargetValue for Value {
    fn merge(
        base: Option<&Self>,
        new: &Self,
        ctx: Option<SourceMapContext<'_>>,
        defer_spreads_without_base: bool,
    ) -> Result<Self> {
        let merged = get_merge_value_result(base, Some(new), ctx, defer_spreads_without_base)?;
        Ok(merged.expect("a defined value merges to a defined value"))
    }

    fn assert_no_integer_like_spread_key(&self, error_context: &str) -> Result<()> {
        Ok(assert_no_integer_like_spread_key(
            Some(self),
            error_context,
        )?)
    }
}

/// A typed value as the JS object it serializes to, with keys in JS order.
fn js_object<T: Serialize>(value: &T) -> Value {
    match to_value(value).expect("metadata serializes to a value") {
        Value::Object(object) => {
            let mut ordered = Object::new();
            for (key, entry) in object {
                js_insert(&mut ordered, key, entry);
            }
            Value::Object(ordered)
        }
        value => value,
    }
}

fn into_object(value: Value) -> Object {
    match value {
        Value::Object(object) => object,
        _ => Object::new(),
    }
}

struct TopLevelMerge<'a> {
    target: &'a TargetConfiguration,
    merge_base: &'a TargetConfiguration,
    has_spread: bool,
    keys_before_spread: HashSet<String>,
    source_map: Option<&'a mut SourceMap>,
    source_information: Option<&'a SourceInformation>,
    identifier: &'a str,
    defer_spreads_without_base: bool,
    result: TargetConfiguration,
    /// The keys written to `result`, in order.
    written: Vec<String>,
}

impl TopLevelMerge<'_> {
    fn process_key(&mut self, key: &str) -> Result<()> {
        if SKIP_FOR_OWN_MERGE.contains(&key) {
            return Ok(());
        }
        let (target, base) = (self.target, self.merge_base);
        let written = match key {
            // An off-type value on either side merges as TS merges any value.
            key if target.rest.contains_key(key) || base.rest.contains_key(key) => {
                self.process_untyped(key)?
            }
            "executor" => {
                self.result.executor =
                    self.process(key, target.executor.as_ref(), base.executor.as_ref())?;
                self.result.executor.is_some()
            }
            "command" => {
                self.result.command =
                    self.process(key, target.command.as_ref(), base.command.as_ref())?;
                self.result.command.is_some()
            }
            "outputs" => {
                self.result.outputs =
                    self.process(key, target.outputs.as_ref(), base.outputs.as_ref())?;
                self.result.outputs.is_some()
            }
            "dependsOn" => {
                self.result.depends_on =
                    self.process(key, target.depends_on.as_ref(), base.depends_on.as_ref())?;
                self.result.depends_on.is_some()
            }
            "inputs" => {
                self.result.inputs =
                    self.process(key, target.inputs.as_ref(), base.inputs.as_ref())?;
                self.result.inputs.is_some()
            }
            "defaultConfiguration" => {
                self.result.default_configuration = self.process(
                    key,
                    target.default_configuration.as_ref(),
                    base.default_configuration.as_ref(),
                )?;
                self.result.default_configuration.is_some()
            }
            "cache" => {
                self.result.cache =
                    self.process(key, target.cache.as_ref(), base.cache.as_ref())?;
                self.result.cache.is_some()
            }
            "metadata" => {
                self.result.metadata =
                    self.process(key, target.metadata.as_ref(), base.metadata.as_ref())?;
                self.result.metadata.is_some()
            }
            "parallelism" => {
                self.result.parallelism =
                    self.process(key, target.parallelism.as_ref(), base.parallelism.as_ref())?;
                self.result.parallelism.is_some()
            }
            "continuous" => {
                self.result.continuous =
                    self.process(key, target.continuous.as_ref(), base.continuous.as_ref())?;
                self.result.continuous.is_some()
            }
            "syncGenerators" => {
                self.result.sync_generators = self.process(
                    key,
                    target.sync_generators.as_ref(),
                    base.sync_generators.as_ref(),
                )?;
                self.result.sync_generators.is_some()
            }
            key => self.process_untyped(key)?,
        };
        if written {
            self.written.push(key.to_string());
        }
        Ok(())
    }

    fn process_untyped(&mut self, key: &str) -> Result<bool> {
        let (target, base) = (self.target.get(key), self.merge_base.get(key));
        let merged = self.process(key, target.as_ref(), base.as_ref())?;
        let written = merged.is_some();
        if let Some(merged) = merged {
            self.result.set(key, merged);
        }
        Ok(written)
    }

    fn process<T: TargetValue>(
        &mut self,
        key: &str,
        target: Option<&T>,
        base: Option<&T>,
    ) -> Result<Option<T>> {
        let source_key = format!("{}.{key}", self.identifier);
        let error_context = if self.source_map.is_some() {
            format!("Object at \"{source_key}\"")
        } else {
            "Object".to_string()
        };
        let ctx = context(
            self.source_map.as_deref_mut(),
            self.source_information,
            &source_key,
        );

        if self.has_spread && self.keys_before_spread.contains(key) {
            // The ambiguity belongs to the authored value, so check it even
            // when the base wins and the value is dropped.
            if let Some(target) = target {
                target.assert_no_integer_like_spread_key(&error_context)?;
            }
            return match (base, target) {
                (Some(base), _) => Ok(Some(base.clone())),
                (None, Some(target)) => {
                    T::merge(None, target, ctx, self.defer_spreads_without_base).map(Some)
                }
                (None, None) => Ok(None),
            };
        }

        match target {
            Some(target) => T::merge(base, target, ctx, self.defer_spreads_without_base).map(Some),
            None => Ok(base.cloned()),
        }
    }
}

/// Merges `target` over `base_target`. Most properties of `target` replace the
/// base's; options, configurations, ultracache and metadata merge when the
/// executors are compatible. With `defer_spreads_without_base`, a `'...'` with
/// no base is kept for a later merge layer; pass `false` only for a final
/// merge whose result is not merged onto a lower-priority base.
pub fn merge_target_configurations(
    target: &TargetConfiguration,
    base_target: Option<&mut TargetConfiguration>,
    source_map: Option<&mut SourceMap>,
    source_information: Option<&SourceInformation>,
    target_identifier: Option<&str>,
    defer_spreads_without_base: bool,
) -> Result<TargetConfiguration> {
    merge_target_layer(
        target,
        base_target,
        source_map,
        source_information,
        target_identifier,
        defer_spreads_without_base,
        false,
    )
}

/// [`merge_target_configurations`], where `shares_identity` says that TS
/// would hold one array or object as the executor or command of both sides.
pub(super) fn merge_target_layer(
    target: &TargetConfiguration,
    base_target: Option<&mut TargetConfiguration>,
    mut source_map: Option<&mut SourceMap>,
    source_information: Option<&SourceInformation>,
    target_identifier: Option<&str>,
    defer_spreads_without_base: bool,
    shares_identity: bool,
) -> Result<TargetConfiguration> {
    let identifier = display_identifier(target_identifier);
    let empty = TargetConfiguration::default();
    let base_ref: Option<&TargetConfiguration> = base_target.as_deref();

    let equals = if shares_identity {
        same_content
    } else {
        strict_equals
    };
    let is_compatible = targets_are_compatible(base_ref.unwrap_or(&empty), target, equals)?;

    if !is_compatible && let Some(source_map) = source_map.as_deref_mut() {
        source_map.retain(|key, _| !key.starts_with(identifier));
    }

    let merge_base = match base_ref {
        Some(base) if is_compatible => base,
        _ => &empty,
    };

    let target_keys = target_keys(target);
    let spread_position = target_keys.iter().position(|k| k == NX_SPREAD_TOKEN);
    let has_spread = is_compatible && spread_position.is_some();
    let keys_before_spread: HashSet<String> = match spread_position.filter(|_| has_spread) {
        Some(position) => target_keys[..position].iter().cloned().collect(),
        None => HashSet::new(),
    };

    // Thrown whatever the base, so the target-defaults staging merge and the
    // real merge fail alike.
    if let Some(first) = first_js_key(target_keys.iter().map(String::as_str))
        .filter(|first| spread_position.is_some() && matches_integer_like_key_pattern(first))
    {
        let context = match target_identifier.filter(|id| !id.is_empty()) {
            Some(id) => format!("Target at \"{id}\""),
            None => "Target".to_string(),
        };
        return Err(IntegerLikeSpreadKeyError::new(first, &context).into());
    }

    let preserve_spread_sentinel =
        spread_position.is_some() && defer_spreads_without_base && base_ref.is_none();

    let mut merge = TopLevelMerge {
        target,
        merge_base,
        has_spread,
        keys_before_spread,
        source_map: source_map.as_deref_mut(),
        source_information,
        identifier,
        defer_spreads_without_base,
        result: TargetConfiguration::default(),
        written: Vec::new(),
    };
    let mut sentinel_position = None;

    if is_compatible {
        if has_spread {
            // Base-only keys sit where `'...'` was authored, with the
            // pre-spread keys.
            let base_only_keys: Vec<String> = target_keys_of(base_ref)
                .into_iter()
                .filter(|k| !SKIP_FOR_OWN_MERGE.contains(&k.as_str()) && !target_keys.contains(k))
                .collect();
            let mut base_only_inserted = false;
            for key in &target_keys {
                if key == NX_SPREAD_TOKEN {
                    if !base_only_inserted {
                        base_only_inserted = true;
                        for base_key in &base_only_keys {
                            merge.process_key(base_key)?;
                        }
                    }
                    if preserve_spread_sentinel {
                        sentinel_position = Some(merge.written.len());
                    }
                    continue;
                }
                merge.process_key(key)?;
            }
            if !base_only_inserted {
                for base_key in &base_only_keys {
                    merge.process_key(base_key)?;
                }
            }
        } else {
            // `{ ...base, ...target }` order: shared keys stay at the base's
            // position.
            let merged_keys: indexmap::IndexSet<String> = target_keys_of(base_ref)
                .into_iter()
                .chain(target_keys.iter().cloned())
                .collect();
            for key in &merged_keys {
                merge.process_key(key)?;
            }
        }
    } else {
        for key in &target_keys {
            merge.process_key(key)?;
        }
    }
    let TopLevelMerge {
        mut result,
        written,
        ..
    } = merge;

    // The merge claims `targets.<name>` only when it changed the target's
    // identity; target-defaults stamps are always reclaimable.
    if let (Some(source_map), Some(info), Some(id)) = (
        source_map.as_deref_mut(),
        source_information,
        target_identifier.filter(|id| !id.is_empty()),
    ) {
        let identity_changed = !is_compatible
            || changes_runner(target, base_ref, "executor", equals)
            || changes_runner(target, base_ref, "command", equals)
            || supplies_new_options_identity(base_ref, target, equals)?;
        record_target_identity_source_map_info(source_map, id, info, identity_changed);
    }

    let mut appended = Vec::new();
    let default_options = base_ref.and_then(|b| b.options.as_ref());
    let target_options = target.options.as_ref();
    if target_options.is_some_and(is_truthy) || default_options.is_some_and(is_truthy) {
        let options = merge_options(
            target_options,
            default_options.filter(|_| is_compatible),
            source_map.as_deref_mut(),
            source_information,
            target_identifier,
            defer_spreads_without_base,
        )?;
        result.options = Some(options);
        appended.push("options");
        if let (Some(source_map), Some(info)) = (source_map.as_deref_mut(), source_information)
            && target_options.is_some_and(is_truthy)
        {
            source_map.insert(format!("{identifier}.options"), info.clone());
        }
    }

    let default_configurations = base_ref.and_then(|b| b.configurations.as_ref());
    let empty_configurations = Object::new();
    let target_configurations = match target.rest.get("configurations") {
        Some(value) => {
            let mut names = default_configurations
                .filter(|_| is_compatible)
                .into_iter()
                .flat_map(|base| base.keys().cloned())
                .chain(own_keys(value));
            if let Some(name) = names.next() {
                return Err(TargetMergingError::TypeError(format!(
                    "Cannot use 'in' operator to search for '{name}' in {}",
                    js_to_string(Some(value))
                )));
            }
            Some(&empty_configurations)
        }
        None => target.configurations.as_ref(),
    };
    if target_configurations.is_some() || default_configurations.is_some() {
        let configurations = merge_configurations(
            target_configurations,
            default_configurations.filter(|_| is_compatible),
            source_map.as_deref_mut(),
            source_information,
            target_identifier,
            defer_spreads_without_base,
        )?;
        result.configurations = Some(configurations);
        appended.push("configurations");
        if let (Some(source_map), Some(info)) = (source_map.as_deref_mut(), source_information)
            && target_configurations.is_some()
        {
            source_map.insert(format!("{identifier}.configurations"), info.clone());
        }
    }

    // `ultracache` skips the key-by-key pass; this overwrites whatever it
    // would have produced.
    let base_ultracache = base_ref.and_then(|b| b.ultracache.as_deref());
    if has_off_type_ultracache(target)
        || (is_compatible && base_ref.is_some_and(has_off_type_ultracache))
    {
        let merged = merge_untyped_ultracache(
            target.get("ultracache"),
            base_ref
                .filter(|_| is_compatible)
                .and_then(|base| base.get("ultracache")),
            source_map.as_deref_mut(),
            source_information,
            target_identifier,
            defer_spreads_without_base,
        )?;
        if let Some(merged) = merged {
            result.set("ultracache", merged);
            appended.push("ultracache");
        }
    } else if target.ultracache.is_some() || (is_compatible && base_ultracache.is_some()) {
        let merged = merge_ultracache(
            target.ultracache.as_deref(),
            base_ultracache.filter(|_| is_compatible),
            source_map.as_deref_mut(),
            source_information,
            target_identifier,
            defer_spreads_without_base,
        )?;
        if let Some(merged) = merged {
            result.ultracache = Some(Box::new(merged));
            appended.push("ultracache");
        }
    }

    if let Some(sentinel_position) = sentinel_position {
        let before = written[..sentinel_position].to_vec();
        let mut after = written[sentinel_position..].to_vec();
        after.extend(appended.iter().map(|k| k.to_string()));
        result.spread = Some(Spread { before, after });
    }

    let off_type_metadata = target
        .rest
        .get("metadata")
        .filter(|value| is_truthy(value))
        .map(|value| TargetMetadata::from_object(spread_object(value.clone())));
    if let Some(metadata) = target.metadata.as_deref().or(off_type_metadata.as_ref()) {
        let matching_metadata = base_target.and_then(|b| b.metadata.as_deref_mut());
        let merged = merge_metadata(
            source_map,
            source_information,
            &format!("{identifier}.metadata"),
            metadata,
            matching_metadata,
        )?;
        result.metadata = Some(Box::new(merged));
        result.rest.shift_remove("metadata");
        if let Some(spread) = result.spread.as_mut()
            && !written.iter().any(|k| k == "metadata")
        {
            spread.after.push("metadata".into());
        }
    }

    Ok(result)
}

fn target_keys_of(target: Option<&TargetConfiguration>) -> Vec<String> {
    target.map(target_keys).unwrap_or_default()
}

/// Whether two targets' options can merge, so `@nx/js:tsc` options never
/// merge into `@nx/webpack:webpack`. Executors that differ are incompatible,
/// and so are run-commands or run-script targets with different commands or
/// scripts.
pub fn is_compatible_target(a: &TargetConfiguration, b: &TargetConfiguration) -> Result<bool> {
    targets_are_compatible(a, b, strict_equals)
}

fn targets_are_compatible(
    a: &TargetConfiguration,
    b: &TargetConfiguration,
    equals: Equals,
) -> Result<bool> {
    if !names_runner(a, "executor") || !names_runner(b, "executor") {
        return Ok(true);
    }
    let (Some(a_executor), Some(b_executor)) = (&a.executor, &b.executor) else {
        return Ok(equals(
            a.get("executor").as_ref(),
            b.get("executor").as_ref(),
        ));
    };
    if a_executor != b_executor {
        return Ok(false);
    }

    if a_executor == "nx:run-commands" {
        let a_command = runnable_command(a.options.as_ref(), "a.options?.commands?.join")?;
        let b_command = runnable_command(b.options.as_ref(), "b.options?.commands?.join")?;
        let one_has_no_command = !a_command.as_ref().is_some_and(is_truthy)
            || !b_command.as_ref().is_some_and(is_truthy);
        return Ok(one_has_no_command || equals(a_command.as_ref(), b_command.as_ref()));
    }

    if a_executor == "nx:run-script" {
        let a_script = option(a.options.as_ref(), "script");
        let b_script = option(b.options.as_ref(), "script");
        let one_has_no_script = !a_script.as_deref().is_some_and(is_truthy)
            || !b_script.as_deref().is_some_and(is_truthy);
        return Ok(one_has_no_script || equals(a_script.as_deref(), b_script.as_deref()));
    }

    Ok(true)
}

/// A run-commands or run-script layer that supplies the command or script the
/// base lacked changed what the target runs, as setting an executor does.
fn supplies_new_options_identity(
    base_target: Option<&TargetConfiguration>,
    target: &TargetConfiguration,
    equals: Equals,
) -> Result<bool> {
    let base_options = base_target.and_then(|b| b.options.as_ref());
    let executor = match target.rest.get("executor") {
        Some(value) if !value.is_null() => return Ok(false),
        _ => target
            .executor
            .as_deref()
            .or_else(|| base_target.and_then(|b| b.executor.as_deref())),
    };
    if executor == Some("nx:run-commands") {
        let base_command = runnable_command(base_options, "baseTarget?.options?.commands?.join")?;
        let target_command =
            runnable_command(target.options.as_ref(), "target.options?.commands?.join")?;
        return Ok(target_command.as_ref().is_some_and(is_truthy)
            && !equals(target_command.as_ref(), base_command.as_ref()));
    }
    if executor == Some("nx:run-script") {
        let target_script = option(target.options.as_ref(), "script");
        let base_script = option(base_options, "script");
        return Ok(target_script.as_deref().is_some_and(is_truthy)
            && !equals(target_script.as_deref(), base_script.as_deref()));
    }
    Ok(false)
}

/// Replaces `{projectRoot}` and `{projectName}` in every string option, and
/// strips a leading `{workspaceRoot}` or `{workspaceRoot}/`.
pub fn resolve_nx_tokens_in_options(
    object: Option<&Value>,
    project: &ProjectConfiguration,
    key: &str,
) -> Result<Value> {
    let mut result = match object {
        Some(Value::Array(items)) => Value::Array(items.clone()),
        Some(object) => Value::Object(spread_entries(object)),
        None => Value::Object(Object::new()),
    };
    let Some(object) = object.filter(|o| !o.is_null()) else {
        return Ok(result);
    };

    let project_name = project.name.as_deref().unwrap_or("undefined");

    for opt in own_keys(object) {
        let value = get_property(object, &opt).expect("own key");
        match value.as_ref() {
            Value::String(value) => {
                let mut value = value.clone();
                if let Some(rest) = value.strip_prefix("{workspaceRoot}") {
                    value = rest.strip_prefix('/').unwrap_or(rest).to_string();
                }
                if value.contains("{workspaceRoot}") {
                    return Err(TargetMergingError::MisplacedWorkspaceRoot(key.to_string()));
                }
                let value = js_replace_all(&value, "{projectRoot}", &project.root);
                let value = js_replace_all(&value, "{projectName}", project_name);
                set_property(&mut result, opt, Value::String(value))?;
            }
            nested @ (Value::Object(_) | Value::Array(_)) => {
                let resolved =
                    resolve_nx_tokens_in_options(Some(nested), project, &format!("{key}.{opt}"))?;
                set_property(&mut result, opt, resolved)?;
            }
            _ => {}
        }
    }
    Ok(result)
}

/// `str.replace(/needle/g, replacement)` with a literal needle and no capture
/// groups, expanding `$$`, `$&`, `` $` `` and `$'` in the replacement.
fn js_replace_all(haystack: &str, needle: &str, replacement: &str) -> String {
    if !haystack.contains(needle) {
        return haystack.to_string();
    }
    let mut out = String::new();
    let mut last = 0;
    for (position, matched) in haystack.match_indices(needle) {
        out.push_str(&haystack[last..position]);
        let mut chars = replacement.chars().peekable();
        while let Some(c) = chars.next() {
            if c != '$' {
                out.push(c);
                continue;
            }
            match chars.peek() {
                Some('$') => {
                    out.push('$');
                    chars.next();
                }
                Some('&') => {
                    out.push_str(matched);
                    chars.next();
                }
                Some('`') => {
                    out.push_str(&haystack[..position]);
                    chars.next();
                }
                Some('\'') => {
                    out.push_str(&haystack[position + matched.len()..]);
                    chars.next();
                }
                _ => out.push('$'),
            }
        }
        last = position + matched.len();
    }
    out.push_str(&haystack[last..]);
    out
}

/// `target.options?.command ?? target.options?.commands?.join(' && ')`.
fn runnable_command(options: Option<&Value>, join_expression: &str) -> Result<Option<Value>> {
    if let Some(command) = option(options, "command").filter(|c| !c.is_null()) {
        return Ok(Some(command.into_owned()));
    }
    match option(options, "commands").as_deref() {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(commands)) => Ok(Some(Value::String(
            commands
                .iter()
                .map(|c| match c {
                    Value::Null => String::new(),
                    c => js_to_string(Some(c)),
                })
                .collect::<Vec<_>>()
                .join(" && "),
        ))),
        Some(_) => Err(TargetMergingError::TypeError(format!(
            "{join_expression} is not a function"
        ))),
    }
}

/// `target?.options?.[key]`, given `target?.options`.
fn option<'a>(options: Option<&'a Value>, key: &str) -> Option<std::borrow::Cow<'a, Value>> {
    get_property(options.filter(|o| !o.is_null())?, key)
}

/// `target.executor` or `target.command`, when it is a string.
fn runner<'a>(target: &'a TargetConfiguration, key: &str) -> Option<&'a String> {
    match key {
        "executor" => target.executor.as_ref(),
        _ => target.command.as_ref(),
    }
}

/// Whether `target[key]`, its executor or command, is truthy.
pub fn names_runner(target: &TargetConfiguration, key: &str) -> bool {
    match runner(target, key) {
        Some(name) => !name.is_empty(),
        None => target.rest.get(key).is_some_and(is_truthy),
    }
}

/// `target[key] !== undefined && target[key] !== base?.[key]`.
fn changes_runner(
    target: &TargetConfiguration,
    base: Option<&TargetConfiguration>,
    key: &str,
    equals: Equals,
) -> bool {
    match runner(target, key) {
        Some(name) => base.and_then(|b| runner(b, key)) != Some(name),
        None => target
            .rest
            .get(key)
            .is_some_and(|value| !equals(Some(value), base.and_then(|b| b.get(key)).as_ref())),
    }
}

type Equals = fn(Option<&Value>, Option<&Value>) -> bool;

/// `===` between values TS holds as one object.
fn same_content(a: Option<&Value>, b: Option<&Value>) -> bool {
    a == b
}

/// `===` where `None` is `undefined`. Objects and arrays are distinct
/// references, so never equal.
fn strict_equals(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Value::Number(a)), Some(Value::Number(b))) => a == b,
        (Some(Value::Object(_) | Value::Array(_)), _)
        | (_, Some(Value::Object(_) | Value::Array(_))) => false,
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

fn is_spread_value(value: &Value) -> bool {
    value.get(NX_SPREAD_TOKEN) == Some(&Value::Bool(true))
}

/// `value ? value[key] : undefined`.
fn truthy_property<'a>(value: Option<&'a Value>, key: &str) -> Option<std::borrow::Cow<'a, Value>> {
    value
        .filter(|v| is_truthy(v))
        .and_then(|v| get_property(v, key))
}

/// `{ ...value }`.
fn spread_entries(value: &Value) -> Object {
    let mut object = Object::new();
    for key in own_keys(value) {
        let entry = get_property(value, &key).expect("own key").into_owned();
        js_insert(&mut object, key, entry);
    }
    object
}

fn get_property_mut<'a>(value: &'a mut Value, key: &str) -> Option<&'a mut Value> {
    match value {
        Value::Object(object) => object.get_mut(key),
        Value::Array(items) => array_index(key).and_then(|i| items.get_mut(i)),
        _ => None,
    }
}

/// `target[key] = value`. An array drops a key that is not an index and fills
/// a hole with `null`, as JSON shows it.
fn set_property(target: &mut Value, key: String, value: Value) -> Result<()> {
    match target {
        Value::Object(object) => js_insert(object, key, value),
        Value::Array(items) => {
            if let Some(index) = array_index(&key) {
                if index >= items.len() {
                    items.resize(index + 1, Value::Null);
                }
                items[index] = value;
            }
        }
        Value::Null => {
            return Err(TargetMergingError::TypeError(format!(
                "Cannot set properties of null (setting '{key}')"
            )));
        }
        _ => {}
    }
    Ok(())
}

fn array_index(key: &str) -> Option<usize> {
    matches_integer_like_key_pattern(key)
        .then(|| key.parse().ok())
        .flatten()
}

/// A template literal's rendering of a possibly undefined identifier.
fn display_identifier(target_identifier: Option<&str>) -> &str {
    target_identifier.unwrap_or("undefined")
}

fn context<'a>(
    source_map: Option<&'a mut SourceMap>,
    source_information: Option<&'a SourceInformation>,
    key: &'a str,
) -> Option<SourceMapContext<'a>> {
    match (source_map, source_information) {
        (Some(source_map), Some(source_information)) => Some(SourceMapContext {
            source_map,
            key,
            source_information,
        }),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use serde::de::DeserializeOwned;

    use super::*;

    /// Parses JSON into the key order JS would give the same literal.
    fn v(json: &str) -> Value {
        fn js_order(value: Value) -> Value {
            match value {
                Value::Object(object) => {
                    let mut ordered = Object::new();
                    for (key, value) in object {
                        js_insert(&mut ordered, key, js_order(value));
                    }
                    Value::Object(ordered)
                }
                Value::Array(items) => Value::Array(items.into_iter().map(js_order).collect()),
                value => value,
            }
        }
        js_order(serde_json::from_str(json).unwrap())
    }

    fn typed<T: DeserializeOwned>(json: &str) -> T {
        serde_json::from_str(json).unwrap()
    }

    fn t(json: &str) -> TargetConfiguration {
        typed(json)
    }

    fn inputs(json: &str) -> Option<Vec<InputEntry>> {
        Some(typed(json))
    }

    fn depends_on(json: &str) -> Option<Vec<TargetDependency>> {
        Some(typed(json))
    }

    fn ultracache(json: &str) -> Option<Box<TargetUltracacheSettings>> {
        Some(typed(json))
    }

    fn info(file: &str, plugin: &str) -> SourceInformation {
        (Some(file.to_string()), plugin.to_string())
    }

    fn merge(target: &str, base: Option<&str>) -> TargetConfiguration {
        let mut base = base.map(t);
        merge_target_configurations(&t(target), base.as_mut(), None, None, None, true).unwrap()
    }

    fn merge_err(target: &str, base: Option<&str>) -> String {
        let mut base = base.map(t);
        merge_target_configurations(&t(target), base.as_mut(), None, None, None, true)
            .unwrap_err()
            .to_string()
    }

    fn merge_mapped(
        target: &str,
        base: &str,
        source_map: &mut SourceMap,
        source: SourceInformation,
        identifier: &str,
    ) -> TargetConfiguration {
        let mut base = t(base);
        merge_target_configurations(
            &t(target),
            Some(&mut base),
            Some(source_map),
            Some(&source),
            Some(identifier),
            true,
        )
        .unwrap()
    }

    fn map_of(entries: &[(&str, SourceInformation)]) -> SourceMap {
        entries
            .iter()
            .map(|(k, s)| (k.to_string(), s.clone()))
            .collect()
    }

    fn at(value: &Value, path: &[&str]) -> Value {
        path.iter()
            .fold(value, |value, key| value.get(key).expect("path exists"))
            .clone()
    }

    fn keys(object: &Object) -> Vec<&str> {
        object.keys().map(String::as_str).collect()
    }

    fn options(target: &TargetConfiguration) -> &Value {
        target.options.as_ref().expect("options")
    }

    fn configurations(target: &TargetConfiguration) -> &Object {
        target.configurations.as_ref().expect("configurations")
    }

    #[test]
    fn does_not_merge_top_level_properties_for_incompatible_targets() {
        assert_eq!(
            merge(
                r#"{"executor":"target2","outputs":["output1"]}"#,
                Some(r#"{"executor":"target","inputs":["input1"]}"#)
            ),
            t(r#"{"executor":"target2","outputs":["output1"]}"#)
        );
    }

    #[test]
    fn merges_options_when_compatible() {
        let merged = merge(
            r#"{"executor":"target","options":{"a":"project-value-a"}}"#,
            Some(
                r#"{"executor":"target","options":{"a":"default-value-a","b":"default-value-b"}}"#,
            ),
        );
        assert_eq!(
            options(&merged),
            &v(r#"{"a":"project-value-a","b":"default-value-b"}"#)
        );

        let merged = merge(
            r#"{"executor":"target","options":{"a":"project-value"}}"#,
            Some(r#"{"options":{"a":"default-value","b":"default-value"}}"#),
        );
        assert_eq!(
            options(&merged),
            &v(r#"{"a":"project-value","b":"default-value"}"#)
        );

        let merged = merge(
            r#"{"options":{"a":"project-value"}}"#,
            Some(r#"{"executor":"target","options":{"a":"default-value","b":"default-value"}}"#),
        );
        assert_eq!(
            options(&merged),
            &v(r#"{"a":"project-value","b":"default-value"}"#)
        );
    }

    #[test]
    fn does_not_merge_options_when_executors_differ() {
        let merged = merge(
            r#"{"executor":"other","options":{"a":"project-value"}}"#,
            Some(r#"{"executor":"default-executor","options":{"b":"default-value"}}"#),
        );
        assert_eq!(options(&merged), &v(r#"{"a":"project-value"}"#));
    }

    const PROJECT_CONFIGURATIONS: &str =
        r#"{"dev":{"foo":"project-value-foo"},"prod":{"bar":"project-value-bar"}}"#;
    const DEFAULT_CONFIGURATIONS: &str = r#"{"dev":{"foo":"default-value-foo","other":"default-value-other"},"baz":{"x":"default-value-x"}}"#;
    const MERGED_CONFIGURATIONS: &str = r#"{"dev":{"foo":"project-value-foo","other":"default-value-other"},"prod":{"bar":"project-value-bar"},"baz":{"x":"default-value-x"}}"#;

    #[test]
    fn merges_configurations_when_compatible() {
        for (target_executor, base_executor) in [
            (r#""executor":"target","#, r#""executor":"target","#),
            (r#""executor":"target","#, ""),
            ("", r#""executor":"target","#),
        ] {
            let merged = merge(
                &format!(r#"{{{target_executor}"configurations":{PROJECT_CONFIGURATIONS}}}"#),
                Some(&format!(
                    r#"{{{base_executor}"configurations":{DEFAULT_CONFIGURATIONS}}}"#
                )),
            );
            assert_eq!(
                Value::Object(configurations(&merged).clone()),
                v(MERGED_CONFIGURATIONS)
            );
        }
    }

    #[test]
    fn does_not_merge_configurations_when_executors_differ() {
        let merged = merge(
            &format!(r#"{{"executor":"other","configurations":{PROJECT_CONFIGURATIONS}}}"#),
            Some(&format!(
                r#"{{"executor":"target","configurations":{DEFAULT_CONFIGURATIONS}}}"#
            )),
        );
        assert_eq!(
            Value::Object(configurations(&merged).clone()),
            v(PROJECT_CONFIGURATIONS)
        );
    }

    #[test]
    fn merges_default_configuration() {
        for (target, base) in [
            (
                r#"{"executor":"target","defaultConfiguration":"dev"}"#,
                r#"{"executor":"target","defaultConfiguration":"prod"}"#,
            ),
            (
                r#"{"executor":"target","defaultConfiguration":"dev"}"#,
                r#"{"defaultConfiguration":"prod"}"#,
            ),
            (
                r#"{"defaultConfiguration":"dev"}"#,
                r#"{"executor":"target","defaultConfiguration":"prod"}"#,
            ),
            (
                r#"{"executor":"other","defaultConfiguration":"dev"}"#,
                r#"{"executor":"target","defaultConfiguration":"prod"}"#,
            ),
        ] {
            assert_eq!(
                merge(target, Some(base)).default_configuration.as_deref(),
                Some("dev")
            );
        }
    }

    #[test]
    fn merges_two_run_commands_targets() {
        let merged = merge(
            r#"{"outputs":["{projectRoot}/outputfile.json"],"options":{"command":"eslint . -o outputfile.json"}}"#,
            Some(
                r#"{"cache":true,"inputs":["default","{workspaceRoot}/.eslintrc.json","{workspaceRoot}/apps/third-app/.eslintrc.json","{workspaceRoot}/tools/eslint-rules/**/*",{"externalDependencies":["eslint"]}],"options":{"cwd":"apps/third-app","command":"eslint ."},"executor":"nx:run-commands","configurations":{}}"#,
            ),
        );
        // Declared fields keep struct order, so only the values are compared.
        assert_eq!(
            merged,
            t(
                r#"{"cache":true,"configurations":{},"executor":"nx:run-commands","inputs":["default","{workspaceRoot}/.eslintrc.json","{workspaceRoot}/apps/third-app/.eslintrc.json","{workspaceRoot}/tools/eslint-rules/**/*",{"externalDependencies":["eslint"]}],"options":{"command":"eslint . -o outputfile.json","cwd":"apps/third-app"},"outputs":["{projectRoot}/outputfile.json"]}"#
            )
        );
    }

    #[test]
    fn merges_when_the_base_uses_command_sugar() {
        let merged = merge(
            r#"{"outputs":["{projectRoot}/outputfile.json"],"options":{"command":"eslint . -o outputfile.json"}}"#,
            Some(
                r#"{"cache":true,"inputs":["default"],"options":{"cwd":"apps/third-app"},"configurations":{},"command":"eslint ."}"#,
            ),
        );
        assert_eq!(
            merged,
            t(
                r#"{"cache":true,"command":"eslint .","configurations":{},"inputs":["default"],"options":{"command":"eslint . -o outputfile.json","cwd":"apps/third-app"},"outputs":["{projectRoot}/outputfile.json"]}"#
            )
        );
    }

    #[test]
    fn merges_ultracache_mode() {
        let merged = merge(
            r#"{"executor":"nx:run-commands","ultracache":{"ignoreReads":["tmp/**"]}}"#,
            Some(r#"{"executor":"nx:run-commands","ultracache":{"mode":"warn"}}"#),
        );
        assert_eq!(
            merged.ultracache,
            ultracache(r#"{"ignoreReads":["tmp/**"]}"#)
        );

        let merged = merge(
            r#"{"executor":"nx:run-commands","ultracache":{"...":true,"ignoreReads":["tmp/**"]}}"#,
            Some(r#"{"executor":"nx:run-commands","ultracache":{"mode":"warn"}}"#),
        );
        assert_eq!(
            merged.ultracache,
            ultracache(r#"{"mode":"warn","ignoreReads":["tmp/**"]}"#)
        );
    }

    #[test]
    fn does_not_merge_cache_for_incompatible_targets() {
        let merged = merge(
            r#"{"executor":"foo"}"#,
            Some(r#"{"executor":"bar","cache":true}"#),
        );
        assert_eq!(merged.cache, None);
    }

    #[test]
    fn merges_collect_stats() {
        for (ultracache, base, expected) in [
            (None, r#"{"collectStats":true}"#, Some(true)),
            (None, r#"{"collectStats":false}"#, Some(false)),
            (
                Some(r#"{"...":true}"#),
                r#"{"collectStats":true}"#,
                Some(true),
            ),
            (
                Some(r#"{"...":true,"collectStats":false}"#),
                r#"{"collectStats":true}"#,
                Some(false),
            ),
            (
                Some(r#"{"...":true,"collectStats":true}"#),
                r#"{"collectStats":false}"#,
                Some(true),
            ),
            (
                Some(r#"{"collectStats":false,"...":true}"#),
                r#"{"collectStats":true}"#,
                Some(true),
            ),
            (
                Some(r#"{"collectStats":true,"...":true}"#),
                r#"{"collectStats":false}"#,
                Some(false),
            ),
            (
                Some(r#"{"collectStats":false}"#),
                r#"{"collectStats":true}"#,
                Some(false),
            ),
            (
                Some(r#"{"ignoreReads":["tmp/**"]}"#),
                r#"{"collectStats":true}"#,
                None,
            ),
        ] {
            let target = match ultracache {
                Some(u) => format!(r#"{{"executor":"nx:run-commands","ultracache":{u}}}"#),
                None => r#"{"executor":"nx:run-commands"}"#.to_string(),
            };
            let merged = merge(
                &target,
                Some(&format!(
                    r#"{{"executor":"nx:run-commands","ultracache":{base}}}"#
                )),
            );
            assert_eq!(
                merged.ultracache.unwrap().settings.collect_stats,
                expected,
                "{ultracache:?} over {base}"
            );
        }
    }

    #[test]
    fn merges_ultracache_objects() {
        let base = r#"{"executor":"nx:run-commands","ultracache":{"mode":"off","ignoreReads":["tmp/**"]}}"#;
        assert_eq!(
            merge(r#"{"executor":"nx:run-commands"}"#, Some(base)).ultracache,
            ultracache(r#"{"mode":"off","ignoreReads":["tmp/**"]}"#)
        );
        assert_eq!(
            merge(
                r#"{"executor":"nx:run-commands","ultracache":{"ignoreWrites":["scratch/**"]}}"#,
                Some(base)
            )
            .ultracache,
            ultracache(r#"{"ignoreWrites":["scratch/**"]}"#)
        );
        assert_eq!(
            merge(
                r#"{"executor":"nx:run-commands","ultracache":{"...":true,"ignoreWrites":["scratch/**"]}}"#,
                Some(base)
            )
            .ultracache,
            ultracache(r#"{"mode":"off","ignoreReads":["tmp/**"],"ignoreWrites":["scratch/**"]}"#)
        );
    }

    #[test]
    fn does_not_inherit_ultracache_from_incompatible_targets() {
        let merged = merge(
            r#"{"executor":"foo"}"#,
            Some(r#"{"executor":"bar","ultracache":{"mode":"off"}}"#),
        );
        assert_eq!(merged.ultracache, None);

        let merged = merge(
            r#"{"executor":"foo","ultracache":{"...":true,"ignoreWrites":["scratch/**"]}}"#,
            Some(r#"{"executor":"bar","ultracache":{"mode":"off","ignoreReads":["tmp/**"]}}"#),
        );
        assert_eq!(
            merged.ultracache,
            ultracache(r#"{"...":true,"ignoreWrites":["scratch/**"]}"#)
        );
    }

    #[test]
    fn resolves_spreads_inside_ultracache_globs() {
        assert_eq!(
            merge(
                r#"{"executor":"nx:run-commands","ultracache":{"ignoreReads":["...","tmp/**"]}}"#,
                Some(r#"{"executor":"nx:run-commands","ultracache":{"ignoreReads":["dist/**"]}}"#)
            )
            .ultracache,
            ultracache(r#"{"ignoreReads":["dist/**","tmp/**"]}"#)
        );
        assert_eq!(
            merge(
                r#"{"executor":"nx:run-commands","ultracache":{"...":true,"ignoreWrites":["...","scratch/**"]}}"#,
                Some(
                    r#"{"executor":"nx:run-commands","ultracache":{"mode":"off","ignoreWrites":["dist/**"]}}"#
                )
            )
            .ultracache,
            ultracache(r#"{"mode":"off","ignoreWrites":["dist/**","scratch/**"]}"#)
        );
        assert_eq!(
            merge(
                r#"{"executor":"nx:run-commands","ultracache":{"ignoreReads":["..."],"ignoreWrites":["..."]}}"#,
                Some(
                    r#"{"executor":"nx:run-commands","ultracache":{"ignoreReads":["dist/**"],"ignoreWrites":["out/**"]}}"#
                )
            )
            .ultracache,
            ultracache(r#"{"ignoreReads":["dist/**"],"ignoreWrites":["out/**"]}"#)
        );
    }

    #[test]
    fn keeps_falsy_and_array_ultracache_values() {
        for ultracache in ["false", "[]"] {
            let target = format!(r#"{{"executor":"nx:run-commands","ultracache":{ultracache}}}"#);
            let base = r#"{"executor":"nx:run-commands","ultracache":{"mode":"off"}}"#;
            for base in [None, Some(base)] {
                assert_eq!(merge(&target, base).get("ultracache"), Some(v(ultracache)));
            }
        }
    }

    #[test]
    fn honours_authored_position_of_ultracache_globs() {
        let base = Some(
            r#"{"executor":"nx:run-commands","ultracache":{"ignoreReads":["dist/**"],"mode":"off"}}"#,
        );
        assert_eq!(
            merge(
                r#"{"executor":"nx:run-commands","ultracache":{"ignoreReads":["tmp/**"],"...":true}}"#,
                base
            )
            .ultracache,
            ultracache(r#"{"ignoreReads":["dist/**"],"mode":"off"}"#)
        );
        assert_eq!(
            merge(
                r#"{"executor":"nx:run-commands","ultracache":{"...":true,"ignoreReads":["tmp/**"]}}"#,
                base
            )
            .ultracache,
            ultracache(r#"{"ignoreReads":["tmp/**"],"mode":"off"}"#)
        );
    }

    #[test]
    fn spreads_arrays_in_target_properties_options_and_configurations() {
        let merged = merge(
            r#"{"executor":"nx:run-commands","inputs":["production","...","{workspaceRoot}/.eslintrc.json"]}"#,
            Some(r#"{"executor":"nx:run-commands","inputs":["default","{projectRoot}/**/*"]}"#),
        );
        assert_eq!(
            merged.inputs,
            inputs(
                r#"["production","default","{projectRoot}/**/*","{workspaceRoot}/.eslintrc.json"]"#
            )
        );

        let merged = merge(
            r#"{"executor":"nx:run-commands","options":{"assets":["new-asset","...","trailing-asset"]}}"#,
            Some(
                r#"{"executor":"nx:run-commands","options":{"assets":["base-asset-1","base-asset-2"]}}"#,
            ),
        );
        assert_eq!(
            at(options(&merged), &["assets"]),
            v(r#"["new-asset","base-asset-1","base-asset-2","trailing-asset"]"#)
        );

        let merged = merge(
            r#"{"executor":"nx:run-commands","options":{"env":{"NEW_VAR":"new-value","...":true,"OVERRIDE_VAR":"overridden"}}}"#,
            Some(
                r#"{"executor":"nx:run-commands","options":{"env":{"BASE_VAR":"base-value","OVERRIDE_VAR":"original"}}}"#,
            ),
        );
        assert_eq!(
            at(options(&merged), &["env"]),
            v(r#"{"NEW_VAR":"new-value","BASE_VAR":"base-value","OVERRIDE_VAR":"overridden"}"#)
        );

        let merged = merge(
            r#"{"executor":"nx:run-commands","configurations":{"prod":{"fileReplacements":[{"replace":"new.ts","with":"new.prod.ts"},"..."]}}}"#,
            Some(
                r#"{"executor":"nx:run-commands","configurations":{"prod":{"fileReplacements":[{"replace":"env.ts","with":"env.prod.ts"}]}}}"#,
            ),
        );
        assert_eq!(
            at(&configurations(&merged)["prod"], &["fileReplacements"]),
            v(
                r#"[{"replace":"new.ts","with":"new.prod.ts"},{"replace":"env.ts","with":"env.prod.ts"}]"#
            )
        );
    }

    #[test]
    fn tracks_sources_for_spread_array_elements() {
        let mut map = map_of(&[
            ("targets.build", info("base.json", "base-plugin")),
            ("targets.build.inputs", info("base.json", "base-plugin")),
        ]);
        let merged = merge_mapped(
            r#"{"executor":"nx:run-commands","inputs":["new-input","...","trailing-input"]}"#,
            r#"{"executor":"nx:run-commands","inputs":["base-input"]}"#,
            &mut map,
            info("nx.json", "override-plugin"),
            "targets.build",
        );
        assert_eq!(
            merged.inputs,
            inputs(r#"["new-input","base-input","trailing-input"]"#)
        );
        assert_eq!(
            map["targets.build.inputs"],
            info("nx.json", "override-plugin")
        );
        assert_eq!(
            map["targets.build.inputs.0"],
            info("nx.json", "override-plugin")
        );
        assert_eq!(
            map["targets.build.inputs.1"],
            info("base.json", "base-plugin")
        );
        assert_eq!(
            map["targets.build.inputs.2"],
            info("nx.json", "override-plugin")
        );
    }

    #[test]
    fn keeps_provenance_of_unchanged_scalars() {
        let vite = info("vite.config.ts", "@nx/vite/plugin");
        let defaults = info("nx.json", "nx/target-defaults");

        let mut map = map_of(&[
            ("targets.build", vite.clone()),
            ("targets.build.executor", vite.clone()),
        ]);
        let merged = merge_mapped(
            r#"{"executor":"@nx/vite:build","cache":true}"#,
            r#"{"executor":"@nx/vite:build"}"#,
            &mut map,
            defaults.clone(),
            "targets.build",
        );
        assert_eq!(merged.executor.as_deref(), Some("@nx/vite:build"));
        assert_eq!(map["targets.build.executor"], vite);
        assert_eq!(map["targets.build.cache"], defaults);

        let mut map = SourceMap::new();
        merge_mapped(
            r#"{"executor":"nx:run-commands"}"#,
            "{}",
            &mut map,
            defaults.clone(),
            "targets.build",
        );
        assert_eq!(map["targets.build.executor"], defaults);

        let mut map = map_of(&[("targets.build.executor", vite.clone())]);
        merge_mapped(
            r#"{"executor":"nx:run-commands"}"#,
            r#"{"executor":"@nx/vite:build"}"#,
            &mut map,
            info("nx.json", "other-plugin"),
            "targets.build",
        );
        assert_eq!(
            map["targets.build.executor"],
            info("nx.json", "other-plugin")
        );

        let some = info("plugin.config.ts", "some-plugin");
        let mut map = map_of(&[
            ("targets.run.command", some.clone()),
            ("targets.run.cache", some.clone()),
        ]);
        merge_mapped(
            r#"{"command":"echo hi","cache":true,"parallelism":false}"#,
            r#"{"command":"echo hi","cache":true}"#,
            &mut map,
            defaults.clone(),
            "targets.run",
        );
        assert_eq!(map["targets.run.command"], some);
        assert_eq!(map["targets.run.cache"], some);
        assert_eq!(map["targets.run.parallelism"], defaults);
    }

    #[test]
    fn decides_target_node_ownership_by_identity() {
        let vite = info("vite.config.ts", "@nx/vite/plugin");
        let mut map = map_of(&[("targets.build", vite.clone())]);
        merge_mapped(
            r#"{"executor":"@nx/vite:build","cache":true}"#,
            r#"{"executor":"@nx/vite:build"}"#,
            &mut map,
            info("nx.json#targetDefaults.build", "nx/target-defaults"),
            "targets.build",
        );
        assert_eq!(map["targets.build"], vite);

        let a = info("a.config.ts", "plugin-a");
        let b = info("b.config.ts", "plugin-b");

        let mut map = map_of(&[("targets.build", a.clone())]);
        merge_mapped(
            r#"{"executor":"nx:run-commands","cache":true}"#,
            r#"{"executor":"nx:run-commands"}"#,
            &mut map,
            b.clone(),
            "targets.build",
        );
        assert_eq!(map["targets.build"], a);

        let mut map = map_of(&[
            ("targets.build", a.clone()),
            ("targets.build.cache", a.clone()),
        ]);
        merge_mapped(
            r#"{"executor":"@acme/b:build"}"#,
            r#"{"cache":true}"#,
            &mut map,
            b.clone(),
            "targets.build",
        );
        assert_eq!(map["targets.build"], b);
        assert_eq!(map["targets.build.cache"], a);

        let mut map = map_of(&[("targets.build", a.clone())]);
        merge_mapped(
            r#"{"options":{"command":"vite build"}}"#,
            r#"{"executor":"nx:run-commands"}"#,
            &mut map,
            b.clone(),
            "targets.build",
        );
        assert_eq!(map["targets.build"], b);

        let mut map = map_of(&[("targets.test", a.clone())]);
        merge_mapped(
            r#"{"options":{"script":"test"}}"#,
            r#"{"executor":"nx:run-script"}"#,
            &mut map,
            b.clone(),
            "targets.test",
        );
        assert_eq!(map["targets.test"], b);

        let mut map = map_of(&[("targets.build", a.clone())]);
        merge_mapped(
            r#"{"options":{"command":"vite build"},"cache":true}"#,
            r#"{"executor":"nx:run-commands","options":{"command":"vite build"}}"#,
            &mut map,
            b,
            "targets.build",
        );
        assert_eq!(map["targets.build"], a);
    }

    #[test]
    fn rejects_integer_like_keys_alongside_a_spread_even_when_incompatible() {
        assert!(
            merge_err(
                r#"{"executor":"@acme/b:build","123":"ambiguous","...":true}"#,
                Some(r#"{"executor":"@acme/a:build"}"#)
            )
            .contains("integer-like key")
        );
    }

    #[test]
    fn rejects_nested_integer_like_spreads_under_pre_spread_keys() {
        let nested = r#"{"...":true,"123":"ambiguous"}"#;
        let nv: Value = serde_json::from_str(nested).unwrap();
        eprintln!(
            "NV {:?} {:?}",
            nv,
            assert_no_integer_like_spread_key(Some(&nv), "x")
        );
        let t: TargetConfiguration = serde_json::from_str(&format!(
            r#"{{"executor":"nx:run-commands","metadataThing":{nested},"...":true}}"#
        ))
        .unwrap();
        eprintln!("RV {:?}", t.rest);
        assert!(
            merge_err(
                &format!(r#"{{"executor":"nx:run-commands","metadataThing":{nested},"...":true}}"#),
                Some(r#"{"executor":"nx:run-commands","inputs":["production"]}"#)
            )
            .contains("integer-like key")
        );
        assert!(
            merge_err(
                &format!(r#"{{"executor":"nx:run-commands","metadataThing":{nested},"...":true}}"#),
                Some(r#"{"executor":"nx:run-commands","metadataThing":{"existing":"base-value"},"inputs":["production"]}"#)
            )
            .contains("integer-like key")
        );
        assert!(
            merge_err(
                &format!(r#"{{"executor":"nx:run-commands","configurations":{{"prod":{nested},"...":true}}}}"#),
                Some(r#"{"executor":"nx:run-commands","configurations":{"prod":{"existing":"base-value"}}}"#)
            )
            .contains("integer-like key")
        );
    }

    #[test]
    fn replaces_arrays_without_a_spread() {
        assert_eq!(
            merge(
                r#"{"executor":"nx:run-commands","inputs":["only-new-input"]}"#,
                Some(r#"{"executor":"nx:run-commands","inputs":["base-input-1","base-input-2"]}"#)
            )
            .inputs,
            inputs(r#"["only-new-input"]"#)
        );
    }

    #[test]
    fn spreads_at_the_options_level() {
        let base = Some(
            r#"{"executor":"nx:run-commands","options":{"baseOption":"base-value","sharedOption":"original"}}"#,
        );
        let merged = merge(
            r#"{"executor":"nx:run-commands","options":{"myNewOption":"new-value","...":true,"sharedOption":"overridden"}}"#,
            base,
        );
        assert_eq!(
            options(&merged),
            &v(
                r#"{"myNewOption":"new-value","baseOption":"base-value","sharedOption":"overridden"}"#
            )
        );

        let base = Some(
            r#"{"executor":"nx:run-commands","options":{"outputPath":"dist/inferred","tsConfig":"tsconfig.app.json"}}"#,
        );
        assert_eq!(
            options(&merge(
                r#"{"executor":"nx:run-commands","options":{"outputPath":"dist/my-override","...":true}}"#,
                base
            )),
            &v(r#"{"outputPath":"dist/inferred","tsConfig":"tsconfig.app.json"}"#)
        );
        assert_eq!(
            options(&merge(
                r#"{"executor":"nx:run-commands","options":{"...":true,"outputPath":"dist/my-override"}}"#,
                base
            )),
            &v(r#"{"outputPath":"dist/my-override","tsConfig":"tsconfig.app.json"}"#)
        );
        assert_eq!(
            options(&merge(
                r#"{"executor":"nx:run-commands","options":{"brandNewOption":"value","...":true}}"#,
                Some(r#"{"executor":"nx:run-commands","options":{"existingOption":"base-value"}}"#)
            )),
            &v(r#"{"brandNewOption":"value","existingOption":"base-value"}"#)
        );
    }

    #[test]
    fn spreads_at_the_target_root() {
        let base = Some(
            r#"{"executor":"nx:run-commands","dependsOn":["typecheck"],"inputs":["production"]}"#,
        );
        let merged = merge(
            r#"{"executor":"nx:run-commands","dependsOn":["lint"],"...":true}"#,
            base,
        );
        assert_eq!(merged.depends_on, depends_on(r#"["typecheck"]"#));
        assert_eq!(merged.inputs, inputs(r#"["production"]"#));
        assert_eq!(merged.spread, None);

        let merged = merge(
            r#"{"executor":"nx:run-commands","...":true,"dependsOn":["lint"]}"#,
            base,
        );
        assert_eq!(merged.depends_on, depends_on(r#"["lint"]"#));
        assert_eq!(merged.inputs, inputs(r#"["production"]"#));

        let merged = merge(
            r#"{"executor":"nx:run-commands","cache":true,"...":true}"#,
            Some(r#"{"executor":"nx:run-commands","inputs":["production"]}"#),
        );
        assert_eq!(merged.cache, Some(true));
        assert_eq!(merged.inputs, inputs(r#"["production"]"#));

        let merged = merge(
            r#"{"executor":"nx:webpack:webpack","dependsOn":["lint"],"...":true}"#,
            Some(r#"{"executor":"nx:run-commands","inputs":["production"]}"#),
        );
        assert_eq!(merged.inputs, None);
        assert_eq!(merged.depends_on, depends_on(r#"["lint"]"#));

        let merged = merge(
            r#"{"executor":"nx:run-commands","options":{"myOption":"my-value"},"...":true}"#,
            Some(
                r#"{"executor":"nx:run-commands","options":{"baseOption":"base-value","myOption":"base-my-value"},"inputs":["production"]}"#,
            ),
        );
        assert_eq!(
            options(&merged),
            &v(r#"{"myOption":"my-value","baseOption":"base-value"}"#)
        );
        assert_eq!(merged.inputs, inputs(r#"["production"]"#));
    }

    #[test]
    fn spreads_at_the_configurations_level() {
        let merged = merge(
            r#"{"executor":"nx:run-commands","configurations":{"my-config":{"outputPath":"dist/custom"},"...":true}}"#,
            Some(
                r#"{"executor":"nx:run-commands","configurations":{"production":{"sourceMap":false},"development":{"sourceMap":true}}}"#,
            ),
        );
        let merged_configurations = configurations(&merged);
        assert_eq!(
            merged_configurations["my-config"],
            v(r#"{"outputPath":"dist/custom"}"#)
        );
        assert_eq!(
            merged_configurations["production"],
            v(r#"{"sourceMap":false}"#)
        );
        assert_eq!(
            merged_configurations["development"],
            v(r#"{"sourceMap":true}"#)
        );
        assert!(!merged_configurations.contains_key("..."));
        assert_eq!(
            keys(merged_configurations),
            ["my-config", "production", "development"]
        );

        let merged = merge(
            r#"{"executor":"nx:run-commands","configurations":{"...":true,"production":{"outputPath":"dist/my-override"}}}"#,
            Some(
                r#"{"executor":"nx:run-commands","configurations":{"production":{"sourceMap":false,"outputPath":"dist/base"},"development":{"sourceMap":true}}}"#,
            ),
        );
        assert_eq!(
            at(&configurations(&merged)["production"], &["outputPath"]),
            v(r#""dist/my-override""#)
        );
        assert_eq!(
            configurations(&merged)["development"],
            v(r#"{"sourceMap":true}"#)
        );
    }

    #[test]
    fn checks_target_compatibility() {
        let cases = [
            (r#"{"executor":"nx:run-commands"}"#, "{}", true),
            (
                r#"{"executor":"nx:run-commands"}"#,
                r#"{"executor":"nx:run-commands"}"#,
                true,
            ),
            (
                r#"{"executor":"nx:run-commands"}"#,
                r#"{"executor":"other-executor"}"#,
                false,
            ),
            (
                r#"{"executor":"nx:run-commands","options":{"command":"echo"}}"#,
                r#"{"executor":"nx:run-commands","options":{"command":"echo"}}"#,
                true,
            ),
            (
                r#"{"executor":"nx:run-commands","options":{"command":"echo"}}"#,
                r#"{"executor":"nx:run-commands","options":{"command":"echo2"}}"#,
                false,
            ),
            (
                r#"{"executor":"nx:run-commands","options":{"command":"echo"}}"#,
                r#"{"executor":"nx:run-commands","options":{"commands":["echo","other"]}}"#,
                false,
            ),
        ];
        for (a, b, expected) in cases {
            assert_eq!(
                is_compatible_target(&t(a), &t(b)).unwrap(),
                expected,
                "{a} / {b}"
            );
        }
    }

    #[test]
    fn deferred_target_spread_keeps_the_override_winning() {
        let intermediate = merge_target_configurations(
            &t(r#"{"...":true,"cache":true}"#),
            None,
            None,
            None,
            Some("targets.build"),
            true,
        )
        .unwrap();
        assert_eq!(
            intermediate.spread,
            Some(Spread {
                before: vec![],
                after: vec!["cache".into()],
            })
        );
        let mut base = t(r#"{"cache":false}"#);
        let last = merge_target_configurations(
            &intermediate,
            Some(&mut base),
            None,
            None,
            Some("targets.build"),
            true,
        )
        .unwrap();
        assert_eq!(last.cache, Some(true));
    }

    #[test]
    fn deferred_configuration_spread_keeps_the_override_winning() {
        let intermediate = merge_target_configurations(
            &t(r#"{"configurations":{"...":true,"prod":{"optimization":false}}}"#),
            None,
            None,
            None,
            Some("targets.build"),
            true,
        )
        .unwrap();
        let mut base = t(r#"{"configurations":{"prod":{"optimization":true}}}"#);
        let last = merge_target_configurations(
            &intermediate,
            Some(&mut base),
            None,
            None,
            Some("targets.build"),
            true,
        )
        .unwrap();
        assert_eq!(
            configurations(&last)["prod"],
            v(r#"{"optimization":false}"#)
        );
    }

    #[test]
    fn resolves_command_sugar() {
        let resolved = resolve_command_syntactic_sugar(
            t(r#"{"command":"echo","options":{"cwd":"x"}}"#),
            "libs/a",
        )
        .unwrap();
        // Declared fields keep struct order, so only the values are compared.
        assert_eq!(
            resolved,
            t(r#"{"options":{"cwd":"x","command":"echo"},"executor":"nx:run-commands"}"#)
        );

        let error =
            resolve_command_syntactic_sugar(t(r#"{"command":"echo","executor":"x"}"#), "libs/a")
                .unwrap_err();
        assert_eq!(
            error.to_string(),
            "Project at libs/a should not have executor and command both configured."
        );
    }

    #[test]
    fn resolves_command_sugar_for_off_type_values() {
        let resolved = resolve_command_syntactic_sugar(
            t(r#"{"command":["echo","hi"],"executor":null}"#),
            "libs/a",
        )
        .unwrap();
        assert_eq!(
            resolved,
            t(r#"{"options":{"command":["echo","hi"]},"executor":"nx:run-commands"}"#)
        );
        assert!(!resolved.rest.contains_key("executor"));
    }

    #[test]
    fn rejects_primitive_configurations_that_name_a_configuration() {
        let merge = |target: &str, base: &str| {
            merge_target_configurations(&t(target), Some(&mut t(base)), None, None, None, true)
        };
        assert_eq!(
            merge(r#"{"configurations":"prod"}"#, "{}")
                .unwrap_err()
                .to_string(),
            "Cannot use 'in' operator to search for '0' in prod"
        );
        assert_eq!(
            merge(
                r#"{"configurations":true}"#,
                r#"{"configurations":{"dev":{}}}"#
            )
            .unwrap_err()
            .to_string(),
            "Cannot use 'in' operator to search for 'dev' in true"
        );
        let merged = merge(r#"{"configurations":true}"#, "{}").unwrap();
        assert_eq!(merged, t(r#"{"configurations":{}}"#));
    }

    #[test]
    fn resolves_nx_tokens() {
        let project: ProjectConfiguration = typed(r#"{"root":"libs/$&a","name":"a"}"#);
        let resolved = resolve_nx_tokens_in_options(
            Some(&v(
                r#"{"a":"{workspaceRoot}/dist/{projectRoot}","b":["{projectName}",1],"c":{"d":"{workspaceRoot}x"}}"#,
            )),
            &project,
            "libs/a:build",
        )
        .unwrap();
        assert_eq!(
            resolved,
            v(r#"{"a":"dist/libs/{projectRoot}a","b":["a",1],"c":{"d":"x"}}"#)
        );

        let error = resolve_nx_tokens_in_options(
            Some(&v(r#"{"a":{"b":"dist/{workspaceRoot}"}}"#)),
            &project,
            "libs/a:build",
        )
        .unwrap_err();
        assert_eq!(
            error.to_string(),
            "The {workspaceRoot} token is only valid at the beginning of an option. (libs/a:build.a)"
        );

        let unnamed: ProjectConfiguration = typed(r#"{"root":"libs/a"}"#);
        assert_eq!(
            resolve_nx_tokens_in_options(Some(&v(r#"{"a":"{projectName}"}"#)), &unnamed, "k")
                .unwrap(),
            v(r#"{"a":"undefined"}"#)
        );
        assert_eq!(
            resolve_nx_tokens_in_options(None, &project, "k").unwrap(),
            v("{}")
        );
    }

    #[test]
    fn merges_metadata_into_the_base() {
        let mut map = SourceMap::new();
        let source = info("b.json", "plugin-b");
        let mut base: TargetMetadata =
            typed(r#"{"tags":["a"],"help":{"command":"x","examples":["e1"]}}"#);
        let merged = merge_metadata(
            Some(&mut map),
            Some(&source),
            "targets.build.metadata",
            &typed::<TargetMetadata>(
                r#"{"tags":["b"],"help":{"examples":["e2"],"extra":1},"technologies":["ts"],"description":"d"}"#,
            ),
            Some(&mut base),
        )
        .unwrap();
        // Declared fields keep struct order, so only the values are compared.
        assert_eq!(
            merged,
            typed(
                r#"{"tags":["a","b"],"help":{"command":"x","examples":["e1","e2"],"extra":1},"technologies":["ts"],"description":"d"}"#
            )
        );
        assert_eq!(base.rest["tags"], v(r#"["a","b"]"#));
        assert_eq!(base.help.unwrap().rest["extra"], v("1"));
        for key in [
            "targets.build.metadata.tags.1",
            "targets.build.metadata.help",
            "targets.build.metadata.help.examples.1",
            "targets.build.metadata.technologies",
            "targets.build.metadata.technologies.0",
            "targets.build.metadata.description",
        ] {
            assert_eq!(map.get(key), Some(&source), "{key}");
        }
        assert!(!map.contains_key("targets.build.metadata.tags.0"));
    }

    #[test]
    fn merges_project_metadata_one_level_deep() {
        let mut map = SourceMap::new();
        let source = (None, "plugin".to_string());
        let mut base: ProjectMetadata = typed(
            r#"{"targetGroups":{"E2E":["e2e"]},"js":{"packageName":"a","packageExports":["./a"]}}"#,
        );
        let merged = merge_metadata(
            Some(&mut map),
            Some(&source),
            "metadata",
            &typed::<ProjectMetadata>(
                r#"{"targetGroups":{"E2E":["e2e-ci"],"Build":["build"]},"js":{"packageExports":["./b"],"packageMain":"main.js"},"owners":{"@team":{}},"description":"d"}"#,
            ),
            Some(&mut base),
        )
        .unwrap();
        assert_eq!(
            merged,
            typed(
                r#"{"targetGroups":{"E2E":["e2e","e2e-ci"],"Build":["build"]},"js":{"packageName":"a","packageExports":["./a","./b"],"packageMain":"main.js"},"owners":{"@team":{}},"description":"d"}"#
            )
        );
        let mut recorded: Vec<&str> = map.keys().map(String::as_str).collect();
        recorded.sort();
        assert_eq!(
            recorded,
            [
                "metadata.description",
                "metadata.js",
                "metadata.js.packageExports.1",
                "metadata.owners",
                "metadata.owners.@team",
                "metadata.targetGroups",
                "metadata.targetGroups.E2E.1",
            ]
        );
    }

    #[test]
    fn merging_metadata_into_a_null_base_value_throws() {
        // `help` is typed and cannot be null, so an undeclared key holds it.
        let mut base: TargetMetadata = typed(r#"{"custom":null}"#);
        let error = merge_metadata(
            None,
            None,
            "metadata",
            &typed::<TargetMetadata>(r#"{"custom":{"x":1}}"#),
            Some(&mut base),
        )
        .unwrap_err();
        assert_eq!(
            error.to_string(),
            "Cannot set properties of null (setting 'x')"
        );
    }

    #[test]
    fn replaces_with_js_substitution_patterns() {
        assert_eq!(
            js_replace_all("a{x}b", "{x}", "$$-$&-$`-$'-$1"),
            "a$-{x}-a-b-$1b"
        );
    }

    fn ready_when(target: &TargetConfiguration) -> Value {
        target.get("readyWhen").unwrap_or(Value::Null)
    }

    #[test]
    fn spreads_a_ready_when_over_the_inherited_check() {
        let merged = merge(
            r#"{"executor":"e","readyWhen":{"...":true,"timeout":5000}}"#,
            Some(r#"{"executor":"e","readyWhen":{"port":4200,"timeout":1000}}"#),
        );
        assert_eq!(ready_when(&merged), v(r#"{"port":4200,"timeout":5000}"#));
    }

    #[test]
    fn lets_the_inherited_check_win_a_key_authored_before_the_spread() {
        let merged = merge(
            r#"{"executor":"e","readyWhen":{"timeout":5000,"...":true,"interval":50}}"#,
            Some(r#"{"executor":"e","readyWhen":{"port":4200,"timeout":1000}}"#),
        );
        assert_eq!(
            ready_when(&merged),
            v(r#"{"timeout":1000,"port":4200,"interval":50}"#)
        );
    }

    #[test]
    fn keeps_a_ready_when_spread_with_no_base_for_a_later_layer() {
        let merged = merge(
            r#"{"executor":"e","readyWhen":{"timeout":5000,"...":true}}"#,
            None,
        );
        assert_eq!(
            keys(ready_when(&merged).as_object().unwrap()),
            ["timeout", "..."]
        );
    }

    #[test]
    fn replaces_the_inherited_check_with_one_that_does_not_spread() {
        let merged = merge(
            r#"{"executor":"e","readyWhen":{"url":"http://localhost"}}"#,
            Some(r#"{"executor":"e","readyWhen":{"port":4200,"timeout":1000}}"#),
        );
        assert_eq!(ready_when(&merged), v(r#"{"url":"http://localhost"}"#));
    }

    #[test]
    fn keeps_a_ready_when_spread_that_finds_no_check() {
        let spread = r#"{"executor":"e","readyWhen":{"...":true,"timeout":5000}}"#;
        for base in [
            r#"{"executor":"e"}"#,
            r#"{"executor":"e","readyWhen":null}"#,
        ] {
            let merge_last = |target: &str, base: &mut TargetConfiguration| {
                merge_target_configurations(&t(target), Some(base), None, None, None, false)
                    .unwrap()
            };
            let mut merged = merge_last(spread, &mut t(base));
            assert_eq!(ready_when(&merged), v(r#"{"timeout":5000}"#), "{base}");
            // The layer above still extends or replaces it.
            let extended = merge_last(
                r#"{"executor":"e","readyWhen":{"...":true,"port":4200}}"#,
                &mut merged,
            );
            assert_eq!(
                ready_when(&extended),
                v(r#"{"timeout":5000,"port":4200}"#),
                "{base}"
            );
        }
    }

    #[test]
    fn merges_values_their_types_cannot_hold_as_any_js_value() {
        for (base, target, key, expected) in [
            (
                r#"{"cache":false}"#,
                r#"{"cache":"true"}"#,
                "cache",
                r#""true""#,
            ),
            (
                r#"{"cache":"true"}"#,
                r#"{"cache":false}"#,
                "cache",
                "false",
            ),
            (r#"{"cache":true}"#, r#"{"cache":null}"#, "cache", "null"),
            (
                r#"{"inputs":["a"]}"#,
                r#"{"inputs":["...",{"foo":1}]}"#,
                "inputs",
                r#"["a",{"foo":1}]"#,
            ),
            (
                r#"{"inputs":[{"foo":1}]}"#,
                r#"{"inputs":["b","..."]}"#,
                "inputs",
                r#"["b",{"foo":1}]"#,
            ),
            (
                r#"{"ultracache":{"mode":"disabled","ignoreReads":["a"]}}"#,
                r#"{"ultracache":{"...":true,"ignoreReads":["...","b"]}}"#,
                "ultracache",
                r#"{"mode":"disabled","ignoreReads":["a","b"]}"#,
            ),
            (
                r#"{"ultracache":{"mode":"on"}}"#,
                r#"{"ultracache":false}"#,
                "ultracache",
                "false",
            ),
            (
                r#"{"metadata":{"description":5,"technologies":["a"]}}"#,
                r#"{"metadata":{"description":"d","technologies":["b"]}}"#,
                "metadata",
                r#"{"description":"d","technologies":["a","b"]}"#,
            ),
        ] {
            let merged = merge(target, Some(base));
            assert_eq!(merged.get(key), Some(v(expected)), "{target} over {base}");
            assert_eq!(merged.present_keys().filter(|k| *k == key).count(), 1);
        }
    }

    #[test]
    fn refuses_an_integer_like_key_in_a_ready_when_spread_the_base_wins() {
        let error = merge_err(
            r#"{"executor":"e","readyWhen":{"1":1,"...":true},"...":true}"#,
            Some(r#"{"executor":"e","readyWhen":{"port":4200}}"#),
        );
        assert!(error.contains("integer-like"), "{error}");
    }
}
