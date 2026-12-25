//! project-graph/utils/project-configuration/source-maps.ts. Keys are
//! dot-delimited paths into a project configuration, such as
//! `targets.build.inputs.0.projects`.

use indexmap::IndexMap;

/// `[file, plugin]`: the file a plugin read the value from, if any.
pub type SourceInformation = (Option<String>, String);

/// One project's source map.
pub type SourceMap = IndexMap<String, SourceInformation>;

/// `ConfigurationSourceMaps`: source maps by project root.
pub type ConfigurationSourceMaps = IndexMap<String, SourceMap>;

pub const TARGET_DEFAULTS_PLUGIN_NAME: &str = "nx/target-defaults";

/// `recordTargetIdentitySourceMapInfo`: target defaults never displace a
/// plugin's attribution, and a plugin displaces target defaults or takes over
/// when the target's identity changed.
pub fn record_target_identity_source_map_info(
    source_map: &mut SourceMap,
    key: &str,
    source_info: &SourceInformation,
    identity_changed: bool,
) {
    let Some(existing) = source_map.get(key) else {
        source_map.insert(key.to_string(), source_info.clone());
        return;
    };
    if source_info.1 == TARGET_DEFAULTS_PLUGIN_NAME {
        return;
    }
    if existing.1 == TARGET_DEFAULTS_PLUGIN_NAME || identity_changed {
        source_map.insert(key.to_string(), source_info.clone());
    }
}

/// `readArrayItemSourceInfo`: an item's own entry, else the array's.
pub fn read_array_item_source_info<'a>(
    source_map: &'a SourceMap,
    array_key: &str,
    item_index: usize,
) -> Option<&'a SourceInformation> {
    source_map
        .get(&format!("{array_key}.{item_index}"))
        .or_else(|| source_map.get(array_key))
}

/// `readObjectPropertySourceInfo`: a property's own entry, else the object's.
pub fn read_object_property_source_info<'a>(
    source_map: &'a SourceMap,
    object_key: &str,
    property_key: &str,
) -> Option<&'a SourceInformation> {
    source_map
        .get(&format!("{object_key}.{property_key}"))
        .or_else(|| source_map.get(object_key))
}

pub fn record_source_map_info(
    source_map: &mut SourceMap,
    key: &str,
    source_info: &SourceInformation,
) {
    source_map.insert(key.to_string(), source_info.clone());
}

/// `recordSourceMapKeysByIndex`: the same source for `{prefix}.{i}` from
/// `start_index` up to `len`.
pub fn record_source_map_keys_by_index(
    source_map: &mut SourceMap,
    prefix_key: &str,
    len: usize,
    source_info: &SourceInformation,
    start_index: usize,
) {
    for i in start_index..len {
        source_map.insert(format!("{prefix_key}.{i}"), source_info.clone());
    }
}

pub fn target_source_map_key(target_name: &str) -> String {
    format!("targets.{target_name}")
}

pub fn target_option_source_map_key(target_name: &str, option_key: &str) -> String {
    format!("targets.{target_name}.options.{option_key}")
}

pub fn target_configurations_source_map_key(
    target_name: &str,
    configuration_name: Option<&str>,
    configuration_key: Option<&str>,
) -> String {
    let mut key = format!("targets.{target_name}.configurations");
    for part in [configuration_name, configuration_key]
        .into_iter()
        .flatten()
    {
        if !part.is_empty() {
            key.push('.');
            key.push_str(part);
        }
    }
    key
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(plugin: &str) -> SourceInformation {
        (Some("project.json".into()), plugin.into())
    }

    #[test]
    fn target_defaults_never_displace_a_plugin() {
        let mut map = SourceMap::new();
        record_target_identity_source_map_info(&mut map, "targets.build", &info("p"), false);
        record_target_identity_source_map_info(
            &mut map,
            "targets.build",
            &info(TARGET_DEFAULTS_PLUGIN_NAME),
            true,
        );
        assert_eq!(map["targets.build"].1, "p");
    }

    #[test]
    fn a_plugin_displaces_target_defaults_or_takes_over_a_changed_identity() {
        let mut map = SourceMap::new();
        record_target_identity_source_map_info(
            &mut map,
            "targets.build",
            &info(TARGET_DEFAULTS_PLUGIN_NAME),
            false,
        );
        record_target_identity_source_map_info(&mut map, "targets.build", &info("p"), false);
        assert_eq!(map["targets.build"].1, "p");
        record_target_identity_source_map_info(&mut map, "targets.build", &info("q"), false);
        assert_eq!(map["targets.build"].1, "p");
        record_target_identity_source_map_info(&mut map, "targets.build", &info("q"), true);
        assert_eq!(map["targets.build"].1, "q");
    }

    #[test]
    fn falls_back_to_the_containing_key() {
        let mut map = SourceMap::new();
        map.insert("targets.build.inputs".into(), info("p"));
        map.insert("targets.build.inputs.1".into(), info("q"));
        assert_eq!(
            read_array_item_source_info(&map, "targets.build.inputs", 0)
                .unwrap()
                .1,
            "p"
        );
        assert_eq!(
            read_array_item_source_info(&map, "targets.build.inputs", 1)
                .unwrap()
                .1,
            "q"
        );
    }

    #[test]
    fn builds_configuration_keys() {
        assert_eq!(
            target_configurations_source_map_key("build", Some("prod"), Some("x")),
            "targets.build.configurations.prod.x"
        );
        assert_eq!(
            target_configurations_source_map_key("build", None, None),
            "targets.build.configurations"
        );
    }
}
