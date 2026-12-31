//! dotenv 16.4.7's `parse` and dotenv-expand 12.0.3's `expand`, as
//! `loadAndExpandDotEnvFile` runs them, quirks included. Not replicated: names
//! on `Object.prototype`, such as `$toString`, expand here as unset ones do,
//! where JS reads the inherited property. With `DOTENV_KEY` set, dotenv reads
//! a `.vault` file instead, which loads here refuse, and warns when it is missing.

mod env;
mod expand;
mod files;
mod parse;

pub use env::{EnvVars, WithUndefined};
pub use expand::expand;
pub use files::{DotEnvError, DotEnvFiles, ROOT_DOT_ENV_FILES, Signature, is_dotenv_name};
pub use parse::parse;

/// String keys in a JS object's order
pub type JsObject = nx_js_value::JsObject<String>;

#[cfg(test)]
mod tests;
