use napi::Either;
use napi::bindgen_prelude::{External, FnArgs};
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode::NonBlocking};
use napi::{Status, bindgen_prelude::Unknown};
use nx_core::pseudo_terminal::child_process::ChildProcess as CoreChildProcess;
use nx_core::pseudo_terminal::pseudo_terminal::{MasterArc, ParserArc, WriterArc};

use super::process_killer::to_process_signal;

#[napi]
pub struct ChildProcess {
    inner: CoreChildProcess,
}

impl From<CoreChildProcess> for ChildProcess {
    fn from(inner: CoreChildProcess) -> Self {
        Self { inner }
    }
}

#[napi]
impl ChildProcess {
    #[napi]
    pub fn get_pty_handles(&self) -> External<(ParserArc, WriterArc, MasterArc)> {
        External::new(self.inner.get_pty_handles())
    }

    #[napi]
    pub fn get_pid(&self) -> i32 {
        self.inner.get_pid()
    }

    #[napi(ts_args_type = "signal?: NodeJS.Signals | number")]
    pub fn kill(&self, signal: Option<Either<String, i32>>) -> anyhow::Result<()> {
        self.inner.kill(signal.map(to_process_signal));
        Ok(())
    }

    #[napi]
    pub fn on_exit(
        &self,
        #[napi(ts_arg_type = "(message: string) => void")] callback: ThreadsafeFunction<
            String,
            Unknown<'static>,
            String,
            Status,
            false,
        >,
    ) -> napi::Result<()> {
        self.inner.on_exit(move |exit_code| {
            callback.call(exit_code, NonBlocking);
        });
        Ok(())
    }

    #[allow(clippy::type_complexity)]
    #[napi]
    pub fn on_output(
        &mut self,
        #[napi(ts_arg_type = "(message: string, isCommandHeader: boolean) => void")]
        callback: ThreadsafeFunction<
            FnArgs<(String, bool)>,
            Unknown<'static>,
            FnArgs<(String, bool)>,
            Status,
            false,
        >,
    ) -> napi::Result<()> {
        self.inner.on_output(move |content, is_command_header| {
            callback.call((content, is_command_header).into(), NonBlocking);
        });
        Ok(())
    }

    #[napi]
    pub fn cleanup(&mut self) {
        self.inner.cleanup();
    }
}
