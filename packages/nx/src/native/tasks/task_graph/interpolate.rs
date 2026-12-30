//! `interpolate` of `tasks-runner/utils.ts`: Nx tokens in an override or an
//! output, joined as a path.

use nx_js_value::{JsObject, JsValue, array_index};

use crate::native::tasks::tokens::{Node, Part, Scope, Token, parse_tokens};
use crate::native::tasks::utils::posix_normalize;

#[derive(Debug)]
pub(super) enum InterpolateError {
    Message(String),
    /// A legacy `{project.x}` token reads project configuration Rust was not sent
    NeedsProjectData,
}

/// A target's options under its configuration's, under the task's overrides
pub(super) struct Options<'a> {
    pub layers: [Option<&'a JsObject<JsValue>>; 3],
}

impl Options<'_> {
    pub fn get(&self, key: &str) -> Option<&JsValue> {
        self.layers
            .iter()
            .flatten()
            .find_map(|layer| layer.get(key))
    }
}

/// What a template's tokens read
pub(super) struct Data<'a> {
    /// Overrides have an empty `workspaceRoot`; outputs have no such token
    pub workspace_root: bool,
    pub project_root: &'a str,
    pub project_name: Option<&'a str>,
    /// The graph's name for the project, which `{project.name}` reads
    pub node_name: &'a str,
    /// `None` when Rust was not sent the projects' configuration
    pub project_data: Option<Option<&'a JsObject<JsValue>>>,
    pub options: Option<&'a Options<'a>>,
}

impl Data<'_> {
    fn read(&self, name: &str, path: Option<&str>) -> Result<Option<JsValue>, InterpolateError> {
        let string = |s: &str| JsValue::String(s.to_string());
        let (value, path) = match name {
            "workspaceRoot" => (string(""), path),
            "projectRoot" => (string(self.project_root), path),
            "projectName" => match self.project_name {
                Some(name) => (string(name), path),
                None => return Ok(None),
            },
            "project" | "options" => {
                let Some(path) = path else {
                    return Ok(Some(JsValue::Object(JsObject::default())));
                };
                let (key, rest) = match path.split_once('.') {
                    Some((key, rest)) => (key, Some(rest)),
                    None => (path, None),
                };
                let value = if name == "options" {
                    self.options.and_then(|options| options.get(key)).cloned()
                } else {
                    self.project_field(key)?
                };
                match value {
                    Some(value) => (value, rest),
                    None => return Ok(None),
                }
            }
            _ => return Ok(None),
        };
        Ok(match path {
            Some(path) => read_path(&value, path),
            None => Some(value),
        })
    }

    /// A key of `{ ...project, name }`
    fn project_field(&self, key: &str) -> Result<Option<JsValue>, InterpolateError> {
        if key == "name" {
            return Ok(Some(JsValue::String(self.node_name.to_string())));
        }
        match self.project_data {
            Some(data) => Ok(data.and_then(|data| data.get(key)).cloned()),
            None if key == "root" => Ok(Some(JsValue::String(self.project_root.to_string()))),
            None => Err(InterpolateError::NeedsProjectData),
        }
    }
}

impl Scope for Data<'_> {
    type Error = InterpolateError;

    fn is_token(&self, name: &str, _path: Option<&str>) -> bool {
        match name {
            "workspaceRoot" => self.workspace_root,
            "projectRoot" | "projectName" | "project" => true,
            "options" => self.options.is_some(),
            _ => false,
        }
    }

    fn text(
        &self,
        name: &str,
        path: Option<&str>,
        _token: &str,
    ) -> Result<Option<String>, InterpolateError> {
        Ok(match self.read(name, path)? {
            None | Some(JsValue::Null) => None,
            Some(JsValue::String(s)) if s.is_empty() => None,
            Some(value) => Some(value.template()),
        })
    }

    fn no_value(&self, token: &str) -> Result<String, InterpolateError> {
        Ok(token.to_string())
    }

    fn reads_env(&self) -> bool {
        false
    }
}

/// `readPath`: each step must be an own property, as `Object.hasOwn` tests it
fn read_path(value: &JsValue, path: &str) -> Option<JsValue> {
    let mut value = value.clone();
    for key in path.split('.') {
        value = match &value {
            JsValue::Object(object) => object.get(key)?.clone(),
            JsValue::Array(items) if key == "length" => JsValue::Number(items.len() as f64),
            JsValue::Array(items) => items.get(array_index(key)? as usize)?.clone(),
            JsValue::String(s) if key == "length" => {
                JsValue::Number(s.encode_utf16().count() as f64)
            }
            JsValue::String(s) => {
                let unit = s.encode_utf16().nth(array_index(key)? as usize)?;
                JsValue::String(String::from_utf16_lossy(&[unit]))
            }
            _ => return None,
        };
    }
    Some(value)
}

pub(super) fn interpolate(template: &str, data: &Data) -> Result<String, InterpolateError> {
    if !has_braces(template) || template.starts_with('/') {
        return Ok(template.to_string());
    }
    let nodes =
        parse_tokens(template, data).map_err(|e| InterpolateError::Message(e.to_string()))?;
    if !workspace_root_only_at_start(&nodes, true) {
        return Err(InterpolateError::Message(format!(
            "Output '{template}' is invalid. {{workspaceRoot}} can only be used at the beginning of the expression."
        )));
    }
    let mut segments = vec![String::new()];
    append(&nodes, false, &mut segments, data)?;
    let joined = segments
        .iter()
        .filter(|segment| !segment.is_empty())
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join("/");
    Ok(posix_normalize(&joined).replacen("{workspaceRoot}/", "", 1))
}

/// `/{[\s\S]+?}/`
pub(super) fn has_braces(template: &str) -> bool {
    template
        .find('{')
        .is_some_and(|open| template[open + 1..].chars().skip(1).any(|c| c == '}'))
}

fn workspace_root_only_at_start(nodes: &[Node], at_start: bool) -> bool {
    nodes.iter().enumerate().all(|(i, node)| {
        let node_at_start = at_start && i == 0;
        match node {
            Node::Text(text) => {
                let skipped = match text.chars().next() {
                    Some(first) if node_at_start => first.len_utf8(),
                    _ => 0,
                };
                !text[skipped..].contains("{workspaceRoot}")
            }
            Node::Token(token) => token.parts.iter().all(|part| match part {
                Part::Literal(nodes) => workspace_root_only_at_start(nodes, node_at_start),
                Part::Reference { name, .. } => name != "workspaceRoot" || node_at_start,
            }),
        }
    })
}

/// `joinSegments`: text splits on `/`, a token's value joins the last segment
fn append(
    nodes: &[Node],
    is_literal: bool,
    segments: &mut Vec<String>,
    data: &Data,
) -> Result<(), InterpolateError> {
    for (i, node) in nodes.iter().enumerate() {
        match node {
            Node::Text(text) => {
                let root = if is_literal && i == 0 && text.starts_with('/') {
                    "/"
                } else {
                    ""
                };
                let mut parts = text[root.len()..].split('/');
                let last = segments.last_mut().expect("segments start with one");
                last.push_str(root);
                last.push_str(parts.next().unwrap_or_default());
                segments.extend(parts.map(str::to_string));
            }
            Node::Token(token) => {
                let root_project = data.project_root == "." && token.raw == "{projectRoot}";
                let value = if root_project {
                    String::new()
                } else {
                    resolve(token, segments, data)?
                };
                segments
                    .last_mut()
                    .expect("segments start with one")
                    .push_str(&value);
            }
        }
    }
    Ok(())
}

/// `resolveToken`, where a literal fallback appends to the segments itself
fn resolve(
    token: &Token,
    segments: &mut Vec<String>,
    data: &Data,
) -> Result<String, InterpolateError> {
    for part in &token.parts {
        match part {
            Part::Literal(nodes) => {
                append(nodes, true, segments, data)?;
                return Ok(String::new());
            }
            Part::Reference { name, path } => {
                if let Some(text) = data.text(name, path.as_deref(), &token.raw)? {
                    return Ok(text);
                }
            }
        }
    }
    Ok(token.raw.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn output(template: &str, root: &str, options: &str) -> Result<String, InterpolateError> {
        let JsValue::Object(options) = serde_json::from_str(options).unwrap() else {
            panic!("options are an object");
        };
        let options = Options {
            layers: [Some(&options), None, None],
        };
        interpolate(
            template,
            &Data {
                workspace_root: false,
                project_root: root,
                project_name: Some("app"),
                node_name: "app",
                project_data: None,
                options: Some(&options),
            },
        )
    }

    #[test]
    fn resolves_the_tokens_of_an_output() {
        let cases = [
            (
                "{workspaceRoot}/dist/{projectRoot}",
                "apps/app",
                "dist/apps/app",
            ),
            ("{projectRoot}/dist", ".", "dist"),
            ("{projectRoot}", ".", "."),
            ("dist/{projectName}", "apps/app", "dist/app"),
            ("{options.outputPath}", "apps/app", "dist/out"),
            ("{options.missing}", "apps/app", "{options.missing}"),
            (
                "{options.missing ?? dist/{projectRoot}}",
                "apps/app",
                "dist/apps/app",
            ),
            ("{options.list.1}/{options.list.length}", "apps/app", "b/2"),
            ("{project.name}/{project.root}", "apps/app", "app/apps/app"),
            ("/abs/{projectRoot}", "apps/app", "/abs/{projectRoot}"),
            ("{env.HOME}/out", "apps/app", "{env.HOME}/out"),
            ("a/../b//c", "apps/app", "a/../b//c"),
            ("{projectRoot}/a/../b//c", "apps/app", "apps/app/b/c"),
        ];
        for (template, root, expected) in cases {
            let options = r#"{"outputPath":"dist/out","list":["a","b"]}"#;
            assert_eq!(
                output(template, root, options).unwrap(),
                expected,
                "{template}"
            );
        }
    }

    #[test]
    fn rejects_a_workspace_root_past_the_start() {
        let Err(InterpolateError::Message(message)) = output("dist/{workspaceRoot}", "a", "{}")
        else {
            panic!("expected an error");
        };
        assert_eq!(
            message,
            "Output 'dist/{workspaceRoot}' is invalid. {workspaceRoot} can only be used at the beginning of the expression."
        );
    }

    #[test]
    fn asks_for_project_data_on_a_legacy_token() {
        assert!(matches!(
            output("{project.sourceRoot}/x", "a", "{}"),
            Err(InterpolateError::NeedsProjectData)
        ));
    }
}
