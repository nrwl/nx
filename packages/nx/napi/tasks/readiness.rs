use std::collections::HashMap;

use nx_core::tasks::orchestrator as core;

/// Exactly one of `url`, `port` or `command` is set.
#[napi(object)]
pub struct ReadinessProbeConfig {
    pub url: Option<String>,
    pub port: Option<u32>,
    pub host: Option<String>,
    pub command: Option<String>,
    /// The whole environment of `command`. Without it the command inherits this process's.
    pub env: Option<HashMap<String, String>>,
    pub timeout: u32,
    pub interval: Option<u32>,
}

impl From<ReadinessProbeConfig> for core::ReadinessProbeConfig {
    fn from(config: ReadinessProbeConfig) -> Self {
        Self {
            url: config.url,
            port: config.port,
            host: config.host,
            command: config.command,
            env: config.env,
            timeout: config.timeout,
            interval: config.interval,
        }
    }
}

/// Retries a probe until it passes, the timeout elapses or `cancel` is called.
/// A failing attempt is never an error.
#[napi]
pub struct ReadinessProbe {
    inner: core::ReadinessProbe,
}

#[napi]
impl ReadinessProbe {
    #[napi(constructor)]
    pub fn new(config: ReadinessProbeConfig, cwd: String) -> anyhow::Result<Self> {
        Ok(Self {
            inner: core::ReadinessProbe::new(config.into(), cwd)?,
        })
    }

    /// False once the timeout elapses or `cancel` is called.
    #[napi]
    pub async fn wait(&self) -> anyhow::Result<bool> {
        self.inner.wait().await
    }

    #[napi]
    pub fn cancel(&self) {
        self.inner.cancel();
    }
}

/// Done once every pattern has appeared in the fed output, in any order, even
/// split across chunks or interleaved with terminal control sequences.
#[napi]
pub struct LogMatcher {
    inner: core::LogMatcher,
}

#[napi]
impl LogMatcher {
    #[napi(constructor)]
    pub fn new(patterns: Vec<String>) -> Self {
        Self {
            inner: core::LogMatcher::new(patterns),
        }
    }

    #[napi]
    pub fn feed(&mut self, chunk: String) -> bool {
        self.inner.feed(chunk)
    }
}
