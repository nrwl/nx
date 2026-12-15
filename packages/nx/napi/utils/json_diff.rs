use serde_json::Value;

use crate::native::utils::json_diff;

#[napi(object)]
pub struct JsonChangeValue {
    pub lhs: Option<Value>,
    pub rhs: Option<Value>,
}

/// One entry of `jsonDiff`'s result: `type` is a `JsonDiffType` value.
#[napi(object)]
pub struct JsonChange {
    #[napi(js_name = "type")]
    pub kind: String,
    pub path: Vec<String>,
    pub value: JsonChangeValue,
}

impl From<json_diff::JsonChange> for JsonChange {
    fn from(change: json_diff::JsonChange) -> Self {
        Self {
            kind: change.kind,
            path: change.path,
            value: JsonChangeValue {
                lhs: change.value.lhs,
                rhs: change.value.rhs,
            },
        }
    }
}

/// `jsonDiff(JSON.parse(lhs), JSON.parse(rhs))`, or `null` when either side is
/// not strict JSON, where `JSON.parse` would throw.
#[napi]
pub fn diff_json(lhs: String, rhs: String) -> Option<Vec<JsonChange>> {
    json_diff::diff_json(lhs, rhs)
        .map(|changes| changes.into_iter().map(JsonChange::from).collect())
}
