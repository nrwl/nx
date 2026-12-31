use std::collections::HashMap;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use crate::{EnvVars, JsObject, expand, parse};

/// dotenv's `config` with these files' variables, then `expand`
pub(crate) fn apply(files: &[JsObject], env: &mut impl EnvVars) -> anyhow::Result<()> {
    let mut parsed = JsObject::default();
    for (key, value) in files.iter().flat_map(JsObject::entries) {
        if !parsed.contains(&key) {
            parsed.set(&key, value.to_string());
        }
    }
    for (key, value) in parsed.entries() {
        if !env.has(&key) {
            env.set_var(&key, value.to_string());
        }
    }
    expand(&mut parsed, env)
}

pub type Signature = (Option<SystemTime>, u64, u64);

fn signature(path: &Path) -> std::io::Result<Option<Signature>> {
    match std::fs::metadata(path) {
        Ok(meta) => {
            #[cfg(unix)]
            let ino = std::os::unix::fs::MetadataExt::ino(&meta);
            #[cfg(not(unix))]
            let ino = 0;
            Ok(Some((meta.modified().ok(), meta.len(), ino)))
        }
        // As Node's `throwIfNoEntry: false` reads them
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(None),
        Err(e) => Err(e),
    }
}

/// Why a required dotenv file did not load
#[derive(Debug)]
pub enum DotEnvError {
    /// A file it could not read, where JS throws too
    Fs(String),
    Other(anyhow::Error),
}

impl std::fmt::Display for DotEnvError {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            DotEnvError::Fs(message) => f.write_str(message),
            DotEnvError::Other(e) => write!(f, "{e:#}"),
        }
    }
}

impl std::error::Error for DotEnvError {}

impl From<anyhow::Error> for DotEnvError {
    fn from(e: anyhow::Error) -> Self {
        DotEnvError::Other(e)
    }
}

fn fs_error(e: std::io::Error, syscall: &str, path: &Path) -> DotEnvError {
    DotEnvError::Fs(format!("Cannot {syscall} {}: {e}", path.display()))
}

/// Parsed dotenv files, read again when a stat shows a change
#[derive(Default)]
pub struct DotEnvFiles {
    parsed: HashMap<PathBuf, (Signature, JsObject)>,
    /// `DOTENV_KEY` is set, so dotenv would read a `.vault` file where one exists
    vault_key: bool,
}

impl DotEnvFiles {
    pub fn new(process_env: &HashMap<String, String>) -> Self {
        Self {
            parsed: HashMap::new(),
            // Windows reads env names in any case; any spelling refuses
            vault_key: process_env.iter().any(|(name, key)| {
                (name == "DOTENV_KEY" || cfg!(windows) && name.eq_ignore_ascii_case("DOTENV_KEY"))
                    && !key.is_empty()
            }),
        }
    }

    /// dotenv's `config` decrypts `file`'s vault instead, which this does not
    fn refuse_vault(&self, file: &Path) -> anyhow::Result<()> {
        if !self.vault_key {
            return Ok(());
        }
        let vault = if file.to_string_lossy().ends_with(".vault") {
            file.to_path_buf()
        } else {
            let mut vault = file.as_os_str().to_owned();
            vault.push(".vault");
            PathBuf::from(vault)
        };
        if vault.exists() {
            anyhow::bail!(
                "DOTENV_KEY is set and {} exists: NX_NATIVE_EXPERIMENT does not decrypt dotenv vaults",
                vault.display()
            );
        }
        Ok(())
    }

    /// A file's variables; none when it is missing or unreadable, as dotenv skips it
    fn read(&mut self, path: &Path) -> Option<JsObject> {
        let signature = match signature(path) {
            Ok(None) => return None,
            signature => signature.ok().flatten(),
        };
        if let Some(signature) = signature
            && let Some((cached, parsed)) = self.parsed.get(path)
            && *cached == signature
        {
            return Some(parsed.clone());
        }
        let bytes = std::fs::read(path).ok()?;
        let parsed = parse(&String::from_utf8_lossy(&bytes));
        if let Some(signature) = signature {
            self.parsed
                .insert(path.to_path_buf(), (signature, parsed.clone()));
        }
        Some(parsed)
    }

    /// `loadAndExpandDotEnvFile(files, env)`: the first file to set a key wins,
    /// and `env` wins over them all
    pub fn load(&mut self, files: &[PathBuf], env: &mut impl EnvVars) -> anyhow::Result<()> {
        // dotenv is given the files that exist
        if self.vault_key
            && let Some(last) = files.iter().rfind(|f| f.exists())
        {
            self.refuse_vault(last)?;
        }
        let parsed: Vec<JsObject> = files.iter().filter_map(|f| self.read(f)).collect();
        apply(&parsed, env)
    }

    /// `loadEnvVarsFile`'s `loadAndExpandDotEnvFile(file, env)`, which fails
    /// when `file` is missing, but loads nothing from one it cannot read
    pub fn load_file(&mut self, file: &Path, env: &mut impl EnvVars) -> Result<(), DotEnvError> {
        self.refuse_vault(file)?;
        let parsed = match signature(file) {
            Ok(Some(_)) => self.read(file).unwrap_or_default(),
            // dotenv reads it anyway
            _ => match std::fs::read(file) {
                Ok(bytes) => parse(&String::from_utf8_lossy(&bytes)),
                Err(e) => return Err(fs_error(e, "open", file)),
            },
        };
        Ok(apply(&[parsed], env)?)
    }

    /// `unloadDotEnvFile`: removes the variables `file` would set to the same value
    pub fn unload(
        &mut self,
        file: &Path,
        env: &mut HashMap<String, String>,
    ) -> Result<(), DotEnvError> {
        match signature(file) {
            Ok(Some(_)) => {}
            Ok(None) => return Ok(()),
            Err(e) => return Err(fs_error(e, "stat", file)),
        }
        let mut loaded = HashMap::new();
        self.load(&[file.to_path_buf()], &mut loaded)?;
        for (key, value) in loaded {
            if env.get(&key) == Some(&value) {
                env.remove(&key);
            }
        }
        Ok(())
    }

    /// The root dotenv files' stats, which key `getRootUnloadedEnv`
    pub fn root_signature(root: &Path) -> Option<Vec<Option<Signature>>> {
        ROOT_DOT_ENV_FILES
            .iter()
            .map(|file| signature(&root.join(file)))
            .collect::<std::io::Result<_>>()
            .ok()
    }
}

/// What Nx loads into its own env on start
pub const ROOT_DOT_ENV_FILES: [&str; 3] = [".env", ".local.env", ".env.local"];

/// Whether a file name is `.env`, `.env.<id>` or `.<id>.env`
pub fn is_dotenv_name(name: &str) -> bool {
    name == ".env"
        || name.starts_with(".env.")
        || (name.len() > ".env".len() + 1 && name.starts_with('.') && name.ends_with(".env"))
}
