use nx_core::plugins::isolation::error as core;

/// Lets `isolation/native-isolated-plugin.ts` tell failures apart, and mark
/// the ones that kept a worker from starting.
#[napi(string_enum = "UPPER_SNAKE")]
pub enum PluginHostErrorCode {
    PluginWorkerExitedBeforeConnect,
    PluginWorkerConnectRefused,
    PluginWorkerStartFailed,
    PluginWorkerExited,
    PluginWorkerFraming,
    PluginWorkerTimeout,
    PluginWorkerUnexpectedResult,
    PluginWorkerNotConnected,
    PluginWorkerLifecycle,
    PluginWorkerIo,
}

impl From<core::PluginHostErrorCode> for PluginHostErrorCode {
    fn from(code: core::PluginHostErrorCode) -> Self {
        match code {
            core::PluginHostErrorCode::PluginWorkerExitedBeforeConnect => {
                Self::PluginWorkerExitedBeforeConnect
            }
            core::PluginHostErrorCode::PluginWorkerConnectRefused => {
                Self::PluginWorkerConnectRefused
            }
            core::PluginHostErrorCode::PluginWorkerStartFailed => Self::PluginWorkerStartFailed,
            core::PluginHostErrorCode::PluginWorkerExited => Self::PluginWorkerExited,
            core::PluginHostErrorCode::PluginWorkerFraming => Self::PluginWorkerFraming,
            core::PluginHostErrorCode::PluginWorkerTimeout => Self::PluginWorkerTimeout,
            core::PluginHostErrorCode::PluginWorkerUnexpectedResult => {
                Self::PluginWorkerUnexpectedResult
            }
            core::PluginHostErrorCode::PluginWorkerNotConnected => Self::PluginWorkerNotConnected,
            core::PluginHostErrorCode::PluginWorkerLifecycle => Self::PluginWorkerLifecycle,
            core::PluginHostErrorCode::PluginWorkerIo => Self::PluginWorkerIo,
        }
    }
}
