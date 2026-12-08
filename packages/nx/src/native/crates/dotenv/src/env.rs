use std::collections::HashMap;

/// Where dotenv reads and writes variables
pub trait EnvVars {
    fn var(&self, key: &str) -> Option<&str>;
    fn set_var(&mut self, key: &str, value: String);
    /// An own property, which may be undefined
    fn has(&self, key: &str) -> bool {
        self.var(key).is_some()
    }
}

/// A JS env that holds `undefined` keys as own properties without a value
pub struct WithUndefined<'a> {
    pub vars: &'a mut HashMap<String, String>,
    pub undefined: &'a [&'a str],
}

impl EnvVars for WithUndefined<'_> {
    fn var(&self, key: &str) -> Option<&str> {
        self.vars.var(key)
    }

    fn set_var(&mut self, key: &str, value: String) {
        self.vars.set_var(key, value);
    }

    fn has(&self, key: &str) -> bool {
        self.vars.contains_key(key) || self.undefined.contains(&key)
    }
}

impl EnvVars for HashMap<String, String> {
    fn var(&self, key: &str) -> Option<&str> {
        self.get(key).map(String::as_str)
    }

    fn set_var(&mut self, key: &str, value: String) {
        self.insert(key.to_string(), value);
    }
}
