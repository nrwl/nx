use nx_core::plugins::isolation::error as core;

/// Lets `isolation/native-isolated-plugin.ts` tell failures apart, and mark
/// the ones that kept a worker from starting.
#[napi(string_enum = "UPPER_SNAKE")]
pub enum IsolatedPluginClientErrorCode {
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

impl From<core::IsolatedPluginClientErrorCode> for IsolatedPluginClientErrorCode {
    fn from(code: core::IsolatedPluginClientErrorCode) -> Self {
        match code {
            core::IsolatedPluginClientErrorCode::PluginWorkerExitedBeforeConnect => {
                Self::PluginWorkerExitedBeforeConnect
            }
            core::IsolatedPluginClientErrorCode::PluginWorkerConnectRefused => {
                Self::PluginWorkerConnectRefused
            }
            core::IsolatedPluginClientErrorCode::PluginWorkerStartFailed => {
                Self::PluginWorkerStartFailed
            }
            core::IsolatedPluginClientErrorCode::PluginWorkerExited => Self::PluginWorkerExited,
            core::IsolatedPluginClientErrorCode::PluginWorkerFraming => Self::PluginWorkerFraming,
            core::IsolatedPluginClientErrorCode::PluginWorkerTimeout => Self::PluginWorkerTimeout,
            core::IsolatedPluginClientErrorCode::PluginWorkerUnexpectedResult => {
                Self::PluginWorkerUnexpectedResult
            }
            core::IsolatedPluginClientErrorCode::PluginWorkerNotConnected => {
                Self::PluginWorkerNotConnected
            }
            core::IsolatedPluginClientErrorCode::PluginWorkerLifecycle => {
                Self::PluginWorkerLifecycle
            }
            core::IsolatedPluginClientErrorCode::PluginWorkerIo => Self::PluginWorkerIo,
        }
    }
}
