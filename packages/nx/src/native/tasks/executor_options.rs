//! `combineOptionsForExecutor`, for any executor's schema

use std::collections::HashSet;
use std::sync::LazyLock;

use super::js_value::{JsObject, JsValue, array_index, string_to_number};
use super::orchestrator::core::{JsError, PlanError};

mod js_regex;
mod validate;

pub(crate) type Object = JsObject<JsValue>;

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

#[derive(Debug, Clone, PartialEq)]
pub struct ExecutorOptions {
    pub options: Object,
    /// What `warnDeprecations` passes `logger.warn`, in order
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum CombineError {
    /// `combineOptionsForExecutor` throws `message`, having logged `warnings`
    Thrown {
        message: String,
        warnings: Vec<String>,
    },
    /// Only JS knows what it returns or throws for this input
    Unmirrored(String),
}

enum Fail {
    Thrown(String),
    Unmirrored(String),
}

type Check<T = ()> = Result<T, Fail>;

fn thrown<T>(message: String) -> Check<T> {
    Err(Fail::Thrown(message))
}

fn unmirrored<T>(reason: impl Into<String>) -> Check<T> {
    Err(Fail::Unmirrored(reason.into()))
}

/// `combineOptionsForExecutor`, from `{ overrides, configuration, options,
/// configurations }` and the schema `normalizeExecutorSchema` returns
pub fn combine_options_for_executor(
    task: &JsValue,
    schema: &JsValue,
    default_project_name: Option<&str>,
    relative_cwd: Option<&str>,
    verbose: bool,
) -> Result<ExecutorOptions, CombineError> {
    let mut warnings = vec![];
    let combined = combine(
        task,
        schema,
        default_project_name,
        relative_cwd,
        verbose,
        &mut warnings,
    );
    match combined {
        Ok(options) => Ok(ExecutorOptions { options, warnings }),
        Err(Fail::Thrown(message)) => Err(CombineError::Thrown { message, warnings }),
        Err(Fail::Unmirrored(reason)) => Err(CombineError::Unmirrored(reason)),
    }
}

/// The options `runTask` combines for a run-commands task, from the JSON of
/// `{ overrides, configuration, options, configurations }`
pub fn run_commands_options(input: &str, verbose: bool) -> Result<Object, PlanError> {
    let task: JsValue = serde_json::from_str(input).map_err(|e| e.to_string())?;
    match combine_options_for_executor(&task, &RUN_COMMANDS_SCHEMA, None, None, verbose) {
        Ok(ExecutorOptions { options, warnings }) if warnings.is_empty() => Ok(options),
        Err(CombineError::Thrown { message, warnings }) if warnings.is_empty() => {
            let name = thrown_as_error(&message).then_some("Error");
            Err(PlanError::thrown(JsError { name, message }))
        }
        Ok(_) | Err(CombineError::Thrown { .. }) => Err("JS logs deprecation warnings".into()),
        Err(CombineError::Unmirrored(reason)) => Err(reason.into()),
    }
}

/// Whether JS throws `message` as an `Error` rather than a `SchemaError`
fn thrown_as_error(message: &str) -> bool {
    [
        "Options did not match schema",
        "Invalid schema file.",
        "$ref should",
        "Cannot resolve ",
    ]
    .iter()
    .any(|start| message.starts_with(start))
}

fn combine(
    task: &JsValue,
    schema: &JsValue,
    default_project_name: Option<&str>,
    relative_cwd: Option<&str>,
    verbose: bool,
    warnings: &mut Vec<String>,
) -> Check<Object> {
    let part = |key| field(task, key).filter(|v| **v != JsValue::Null);
    let Some(JsValue::Object(overrides)) = part("overrides") else {
        return unmirrored("The task has no overrides object");
    };
    let options = match part("options") {
        Some(JsValue::Object(options)) => options.clone(),
        None => Object::default(),
        Some(_) => return unmirrored("JS spreads options that are not an object"),
    };
    let mut configuration = None;
    if let (Some(name), Some(configurations)) = (
        part("configuration").filter(|c| c.truthy()),
        part("configurations").filter(|c| c.truthy()),
    ) {
        let JsValue::Object(configurations) = configurations else {
            return unmirrored("JS indexes configurations that are not an object");
        };
        configuration = configurations.get(&name.template()).filter(|c| c.truthy());
    }
    if configuration.is_some_and(|c| c.as_object().is_none()) {
        return unmirrored("JS assigns a configuration that is not an object");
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
        return unmirrored(format!("'{key}' names a property JS objects inherit"));
    }
    let Some(JsValue::Object(properties)) = field(schema, "properties") else {
        return unmirrored("JS reads properties that are not an object");
    };
    inherited_key(schema)?;
    let definitions = field(schema, "definitions").filter(|d| d.truthy());

    let r = coerce_types_in_options(convert_to_camel_case(overrides, properties), properties)?;
    let r = convert_aliases(&r, properties)?;
    let mut combined = options;
    if let Some(JsValue::Object(configuration)) = configuration {
        assign(&mut combined, configuration);
    }
    let mut combined = convert_aliases(&combined, properties)?;
    assign(&mut combined, &r);
    convert_smart_defaults_into_named_params(
        &mut combined,
        properties,
        default_project_name,
        relative_cwd,
    )?;
    warn_deprecations(&combined, properties, warnings);
    validate::set_defaults(&mut combined, properties, definitions)?;
    validate::validate_object(&combined, schema, definitions, 0)?;
    apply_verbosity(&mut combined, schema, properties, verbose);
    Ok(combined)
}

fn inherited_key(value: &JsValue) -> Check {
    match value {
        JsValue::Object(object) => {
            for (key, value) in object.entries() {
                if OBJECT_PROTOTYPE.contains(&key.as_str()) {
                    return unmirrored(format!("'{key}' names a property JS objects inherit"));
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

fn is(value: Option<&JsValue>, s: &str) -> bool {
    value.and_then(JsValue::as_str) == Some(s)
}

/// `a === b`
pub(crate) fn strict_equals(a: &JsValue, b: &JsValue) -> bool {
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

fn convert_to_camel_case(parsed: &Object, properties: &Object) -> Object {
    let mut out = Object::default();
    for (key, value) in parsed.entries() {
        let camel = camel_case(&key);
        let known = properties.get(&camel).is_some_and(JsValue::truthy);
        out.set(if known { &camel } else { &key }, value.clone());
    }
    out
}

/// `findSchemaForProperty`: the property `name` is or is an alias of
fn find_schema_for_property<'a>(
    name: &str,
    properties: &'a Object,
) -> Check<Option<(String, &'a JsValue)>> {
    if let Some(description) = properties.get(name) {
        return Ok(Some((name.to_string(), description)));
    }
    let name = JsValue::String(name.to_string());
    for (key, description) in properties.entries() {
        if *description == JsValue::Null {
            return unmirrored("JS reads the alias of a null property schema");
        }
        let alias = field(description, "alias").is_some_and(|a| strict_equals(a, &name));
        let aliases = field(description, "aliases")
            .and_then(JsValue::as_array)
            .is_some_and(|a| includes(a, &name));
        if alias || aliases {
            return Ok(Some((key, description)));
        }
    }
    Ok(None)
}

fn coerce_types_in_options(mut opts: Object, properties: &Object) -> Check<Object> {
    for key in opts.keys() {
        let description = find_schema_for_property(&key, properties)?.map(|(_, d)| d);
        if let Some(value) = opts.get(&key).cloned() {
            opts.set(&key, coerce_type(description, value)?);
        }
    }
    Ok(opts)
}

fn normalized_primitive_type(ty: Option<&JsValue>) -> Option<&str> {
    match ty?.as_str()? {
        "integer" => Some("number"),
        ty => Some(ty),
    }
}

fn coerce_type(prop: Option<&JsValue>, value: JsValue) -> Check<JsValue> {
    let (Some(prop), JsValue::String(text)) = (prop.filter(|p| p.truthy()), &value) else {
        return Ok(value);
    };
    if let Some(one_of) = field(prop, "oneOf").filter(|o| o.truthy()) {
        match one_of {
            JsValue::Array(alternatives) => {
                for alternative in alternatives {
                    let coerced = coerce_type(Some(alternative), value.clone())?;
                    if !strict_equals(&coerced, &value) {
                        return Ok(coerced);
                    }
                }
            }
            JsValue::Object(_) => return unmirrored("JS reads a oneOf object by its length"),
            // Its characters, or nothing, are no schemas to coerce to
            _ => {}
        }
        return Ok(value);
    }
    let ty = field(prop, "type");
    if let Some(JsValue::Array(types)) = ty {
        for ty in types {
            let mut rule = Object::default();
            rule.set("type", ty.clone());
            let coerced = coerce_type(Some(&JsValue::Object(rule)), value.clone())?;
            if !strict_equals(&coerced, &value) {
                return Ok(coerced);
            }
        }
        return Ok(value);
    }
    let primitive = normalized_primitive_type(ty);
    if primitive == Some("boolean") && (text.contains("true") || text.contains("false")) {
        return Ok(JsValue::Bool(text == "true"));
    }
    if primitive == Some("number") {
        let number = string_to_number(text);
        if !number.is_nan() {
            return Ok(JsValue::Number(number));
        }
    }
    if is(ty, "array") {
        let items = field(prop, "items").filter(|items| items.as_array().is_none());
        return text
            .split(',')
            .map(|v| coerce_type(items, JsValue::String(v.to_string())))
            .collect::<Check<_>>()
            .map(JsValue::Array);
    }
    Ok(value)
}

fn convert_aliases(opts: &Object, properties: &Object) -> Check<Object> {
    let mut out = Object::default();
    for (key, value) in opts.entries() {
        match find_schema_for_property(&key, properties)? {
            Some((name, _)) => out.set(&name, value.clone()),
            None => out.set(&key, value.clone()),
        }
    }
    Ok(out)
}

enum Argv {
    Items(Vec<JsValue>),
    /// A truthy number or boolean, which has no positions
    Primitive,
}

/// `argv[index]`, and the key it reads
fn positional_arg(argv: &Argv, index: Option<&JsValue>) -> Check<Option<(String, JsValue)>> {
    let key = index.map_or("undefined".into(), JsValue::template);
    let at = array_index(&key);
    match argv {
        Argv::Items(items) if at.is_some() => Ok(at
            .and_then(|i| items.get(i as usize))
            .map(|v| (key, v.clone()))),
        Argv::Items(items) if key == "length" => {
            Ok(Some((key, JsValue::Number(items.len() as f64))))
        }
        Argv::Primitive if at.is_some() || key == "length" => Ok(None),
        // Prototypes hold methods under other names
        _ => unmirrored(format!("JS reads '{key}' of '_' as a positional argument")),
    }
}

fn convert_smart_defaults_into_named_params(
    opts: &mut Object,
    properties: &Object,
    default_project_name: Option<&str>,
    relative_cwd: Option<&str>,
) -> Check {
    let argv = match opts.get("_").filter(|a| a.truthy()) {
        None => Argv::Items(vec![]),
        Some(JsValue::Array(items)) => Argv::Items(items.clone()),
        Some(JsValue::String(_)) => return unmirrored("JS reads a string '_' as its characters"),
        Some(JsValue::Object(_)) => return unmirrored("JS reads an object '_' by its length"),
        Some(_) => Argv::Primitive,
    };
    let project = default_project_name.filter(|p| !p.is_empty());
    let cwd = relative_cwd
        .filter(|c| !c.is_empty())
        .map(|c| c.replace('\\', "/"));
    let mut used = HashSet::new();
    for (key, description) in properties.entries() {
        let default = match description {
            JsValue::Null => return unmirrored("JS reads $default of a null property schema"),
            description => field(description, "$default"),
        };
        if default == Some(&JsValue::Null) {
            return unmirrored("JS reads $source of a null $default");
        }
        let source = default.and_then(|d| field(d, "$source"));
        let unset = !opts.contains(&key);
        let positional = match unset && is(source, "argv") {
            true => positional_arg(&argv, default.and_then(|d| field(d, "index")))?,
            false => None,
        };
        if let Some((index, value)) = positional.filter(|(_, value)| value.truthy()) {
            used.insert(index);
            opts.set(&key, coerce_type(Some(description), value)?);
        } else if is(source, "unparsed") {
            let unparsed = opts
                .get("__overrides_unparsed__")
                .filter(|u| u.truthy())
                .cloned()
                .unwrap_or(JsValue::Array(vec![]));
            opts.set(&key, unparsed);
        } else if unset
            && is(source, "projectName")
            && let Some(project) = project
        {
            opts.set(&key, JsValue::String(project.to_string()));
        } else if unset
            && let Some(cwd) = &cwd
            && ((is(field(description, "format"), "path")
                && field(description, "visible") == Some(&JsValue::Bool(false)))
                || is(source, "workingDirectory"))
        {
            opts.set(&key, JsValue::String(cwd.clone()));
        }
    }
    let left_over: Vec<JsValue> = match argv {
        Argv::Items(items) => items
            .into_iter()
            .enumerate()
            .filter(|(i, _)| !used.contains(&i.to_string()))
            .map(|(_, item)| item)
            .collect(),
        Argv::Primitive => vec![],
    };
    if left_over.is_empty() {
        opts.remove("_");
    } else {
        opts.set("_", JsValue::Array(left_over));
    }
    opts.remove("__overrides_unparsed__");
    Ok(())
}

fn warn_deprecations(opts: &Object, properties: &Object, warnings: &mut Vec<String>) {
    for key in opts.keys() {
        let deprecated = properties
            .get(&key)
            .and_then(|d| field(d, "x-deprecated"))
            .filter(|d| d.truthy());
        match deprecated {
            Some(JsValue::String(why)) => {
                warnings.push(format!("Option \"{key}\" is deprecated: {why}"))
            }
            Some(_) => warnings.push(format!("Option \"{key}\" is deprecated.")),
            None => {}
        }
    }
}

fn apply_verbosity(options: &mut Object, schema: &JsValue, properties: &Object, verbose: bool) {
    let open = field(schema, "additionalProperties") == Some(&JsValue::Bool(true))
        || properties.contains("verbose");
    if open && verbose {
        options.set("verbose", JsValue::Bool(true));
    }
}

#[cfg(test)]
mod tests;
