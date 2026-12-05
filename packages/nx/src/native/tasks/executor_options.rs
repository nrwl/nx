//! `combineOptionsForExecutor` with `nx:run-commands`' schema, for the
//! keywords that schema uses

use std::sync::LazyLock;

use super::js_value::{JsObject, JsValue};

type Object = JsObject<JsValue>;

/// nx ships it with its native binary
static RUN_COMMANDS_SCHEMA: LazyLock<JsValue> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../executors/run-commands/schema.json"))
        .expect("run-commands' schema is JSON")
});

/// Names JS objects inherit, which its lookups find even when unset
pub(crate) const OBJECT_PROTOTYPE: [&str; 12] = [
    "constructor",
    "__defineGetter__",
    "__defineSetter__",
    "hasOwnProperty",
    "__lookupGetter__",
    "__lookupSetter__",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toString",
    "valueOf",
    "__proto__",
    "toLocaleString",
];

/// `runCommandsOptionsForTask`, from the JSON of `{ overrides, configuration,
/// options, configurations }`. Errors are for the executor to report, and so
/// is input that only JS reads exactly.
pub fn run_commands_options(input: &str, verbose: bool) -> Result<Object, String> {
    let input: JsValue = serde_json::from_str(input).map_err(|e| e.to_string())?;
    let part = |key| field(&input, key).filter(|v| **v != JsValue::Null);
    let Some(JsValue::Object(overrides)) = part("overrides") else {
        return Err("The task has no overrides object".into());
    };
    let options = match part("options") {
        Some(JsValue::Object(options)) => options.clone(),
        None => Object::default(),
        Some(_) => return Err("JS spreads options that are not an object".into()),
    };
    let mut configuration = None;
    if let (Some(name), Some(configurations)) = (
        part("configuration").filter(|c| c.truthy()),
        part("configurations").filter(|c| c.truthy()),
    ) {
        let JsValue::Object(configurations) = configurations else {
            return Err("JS indexes configurations that are not an object".into());
        };
        configuration = configurations.get(&name.template()).filter(|c| c.truthy());
    }
    if configuration.is_some_and(|c| c.as_object().is_none()) {
        return Err("JS assigns a configuration that is not an object".into());
    }
    for value in [part("overrides"), part("options"), configuration]
        .into_iter()
        .flatten()
    {
        inherited_key(value)?;
    }
    if let Some(key) = overrides
        .keys()
        .into_iter()
        .find(|key| OBJECT_PROTOTYPE.contains(&camel_case(key).as_str()))
    {
        return Err(format!("'{key}' names a property JS objects inherit"));
    }
    combine_options_for_executor(
        overrides,
        options,
        configuration,
        &RUN_COMMANDS_SCHEMA,
        verbose,
    )
}

fn inherited_key(value: &JsValue) -> Result<(), String> {
    match value {
        JsValue::Object(object) => {
            for (key, value) in object.entries() {
                if OBJECT_PROTOTYPE.contains(&key.as_str()) {
                    return Err(format!("'{key}' names a property JS objects inherit"));
                }
                inherited_key(value)?;
            }
            Ok(())
        }
        JsValue::Array(items) => items.iter().try_for_each(inherited_key),
        _ => Ok(()),
    }
}

fn field<'a>(value: &'a JsValue, key: &str) -> Option<&'a JsValue> {
    value.as_object()?.get(key)
}

fn properties(schema: &JsValue) -> Option<&Object> {
    field(schema, "properties")?.as_object()
}

fn is(value: Option<&JsValue>, s: &str) -> bool {
    value.and_then(JsValue::as_str) == Some(s)
}

/// `a === b`
fn strict_equals(a: &JsValue, b: &JsValue) -> bool {
    match (a, b) {
        (JsValue::Null, JsValue::Null) => true,
        (JsValue::Bool(a), JsValue::Bool(b)) => a == b,
        (JsValue::Number(a), JsValue::Number(b)) => a == b,
        (JsValue::String(a), JsValue::String(b)) => a == b,
        _ => false,
    }
}

/// `Array.prototype.includes`
fn includes(items: &[JsValue], value: &JsValue) -> bool {
    items.iter().any(|item| match (item, value) {
        (JsValue::Number(a), JsValue::Number(b)) if a.is_nan() && b.is_nan() => true,
        (item, value) => strict_equals(item, value),
    })
}

fn assign(target: &mut Object, source: &Object) {
    for (key, value) in source.entries() {
        target.set(&key, value.clone());
    }
}

fn combine_options_for_executor(
    overrides: &Object,
    mut combined: Object,
    configuration: Option<&JsValue>,
    schema: &JsValue,
    verbose: bool,
) -> Result<Object, String> {
    let r = coerce_types_in_options(convert_to_camel_case(overrides, schema), schema);
    if let Some(JsValue::Object(configuration)) = configuration {
        assign(&mut combined, configuration);
    }
    assign(&mut combined, &r);
    convert_smart_defaults_into_named_params(&mut combined, schema)?;
    set_defaults(&mut combined, schema);
    validate_object(&combined, schema)?;
    apply_verbosity(&mut combined, schema, verbose);
    Ok(combined)
}

fn camel_case(input: &str) -> String {
    let dash = input.find('-').map(|i| input[..i].encode_utf16().count());
    if dash.is_none_or(|i| i <= 1) {
        return input.to_string();
    }
    // `/-(.)/g`, whose `.` takes one UTF-16 unit and no line terminator
    let lower = input.to_lowercase();
    let mut out = String::with_capacity(lower.len());
    let mut chars = lower.chars().peekable();
    while let Some(c) = chars.next() {
        match chars.peek() {
            Some(&next) if c == '-' && !matches!(next, '\n' | '\r' | '\u{2028}' | '\u{2029}') => {
                // Upper-casing half a surrogate pair leaves it as it is
                if (next as u32) > 0xFFFF {
                    out.push(next);
                } else {
                    out.extend(next.to_uppercase());
                }
                chars.next();
            }
            _ => out.push(c),
        }
    }
    out
}

fn convert_to_camel_case(parsed: &Object, schema: &JsValue) -> Object {
    let mut out = Object::default();
    for (key, value) in parsed.entries() {
        let camel = camel_case(&key);
        let known = properties(schema)
            .and_then(|p| p.get(&camel))
            .is_some_and(JsValue::truthy);
        out.set(if known { &camel } else { &key }, value.clone());
    }
    out
}

fn coerce_types_in_options(mut opts: Object, schema: &JsValue) -> Object {
    for key in opts.keys() {
        let description = properties(schema).and_then(|p| p.get(&key));
        if let Some(value) = opts.get(&key).cloned() {
            opts.set(&key, coerce_type(description, value));
        }
    }
    opts
}

fn coerce_type(prop: Option<&JsValue>, value: JsValue) -> JsValue {
    let (Some(prop), JsValue::String(text)) = (prop.filter(|p| p.truthy()), &value) else {
        return value;
    };
    if let Some(one_of) = field(prop, "oneOf").filter(|o| o.truthy()) {
        for alternative in one_of.as_array().unwrap_or_default() {
            let coerced = coerce_type(Some(alternative), value.clone());
            if !strict_equals(&coerced, &value) {
                return coerced;
            }
        }
        return value;
    }
    let ty = field(prop, "type");
    if is(ty, "boolean") && (text.contains("true") || text.contains("false")) {
        return JsValue::Bool(text == "true");
    }
    if is(ty, "array") {
        let items = field(prop, "items").filter(|items| items.as_array().is_none());
        return JsValue::Array(
            text.split(',')
                .map(|v| coerce_type(items, JsValue::String(v.to_string())))
                .collect(),
        );
    }
    value
}

fn convert_smart_defaults_into_named_params(
    opts: &mut Object,
    schema: &JsValue,
) -> Result<(), String> {
    for (key, description) in properties(schema).into_iter().flat_map(Object::entries) {
        let source = field(description, "$default").and_then(|d| field(d, "$source"));
        if is(source, "unparsed") {
            let unparsed = opts
                .get("__overrides_unparsed__")
                .filter(|u| u.truthy())
                .cloned()
                .unwrap_or(JsValue::Array(vec![]));
            opts.set(&key, unparsed);
        }
    }
    // No property reads a positional argument, so all are left over
    match opts.get("_") {
        Some(JsValue::Array(argv)) if !argv.is_empty() => {}
        Some(JsValue::Object(_)) => return Err("JS reads an object '_' by its length".into()),
        Some(argv @ JsValue::String(_)) if argv.truthy() => {
            return Err("JS reads a string '_' as its characters".into());
        }
        _ => {
            opts.remove("_");
        }
    }
    opts.remove("__overrides_unparsed__");
    Ok(())
}

fn set_defaults(opts: &mut Object, schema: &JsValue) {
    if let Some(properties) = properties(schema) {
        set_defaults_in_object(opts, properties);
    }
}

fn set_defaults_in_object(opts: &mut Object, properties: &Object) {
    for (name, description) in properties.entries() {
        set_property_default(opts, &name, description);
    }
}

fn set_property_default(opts: &mut Object, name: &str, schema: &JsValue) {
    let empty = Object::default();
    let mut default = None;
    if is(field(schema, "type"), "array") {
        let items = field(schema, "items").filter(|i| i.truthy());
        let value_is_truthy = opts.get(name).is_some_and(JsValue::truthy);
        if value_is_truthy && items.is_some_and(|i| is(field(i, "type"), "object")) {
            let item_properties = items.and_then(properties).unwrap_or(&empty);
            if let Some(JsValue::Array(values)) = opts.get_mut(name) {
                for value in values {
                    if let JsValue::Object(value) = value {
                        set_defaults_in_object(value, item_properties);
                    }
                }
            }
        } else if !value_is_truthy && field(schema, "default").is_some_and(JsValue::truthy) {
            default = field(schema, "default");
        }
    } else {
        if !opts.contains(name) {
            default = field(schema, "default");
        }
        if is(field(schema, "type"), "object")
            && let Some(JsValue::Object(value)) = opts.get_mut(name)
        {
            set_defaults_in_object(value, properties(schema).unwrap_or(&empty));
        }
    }
    // An invalid default is left unset
    if let Some(default) = default
        && validate_property(name, default, Some(schema)).is_ok()
    {
        opts.set(name, default.clone());
    }
}

fn invalid_schema(name: &str, schema: &JsValue) -> String {
    format!(
        "Property '{name}' does not match the schema.\n{}'",
        schema.stringify_pretty()
    )
}

fn validate_object(opts: &Object, schema: &JsValue) -> Result<(), String> {
    if let Some(one_of) = field(schema, "oneOf").filter(|o| o.truthy()) {
        let mut matches = vec![];
        let mut errors = vec![];
        for description in one_of.as_array().unwrap_or_default() {
            match validate_object(opts, description) {
                Ok(()) => matches.push(description.stringify()),
                Err(e) => errors.push(e),
            }
        }
        let list = |items: Vec<String>| {
            items
                .iter()
                .map(|item| format!(" - {item}"))
                .collect::<Vec<_>>()
                .join("\n")
        };
        let opts_json = || JsValue::Object(opts.clone()).stringify_pretty();
        if matches.is_empty() {
            return Err(format!(
                "Options did not match schema: {}.\nPlease fix 1 of the following errors:\n{}",
                opts_json(),
                list(errors)
            ));
        }
        if matches.len() > 1 {
            return Err(format!(
                "Options did not match schema: {}.\nShould only match one of \n{}",
                opts_json(),
                list(matches)
            ));
        }
    }
    for required in field(schema, "required")
        .and_then(JsValue::as_array)
        .unwrap_or_default()
    {
        let required = required.template();
        if !opts.contains(&required) {
            return Err(format!("Required property '{required}' is missing"));
        }
    }
    let empty = Object::default();
    let known = properties(schema).unwrap_or(&empty);
    let additional = field(schema, "additionalProperties");
    if additional.is_some_and(|a| *a != JsValue::Bool(true)) {
        for (key, value) in opts.entries().filter(|(key, _)| !known.contains(key)) {
            if key == "_" {
                return Err(format!(
                    "Schema does not support positional arguments. Argument '{}' found",
                    value.template()
                ));
            }
            match additional {
                Some(JsValue::Bool(false)) => {
                    return Err(format!("'{key}' is not found in schema"));
                }
                Some(additional @ JsValue::Object(_)) => {
                    validate_property(&key, value, Some(additional))?
                }
                _ => {}
            }
        }
    }
    for (key, value) in opts.entries() {
        validate_property(&key, value, known.get(&key))?;
    }
    Ok(())
}

/// `{ type: schema.type, ...rule }`
fn with_type(schema: &JsValue, rule: &JsValue) -> JsValue {
    let mut merged = Object::default();
    if let Some(ty) = field(schema, "type").or_else(|| field(rule, "type")) {
        merged.set("type", ty.clone());
    }
    if let JsValue::Object(rule) = rule {
        assign(&mut merged, rule);
    }
    JsValue::Object(merged)
}

fn validate_property(name: &str, value: &JsValue, schema: Option<&JsValue>) -> Result<(), String> {
    let Some(schema) = schema.filter(|s| s.truthy()) else {
        return Ok(());
    };
    if let Some(rules) = field(schema, "oneOf").filter(|r| r.truthy()) {
        let Some(rules) = rules.as_array() else {
            return Err("Invalid schema file. oneOf must be an array.".into());
        };
        let passing = rules
            .iter()
            .filter(|rule| validate_property(name, value, Some(&with_type(schema, rule))).is_ok())
            .count();
        if passing != 1 {
            return Err(invalid_schema(name, schema));
        }
        return Ok(());
    }

    let ty = field(schema, "type");
    match value {
        JsValue::String(_) | JsValue::Number(_) | JsValue::Bool(_) => {
            let does_not_match = format!(
                "Property '{name}' does not match the schema. '{}'",
                value.template()
            );
            if let Some(ty) = ty.filter(|t| t.truthy())
                && ty.as_str() != Some(value.type_of())
            {
                return Err(format!("{does_not_match} should be a '{}'.", ty.template()));
            }
            if let Some(allowed) = field(schema, "enum").filter(|e| e.truthy())
                && !includes(allowed.as_array().unwrap_or_default(), value)
            {
                return Err(format!(
                    "{does_not_match} should be one of {}.",
                    allowed.template()
                ));
            }
            Ok(())
        }
        JsValue::Array(values) => {
            if !is(ty, "array") {
                return Err(invalid_schema(name, schema));
            }
            let any = JsValue::Object(Object::default());
            let items = field(schema, "items")
                .filter(|i| i.truthy())
                .unwrap_or(&any);
            values
                .iter()
                .try_for_each(|value| validate_property(name, value, Some(items)))
        }
        JsValue::Null if is(ty, "null") => Ok(()),
        JsValue::Null => Err(invalid_schema(name, schema)),
        JsValue::Object(object) => {
            if !is(ty, "object") {
                return Err(invalid_schema(name, schema));
            }
            validate_object(object, schema)
        }
    }
}

fn apply_verbosity(options: &mut Object, schema: &JsValue, verbose: bool) {
    let open = field(schema, "additionalProperties") == Some(&JsValue::Bool(true))
        || properties(schema).is_some_and(|p| p.contains("verbose"));
    if open && verbose {
        options.set("verbose", JsValue::Bool(true));
    }
}

#[cfg(test)]
mod tests;
