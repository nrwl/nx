use nx_core::ultracache as core;

use super::UltracacheConfigurationResolution;

/// One pinned version of a commit's configurations. Reads and caches only the
/// requested tasks, their distinct input lists, and the globs those lists use.
#[napi]
pub struct UltracacheConfigurations {
    pub(crate) inner: core::UltracacheConfigurations,
}

impl From<core::UltracacheConfigurations> for UltracacheConfigurations {
    fn from(inner: core::UltracacheConfigurations) -> Self {
        Self { inner }
    }
}

#[napi]
impl UltracacheConfigurations {
    #[napi(getter)]
    pub fn commit(&self) -> String {
        self.inner.resolution_ref().requested_commit.clone()
    }

    #[napi(getter)]
    pub fn resolution(&self) -> UltracacheConfigurationResolution {
        self.inner.resolution_ref().clone().into()
    }
}
