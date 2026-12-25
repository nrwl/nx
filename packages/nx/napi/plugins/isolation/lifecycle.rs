#[napi(string_enum = "camelCase")]
pub enum PluginHook {
    CreateNodes,
    CreateDependencies,
    CreateMetadata,
    PreTasksExecution,
    PostTasksExecution,
}
