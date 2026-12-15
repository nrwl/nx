use std::collections::HashMap;
use std::fmt;
use std::ops::Deref;
use std::sync::Arc;

/// A reference-counted immutable string. Use it for map keys/values that
/// repeat across many entries (e.g. per-task hash details on large graphs):
/// clones share one allocation instead of duplicating the bytes per entry.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct SharedStr(Arc<str>);

impl From<String> for SharedStr {
    fn from(value: String) -> Self {
        Self(Arc::from(value))
    }
}

impl From<Arc<str>> for SharedStr {
    fn from(value: Arc<str>) -> Self {
        Self(value)
    }
}

impl AsRef<str> for SharedStr {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl Deref for SharedStr {
    type Target = str;

    fn deref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for SharedStr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Unique string entries that convert to a JS object. Keeping them contiguous
/// avoids rebuilding a hash table just to enumerate them.
#[derive(Debug)]
pub struct SharedStrMap(SharedStrMapEntries);

#[derive(Debug)]
enum SharedStrMapEntries {
    Owned(Vec<(SharedStr, SharedStr)>),
    Indexed {
        keys: Arc<[SharedStr]>,
        entries: Vec<(u32, SharedStr)>,
    },
}

impl Default for SharedStrMap {
    fn default() -> Self {
        Self(SharedStrMapEntries::Owned(Vec::new()))
    }
}

impl SharedStrMap {
    #[cfg(test)]
    pub(crate) fn entry_capacity(&self) -> usize {
        match &self.0 {
            SharedStrMapEntries::Owned(entries) => entries.capacity(),
            SharedStrMapEntries::Indexed { entries, .. } => entries.capacity(),
        }
    }

    #[cfg(test)]
    pub(crate) fn get(&self, key: &str) -> Option<&str> {
        match &self.0 {
            SharedStrMapEntries::Owned(entries) => entries
                .iter()
                .find(|(k, _)| &*k.0 == key)
                .map(|(_, v)| &*v.0),
            SharedStrMapEntries::Indexed { keys, entries } => entries
                .iter()
                .find(|(i, _)| &*keys[*i as usize].0 == key)
                .map(|(_, v)| &*v.0),
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn iter(&self) -> Box<dyn Iterator<Item = (&str, &str)> + '_> {
        match &self.0 {
            SharedStrMapEntries::Owned(entries) => {
                Box::new(entries.iter().map(|(k, v)| (&*k.0, &*v.0)))
            }
            SharedStrMapEntries::Indexed { keys, entries } => {
                Box::new(entries.iter().map(|(i, v)| (&*keys[*i as usize].0, &*v.0)))
            }
        }
    }

    /// Keep the assembly buffer and share its key table across tasks. A u32 key
    /// index replaces each fat Arc<str>, avoiding per-entry key clones and a
    /// second, larger allocation just before converting the results to JS.
    /// Callers must resolve duplicate keys before constructing the map.
    pub(crate) fn from_indexed_entries(
        keys: Arc<[SharedStr]>,
        entries: Vec<(u32, SharedStr)>,
    ) -> Self {
        Self(SharedStrMapEntries::Indexed { keys, entries })
    }

    /// Visits the entries in order, lending pooled keys instead of cloning them.
    pub fn try_for_each<E>(
        self,
        mut f: impl FnMut(&SharedStr, SharedStr) -> Result<(), E>,
    ) -> Result<(), E> {
        match self.0 {
            SharedStrMapEntries::Owned(entries) => {
                for (key, value) in entries {
                    f(&key, value)?;
                }
            }
            SharedStrMapEntries::Indexed { keys, entries } => {
                for (id, value) in entries {
                    f(&keys[id as usize], value)?;
                }
            }
        }
        Ok(())
    }
}

impl From<HashMap<SharedStr, SharedStr>> for SharedStrMap {
    fn from(value: HashMap<SharedStr, SharedStr>) -> Self {
        Self(SharedStrMapEntries::Owned(value.into_iter().collect()))
    }
}
