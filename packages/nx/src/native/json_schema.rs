//! Nx's JSON schema checks for executor options: `setDefaults` and
//! `validateOptsAgainstSchema`, from `packages/nx/src/utils/params.ts`

use crate::native::tasks::js_value::{
    JsObject, JsValue, OBJECT_PROTOTYPE, assign, field, includes, is, number_to_string,
    strict_equals,
};

mod js_regex;

type Object = JsObject<JsValue>;

pub(crate) enum Fail {
    Thrown(String),
    Unmirrored(String),
}

pub(crate) type Check<T = ()> = Result<T, Fail>;

pub(crate) fn thrown<T>(message: String) -> Check<T> {
    Err(Fail::Thrown(message))
}

pub(crate) fn unmirrored<T>(reason: impl Into<String>) -> Check<T> {
    Err(Fail::Unmirrored(reason.into()))
}

pub(crate) fn normalized_primitive_type(ty: Option<&JsValue>) -> Option<&str> {
    match ty?.as_str()? {
        "integer" => Some("number"),
        ty => Some(ty),
    }
}

pub(crate) fn set_defaults(
    opts: &mut Object,
    properties: &Object,
    definitions: Option<&JsValue>,
) -> Check {
    for (name, description) in properties.entries() {
        set_property_default(opts, &name, description, definitions)?;
    }
    Ok(())
}

/// `setDefaultsInObject(opts, properties || {}, definitions)`
fn set_defaults_in_object(
    opts: &mut Object,
    properties: Option<&JsValue>,
    definitions: Option<&JsValue>,
) -> Check {
    match properties {
        Some(JsValue::Object(properties)) => set_defaults(opts, properties, definitions),
        Some(JsValue::Array(items)) => {
            for (i, description) in items.iter().enumerate() {
                set_property_default(opts, &i.to_string(), description, definitions)?;
            }
            Ok(())
        }
        // Characters, or no keys at all: nothing has a default
        _ => Ok(()),
    }
}

/// `Object.keys(properties || {}).length > 0`
fn has_keys(properties: Option<&JsValue>) -> bool {
    match properties {
        Some(JsValue::Object(properties)) => !properties.is_empty(),
        Some(JsValue::Array(items)) => !items.is_empty(),
        Some(JsValue::String(s)) => !s.is_empty(),
        _ => false,
    }
}

fn set_property_default(
    opts: &mut Object,
    name: &str,
    schema: &JsValue,
    definitions: Option<&JsValue>,
) -> Check {
    if *schema == JsValue::Null {
        return unmirrored("JS reads $ref of a null property schema");
    }
    let schema = match field(schema, "$ref").filter(|r| r.truthy()) {
        Some(reference) => resolve_definition(reference, definitions)?,
        None => schema,
    };
    let ty = field(schema, "type");
    let mut default = None;
    if is(ty, "array") {
        let items = field(schema, "items").filter(|i| i.truthy());
        let value = opts.get(name);
        if matches!(value, Some(JsValue::Array(_)))
            && items.is_some_and(|i| is(field(i, "type"), "object"))
        {
            let item_properties = items
                .and_then(|i| field(i, "properties"))
                .filter(|p| p.truthy());
            if let Some(JsValue::Array(values)) = opts.get_mut(name) {
                for value in values {
                    match value {
                        JsValue::Object(value) => {
                            set_defaults_in_object(value, item_properties, definitions)?
                        }
                        _ if has_keys(item_properties) => {
                            return unmirrored("JS sets defaults on an item that is no object");
                        }
                        _ => {}
                    }
                }
            }
        } else if !value.is_some_and(JsValue::truthy)
            && field(schema, "default").is_some_and(JsValue::truthy)
        {
            default = field(schema, "default");
        }
    } else {
        if !opts.contains(name) {
            default = field(schema, "default");
        }
        if is(ty, "object") {
            let properties = field(schema, "properties").filter(|p| p.truthy());
            match opts.get_mut(name) {
                Some(JsValue::Object(value)) => {
                    set_defaults_in_object(value, properties, definitions)?
                }
                Some(_) if has_keys(properties) => {
                    return unmirrored("JS sets defaults on a value that is no object");
                }
                _ => {}
            }
        }
    }
    // An invalid default is left unset
    if let Some(default) = default {
        match validate_property(name, default, Some(schema), definitions, 0) {
            Ok(()) => opts.set(name, default.clone()),
            Err(Fail::Thrown(_)) => {}
            Err(unknown) => return Err(unknown),
        }
    }
    Ok(())
}

fn resolve_definition<'a>(
    reference: &JsValue,
    definitions: Option<&'a JsValue>,
) -> Check<&'a JsValue> {
    let JsValue::String(reference) = reference else {
        return unmirrored("JS calls startsWith on a $ref that is no string");
    };
    if !reference.starts_with("#/definitions/") {
        return thrown("$ref should start with \"#/definitions/\"".into());
    }
    let name = reference.split("#/definitions/").nth(1).unwrap_or_default();
    if OBJECT_PROTOTYPE.contains(&name) {
        return unmirrored(format!("'{name}' names a property JS objects inherit"));
    }
    let definition = match definitions {
        None => None,
        Some(JsValue::Object(definitions)) => definitions.get(name),
        Some(_) => return unmirrored("JS indexes definitions that are not an object"),
    };
    match definition.filter(|d| d.truthy()) {
        Some(definition) => Ok(definition),
        None => thrown(format!("Cannot resolve {reference}")),
    }
}

/// `schema.properties ?? {}`. Lookups in any other value find what it inherits,
/// such as a number's `toFixed`
fn properties_of(schema: &JsValue) -> Check<Option<&Object>> {
    match field(schema, "properties") {
        Some(JsValue::Object(properties)) => Ok(Some(properties)),
        None | Some(JsValue::Null) => Ok(None),
        Some(_) => unmirrored("JS reads properties that are not an object"),
    }
}

fn pattern_properties(schema: &JsValue) -> Check<Option<&Object>> {
    match field(schema, "patternProperties").filter(|p| p.truthy()) {
        None => Ok(None),
        Some(JsValue::Object(patterns)) => Ok(Some(patterns)),
        Some(_) => unmirrored("JS reads patternProperties that are not an object"),
    }
}

/// `new RegExp(pattern).test(subject)`
fn test(pattern: &str, subject: &str) -> Check<bool> {
    js_regex::test(pattern, subject).map_or_else(
        || unmirrored(format!("JS's RegExp may read /{pattern}/ differently")),
        Ok,
    )
}

fn errors_list(errors: &[String]) -> String {
    errors
        .iter()
        .map(|e| format!(" - {e}"))
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) fn validate_object(
    opts: &Object,
    schema: &JsValue,
    definitions: Option<&JsValue>,
    depth: usize,
) -> Check {
    if *schema == JsValue::Null {
        return unmirrored("JS reads anyOf of a null schema");
    }
    if let Some(any_of) = field(schema, "anyOf").filter(|a| a.truthy()) {
        let JsValue::Array(alternatives) = any_of else {
            return unmirrored("JS iterates an anyOf that is not an array");
        };
        let mut errors = vec![];
        let mut passed = false;
        let mut unknown = None;
        for alternative in alternatives {
            match validate_object(opts, alternative, definitions, depth + 1) {
                Ok(()) => passed = true,
                Err(Fail::Thrown(e)) => errors.push(e),
                Err(e) => unknown = unknown.or(Some(e)),
            }
        }
        if let Some(unknown) = unknown.filter(|_| !passed) {
            return Err(unknown);
        }
        if !passed {
            return thrown(format!(
                "Options did not match schema. Please fix any of the following errors:\n{}",
                errors_list(&errors)
            ));
        }
    }
    if let Some(one_of) = field(schema, "oneOf").filter(|o| o.truthy()) {
        let JsValue::Array(alternatives) = one_of else {
            return unmirrored("JS iterates a oneOf that is not an array");
        };
        let mut matches = vec![];
        let mut errors = vec![];
        for alternative in alternatives {
            match validate_object(opts, alternative, definitions, depth + 1) {
                Ok(()) => matches.push(alternative.stringify()),
                Err(Fail::Thrown(e)) => errors.push(e),
                Err(unknown) => return Err(unknown),
            }
        }
        let opts_json = || JsValue::Object(opts.clone()).stringify_pretty();
        if matches.is_empty() {
            return thrown(format!(
                "Options did not match schema: {}.\nPlease fix 1 of the following errors:\n{}",
                opts_json(),
                errors_list(&errors)
            ));
        }
        if matches.len() > 1 {
            return thrown(format!(
                "Options did not match schema: {}.\nShould only match one of \n{}",
                opts_json(),
                errors_list(&matches)
            ));
        }
    }
    match field(schema, "required") {
        None | Some(JsValue::Null) => {}
        Some(JsValue::Array(required)) => {
            for required in required {
                let required = required.template();
                if OBJECT_PROTOTYPE.contains(&required.as_str()) {
                    return unmirrored(format!("'{required}' names a property JS objects inherit"));
                }
                if !opts.contains(&required) {
                    return thrown(format!("Required property '{required}' is missing"));
                }
            }
        }
        Some(_) => return unmirrored("JS calls forEach on required that is not an array"),
    }
    let properties = properties_of(schema)?;
    let patterns = pattern_properties(schema)?;
    let known = |key: &str| properties.and_then(|p| p.get(key));
    let additional = field(schema, "additionalProperties");
    if additional.is_some_and(|a| *a != JsValue::Bool(true)) {
        'keys: for (key, value) in opts.entries() {
            if known(&key).is_some() {
                continue;
            }
            for pattern in patterns.map(Object::keys).unwrap_or_default() {
                if test(&pattern, &key)? {
                    continue 'keys;
                }
            }
            if key == "_" {
                return thrown(format!(
                    "Schema does not support positional arguments. Argument '{}' found",
                    value.template()
                ));
            }
            match additional {
                Some(JsValue::Bool(false)) => {
                    return thrown(format!("'{key}' is not found in schema"));
                }
                Some(additional @ (JsValue::Object(_) | JsValue::Array(_) | JsValue::Null)) => {
                    validate_property(&key, value, Some(additional), definitions, depth + 1)?
                }
                _ => {}
            }
        }
    }
    for (key, value) in opts.entries() {
        validate_property(&key, value, known(&key), definitions, depth + 1)?;
        for (pattern, schema) in patterns.into_iter().flat_map(Object::entries) {
            if test(&pattern, &key)? {
                validate_property(&key, value, Some(schema), definitions, depth + 1)?;
            }
        }
    }
    Ok(())
}

/// `{ type: schema.type, ...rule }`
fn with_type(schema: &JsValue, rule: &JsValue) -> JsValue {
    let mut merged = Object::default();
    if let Some(ty) = field(rule, "type").or_else(|| field(schema, "type")) {
        merged.set("type", ty.clone());
    }
    // Spread strings and arrays leave index keys, which no keyword reads
    if let JsValue::Object(rule) = rule {
        assign(&mut merged, rule);
    }
    JsValue::Object(merged)
}

fn invalid_schema(name: &str, schema: &JsValue) -> Check {
    thrown(format!(
        "Property '{name}' does not match the schema.\n{}'",
        schema.stringify_pretty()
    ))
}

/// How many rules `value` passes, and the first Rust cannot judge
fn passing(
    name: &str,
    value: &JsValue,
    schema: &JsValue,
    rules: &[JsValue],
    definitions: Option<&JsValue>,
    depth: usize,
) -> (usize, Option<Fail>) {
    let mut passed = 0;
    let mut unknown = None;
    for rule in rules {
        match validate_property(
            name,
            value,
            Some(&with_type(schema, rule)),
            definitions,
            depth + 1,
        ) {
            Ok(()) => passed += 1,
            Err(Fail::Thrown(_)) => {}
            Err(e) => unknown = unknown.or(Some(e)),
        }
    }
    (passed, unknown)
}

/// Past this, a `$ref` cycle would overflow the stack, where JS's answer
/// depends on how deep its own stack is
const MAX_DEPTH: usize = 256;

fn validate_property(
    name: &str,
    value: &JsValue,
    schema: Option<&JsValue>,
    definitions: Option<&JsValue>,
    depth: usize,
) -> Check {
    let Some(schema) = schema.filter(|s| s.truthy()) else {
        return Ok(());
    };
    if depth > MAX_DEPTH {
        return unmirrored("JS may overflow its stack on this schema");
    }
    let schema = match field(schema, "$ref").filter(|r| r.truthy()) {
        Some(reference) => resolve_definition(reference, definitions)?,
        None => schema,
    };

    if let Some(rules) = field(schema, "oneOf").filter(|r| r.truthy()) {
        let JsValue::Array(rules) = rules else {
            return thrown("Invalid schema file. oneOf must be an array.".into());
        };
        let (passed, unknown) = passing(name, value, schema, rules, definitions, depth);
        if let Some(unknown) = unknown.filter(|_| passed < 2) {
            return Err(unknown);
        }
        return match passed {
            1 => Ok(()),
            _ => invalid_schema(name, schema),
        };
    }
    if let Some(rules) = field(schema, "anyOf").filter(|r| r.truthy()) {
        let JsValue::Array(rules) = rules else {
            return thrown("Invalid schema file. anyOf must be an array.".into());
        };
        let (passed, unknown) = passing(name, value, schema, rules, definitions, depth);
        if let Some(unknown) = unknown.filter(|_| passed == 0) {
            return Err(unknown);
        }
        return match passed {
            0 => invalid_schema(name, schema),
            _ => Ok(()),
        };
    }
    if let Some(rules) = field(schema, "allOf").filter(|r| r.truthy()) {
        let JsValue::Array(rules) = rules else {
            return thrown("Invalid schema file. allOf must be an array.".into());
        };
        // `every` stops at the first rule that fails
        for rule in rules {
            match validate_property(
                name,
                value,
                Some(&with_type(schema, rule)),
                definitions,
                depth + 1,
            ) {
                Ok(()) => {}
                Err(Fail::Thrown(_)) => return invalid_schema(name, schema),
                Err(unknown) => return Err(unknown),
            }
        }
        return Ok(());
    }

    let ty = field(schema, "type");
    let number = |keyword| match field(schema, keyword) {
        Some(JsValue::Number(n)) => Some(*n),
        _ => None,
    };
    match value {
        JsValue::String(_) | JsValue::Number(_) | JsValue::Bool(_) => {
            let shown = value.template();
            let does_not_match = format!("Property '{name}' does not match the schema.");
            if let Some(constant) = field(schema, "const")
                && !strict_equals(value, constant)
            {
                return thrown(format!(
                    "{does_not_match} '{shown}' should be '{}'.",
                    constant.template()
                ));
            }
            if let Some(JsValue::Array(types)) = ty {
                let mut passed = false;
                let mut unknown = None;
                for ty in types {
                    let mut rule = Object::default();
                    rule.set("type", ty.clone());
                    match validate_property(
                        name,
                        value,
                        Some(&JsValue::Object(rule)),
                        definitions,
                        depth + 1,
                    ) {
                        Ok(()) => passed = true,
                        Err(Fail::Thrown(_)) => {}
                        Err(e) => unknown = unknown.or(Some(e)),
                    }
                }
                if let Some(unknown) = unknown.filter(|_| !passed) {
                    return Err(unknown);
                }
                if !passed {
                    return thrown(format!(
                        "{does_not_match} '{shown}' should be a '{}'.",
                        ty.map(JsValue::template).unwrap_or_default()
                    ));
                }
            } else if let Some(ty) = ty.filter(|t| t.truthy())
                && normalized_primitive_type(Some(ty)) != Some(value.type_of())
            {
                return thrown(format!(
                    "{does_not_match} '{shown}' should be a '{}'.",
                    ty.template()
                ));
            }
            if let Some(allowed) = field(schema, "enum").filter(|e| e.truthy()) {
                let JsValue::Array(items) = allowed else {
                    return unmirrored("JS calls includes on an enum that is not an array");
                };
                if !includes(items, value) {
                    return thrown(format!(
                        "{does_not_match} '{shown}' should be one of {}.",
                        allowed.template()
                    ));
                }
            }
            if let (Some("number"), JsValue::Number(n)) = (ty.and_then(JsValue::as_str), value) {
                let n = *n;
                let bound = |b: f64, rule: &str| {
                    thrown(format!(
                        "{does_not_match} {} should be {rule} {}",
                        number_to_string(n),
                        number_to_string(b)
                    ))
                };
                if let Some(m) = number("multipleOf")
                    && n % m != 0.0
                {
                    return thrown(format!(
                        "{does_not_match} {} should be a multiple of {}.",
                        number_to_string(n),
                        number_to_string(m)
                    ));
                }
                if let Some(b) = number("minimum")
                    && n < b
                {
                    return bound(b, "at least");
                }
                if let Some(b) = number("exclusiveMinimum")
                    && n <= b
                {
                    return bound(b, "greater than");
                }
                if let Some(b) = number("maximum")
                    && n > b
                {
                    return bound(b, "at most");
                }
                if let Some(b) = number("exclusiveMaximum")
                    && n >= b
                {
                    return bound(b, "less than");
                }
            }
            if let (Some("string"), JsValue::String(s)) = (ty.and_then(JsValue::as_str), value) {
                if let Some(pattern) = field(schema, "pattern").filter(|p| p.truthy()) {
                    let JsValue::String(pattern) = pattern else {
                        return unmirrored("JS makes a RegExp of a pattern that is no string");
                    };
                    if !test(pattern, s)? {
                        return thrown(format!(
                            "{does_not_match} '{s}' should match the pattern '{pattern}'."
                        ));
                    }
                }
                let length = s.encode_utf16().count();
                if let Some(min) = number("minLength")
                    && (length as f64) < min
                {
                    return thrown(format!(
                        "{does_not_match} '{s}' ({length} character(s)) should have at least {} character(s).",
                        number_to_string(min)
                    ));
                }
                if let Some(max) = number("maxLength")
                    && (length as f64) > max
                {
                    return thrown(format!(
                        "{does_not_match} '{s}' ({length} character(s)) should have at most {} character(s).",
                        number_to_string(max)
                    ));
                }
            }
            Ok(())
        }
        JsValue::Array(values) => {
            if !is(ty, "array") {
                return invalid_schema(name, schema);
            }
            let length = values.len() as f64;
            if number("minItems").is_some_and(|min| length < min)
                || number("maxItems").is_some_and(|max| length > max)
            {
                return invalid_schema(name, schema);
            }
            match field(schema, "items") {
                Some(JsValue::Array(tuple)) => {
                    for (i, value) in values.iter().enumerate() {
                        if let Some(item) = tuple.get(i) {
                            validate_property(name, value, Some(item), definitions, depth + 1)?;
                            continue;
                        }
                        match field(schema, "additionalItems") {
                            Some(JsValue::Bool(false)) => return invalid_schema(name, schema),
                            Some(additional @ (JsValue::Object(_) | JsValue::Array(_))) => {
                                validate_property(
                                    name,
                                    value,
                                    Some(additional),
                                    definitions,
                                    depth + 1,
                                )?
                            }
                            _ => {}
                        }
                    }
                    Ok(())
                }
                items => {
                    let any = JsValue::Object(Object::default());
                    let items = items.filter(|i| i.truthy()).unwrap_or(&any);
                    values.iter().try_for_each(|value| {
                        validate_property(name, value, Some(items), definitions, depth + 1)
                    })
                }
            }
        }
        JsValue::Null => {
            let allowed = match ty {
                Some(JsValue::Array(types)) => types.contains(&JsValue::String("null".into())),
                ty => is(ty, "null"),
            };
            match allowed {
                true => Ok(()),
                false => invalid_schema(name, schema),
            }
        }
        JsValue::Object(object) => {
            if !is(ty, "object") {
                return invalid_schema(name, schema);
            }
            validate_object(object, schema, definitions, depth + 1)
        }
    }
}
