//! `nx/core/project-json` (plugins/project-json/build-nodes/project-json.ts).

use std::path::Path;

use super::{dirname, read_json, typed};
use crate::native::plugins::public_api::CreateNodesResult;
use crate::native::project_graph::configuration::value::{Object, Value, js_insert};

pub const NAME: &str = "nx/core/project-json";

/// `{ projects: { [root]: { name, root: root ?? dirname(file), ...rest } } }`.
pub fn create_nodes(workspace_root: &Path, file: &str) -> Result<CreateNodesResult, String> {
    let json = read_json(&workspace_root.join(file), file)?;
    let Value::Object(mut json) = json else {
        return Err(format!("Cannot destructure property 'name' of '{file}'"));
    };
    let name = json.shift_remove("name");
    let root = match json.shift_remove("root") {
        None | Some(Value::Null) => Value::String(dirname(file).into()),
        Some(root) => root,
    };
    let key = match &root {
        Value::String(root) => root.clone(),
        other => serde_json::to_string(other).unwrap_or_default(),
    };
    let mut project = Object::new();
    if let Some(name) = name {
        js_insert(&mut project, "name".into(), name);
    }
    js_insert(&mut project, "root".into(), root);
    for (key, value) in json.into_iter() {
        js_insert(&mut project, key, value);
    }
    let mut projects = Object::new();
    js_insert(&mut projects, key, Value::Object(project));
    let mut result = Object::new();
    js_insert(&mut result, "projects".into(), Value::Object(projects));
    typed(&Value::Object(result))
}
