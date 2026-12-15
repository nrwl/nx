/// Public NAPI error codes that are for Node
#[napi(string_enum)]
pub enum WorkspaceErrors {
    ParseError,
    Generic,
}
