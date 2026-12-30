//! `createTask` of `tasks-runner/create-task-graph.ts`, past what the walk
//! needs: a task's overrides and outputs with their tokens resolved.

use std::sync::Arc;

use indexmap::IndexSet;
use nx_js_value::{JsObject, JsValue};

use super::Context;
use super::interpolate::{Data, InterpolateError, Options, has_braces, interpolate};
use super::walk::Node;
use crate::native::cache::validate_outputs::validate;

pub(super) struct Finished {
    pub overrides: Arc<JsValue>,
    pub outputs: Vec<JsValue>,
}

pub(super) fn finish(cx: &Context, node: &Node) -> Result<Finished, InterpolateError> {
    let created_with = node.overrides.as_ref().expect("a task, not a placeholder");
    let overrides = interpolate_overrides(cx, node.project, created_with)?;
    let outputs = outputs(cx, node, as_object(&overrides))?;
    Ok(Finished { overrides, outputs })
}

fn as_object(overrides: &JsValue) -> &JsObject<JsValue> {
    overrides.as_object().expect("overrides are an object")
}

/// `interpolateOverrides`: only an override that is a string has tokens
pub(super) fn interpolate_overrides(
    cx: &Context,
    project: usize,
    overrides: &Arc<JsValue>,
) -> Result<Arc<JsValue>, InterpolateError> {
    let object = as_object(overrides);
    let has_tokens = |value: &JsValue| value.as_str().is_some_and(has_braces);
    if !object.entries().any(|(_, value)| has_tokens(value)) {
        return Ok(Arc::clone(overrides));
    }
    let (name, node) = cx.project(project);
    let data = Data {
        workspace_root: true,
        project_root: &node.root,
        project_name: node.name.as_deref(),
        node_name: name,
        project_data: cx.project_data(name),
        options: None,
    };
    let mut interpolated = object.clone();
    for (key, value) in object.entries() {
        if let JsValue::String(template) = value {
            interpolated.set(&key, JsValue::String(interpolate(template, &data)?));
        }
    }
    Ok(Arc::new(JsValue::Object(interpolated)))
}

/// `getOutputsForTargetAndConfiguration`
pub(super) fn outputs(
    cx: &Context,
    node: &Node,
    overrides: &JsObject<JsValue>,
) -> Result<Vec<JsValue>, InterpolateError> {
    let (name, project) = cx.project(node.project);
    let (target_name, target) = project
        .targets
        .get_index(node.target)
        .expect("a task's target is one of its project's");
    let all_options = || Options {
        layers: [
            Some(overrides),
            node.configuration.as_deref().and_then(|configuration| {
                cx.configurations(node.project, node.target)?
                    .get(configuration)?
                    .as_object()
            }),
            cx.options(node.project, node.target),
        ],
    };

    let Some(outputs) = &target.outputs else {
        // Before targets listed outputs, an `outputPath` option named them.
        // JS returns its value as it is, whatever its type.
        return Ok(match all_options().get("outputPath") {
            Some(JsValue::Array(paths)) => paths.clone(),
            Some(path) if path.truthy() => vec![path.clone()],
            _ if matches!(target_name.as_str(), "build" | "prepare") => {
                let root = &project.root;
                [
                    format!("dist/{root}"),
                    format!("{root}/dist"),
                    format!("{root}/build"),
                    format!("{root}/public"),
                ]
                .map(JsValue::String)
                .into()
            }
            _ => vec![],
        });
    };

    validate(outputs).map_err(|e| InterpolateError::Message(e.to_string()))?;
    // Options are parsed only for an output that reads them
    let options = if outputs.iter().any(|output| output.contains("options")) {
        all_options()
    } else {
        Options {
            layers: [None, None, None],
        }
    };
    let data = Data {
        workspace_root: false,
        project_root: &project.root,
        project_name: Some(name),
        node_name: name,
        project_data: cx.project_data(name),
        options: Some(&options),
    };
    let mut resolved = IndexSet::new();
    for output in outputs {
        // `!` negates the output, so `{workspaceRoot}` can still follow it
        let (negated, template) = match output.strip_prefix('!') {
            Some(template) => (true, template),
            None => (false, output.as_str()),
        };
        let interpolated = interpolate(template, &data)?;
        if interpolated.is_empty() || has_unresolved_token(&interpolated) {
            continue;
        }
        resolved.insert(if negated {
            format!("!{interpolated}")
        } else {
            interpolated
        });
    }
    Ok(resolved.into_iter().map(JsValue::String).collect())
}

/// `/{(projectRoot|workspaceRoot|(options.*))}/`
fn has_unresolved_token(output: &str) -> bool {
    let line_end = |c: char| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}');
    output.contains("{projectRoot}")
        || output.contains("{workspaceRoot}")
        || output.match_indices("{options").any(|(start, token)| {
            output[start + token.len()..]
                .chars()
                .take_while(|c| !line_end(*c))
                .any(|c| c == '}')
        })
}
