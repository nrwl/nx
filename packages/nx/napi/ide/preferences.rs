use std::path::PathBuf;

use nx_core::ide::preferences::NxConsolePreferences as CoreNxConsolePreferences;

#[napi]
pub struct NxConsolePreferences {
    inner: CoreNxConsolePreferences,
}

#[napi]
impl NxConsolePreferences {
    #[napi(constructor)]
    pub fn new(home_dir: PathBuf) -> Self {
        Self {
            inner: CoreNxConsolePreferences::new(home_dir),
        }
    }

    #[napi]
    pub fn get_auto_install_preference(&self) -> Option<bool> {
        self.inner.get_auto_install_preference()
    }

    #[napi]
    pub fn set_auto_install_preference(&mut self, auto_install: bool) {
        self.inner.set_auto_install_preference(auto_install);
    }
}
