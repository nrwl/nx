pub mod glob_files;
mod glob_group;
mod glob_parser;
pub mod glob_transform;
pub mod plugin_globs;

pub(crate) use crate::native::glob::glob_parser::{literal_segment, parse_glob};
use crate::native::glob::glob_transform::convert_glob;
pub(crate) use crate::native::glob::glob_transform::{
    expand_literal_braces, fileset_patterns, normalize_glob, partition_glob, partition_unsigned,
};
use dashmap::DashMap;
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use std::fmt::Debug;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use tracing::trace;

static GLOB_CACHE: LazyLock<DashMap<String, Arc<NxGlobSet>>> = LazyLock::new(DashMap::new);

pub struct NxGlobSetBuilder {
    included_globs: GlobSetBuilder,
    excluded_globs: GlobSetBuilder,
}

impl NxGlobSetBuilder {
    pub fn new<S: AsRef<str>>(globs: &[S]) -> anyhow::Result<Self> {
        let mut glob_set_builder = NxGlobSetBuilder {
            included_globs: GlobSetBuilder::new(),
            excluded_globs: GlobSetBuilder::new(),
        };
        let mut globs: Vec<&str> = globs.iter().map(|s| s.as_ref()).collect();
        globs.sort();
        for glob in globs {
            glob_set_builder.add(glob)?;
        }
        Ok(glob_set_builder)
    }

    pub fn add(&mut self, glob: &str) -> anyhow::Result<&mut NxGlobSetBuilder> {
        let negated = glob.starts_with('!');
        self.add_signed(glob.strip_prefix('!').unwrap_or(glob), negated)
    }

    /// `add` with the sign given rather than read off a leading `!`, which
    /// is then part of the glob.
    fn add_signed(&mut self, glob: &str, negated: bool) -> anyhow::Result<&mut NxGlobSetBuilder> {
        let glob_string = glob.to_string();

        let glob_string = if glob_string.ends_with('/') {
            format!("{}**", glob_string)
        } else {
            glob_string
        };

        // `\` escapes on every platform, so a glob means the same thing everywhere.
        let glob = GlobBuilder::new(&glob_string)
            .literal_separator(true)
            .backslash_escape(true)
            .build()
            .map_err(anyhow::Error::from)?;

        if negated {
            self.excluded_globs.add(glob);
        } else {
            self.included_globs.add(glob);
        }

        Ok(self)
    }

    pub fn build(&self, literal_prefix: Option<PathBuf>) -> anyhow::Result<NxGlobSet> {
        Ok(NxGlobSet {
            excluded_globs: self.excluded_globs.build()?,
            included_globs: self.included_globs.build()?,
            literal_prefix,
        })
    }
}

#[derive(Debug)]
pub struct NxGlobSet {
    included_globs: GlobSet,
    excluded_globs: GlobSet,
    literal_prefix: Option<PathBuf>,
}
impl NxGlobSet {
    pub(crate) fn literal_prefix(&self) -> Option<&Path> {
        self.literal_prefix.as_deref()
    }

    pub fn is_match<P: AsRef<Path>>(&self, path: P) -> bool {
        if self.included_globs.is_empty() {
            !self.excluded_globs.is_match(path.as_ref())
        } else if self.excluded_globs.is_empty() {
            self.included_globs.is_match(path.as_ref())
        } else {
            self.included_globs.is_match(path.as_ref())
                && !self.excluded_globs.is_match(path.as_ref())
        }
    }
}

fn common_glob_prefix(globs: &[String]) -> Option<PathBuf> {
    let mut common: Option<PathBuf> = None;
    for glob in globs {
        if glob.starts_with('!') {
            continue;
        }
        let (directory, _) = partition_glob(&normalize_glob(glob.as_str()));
        // Drive letters and lossy names cannot safely index the raw file map.
        if directory.contains([':', '\u{fffd}'])
            || directory
                .split('/')
                .any(|part| part.is_empty() || part == "." || part == "..")
        {
            return None;
        }
        let directory = PathBuf::from(directory);
        let prefix = match common {
            None => directory,
            Some(prefix) => prefix
                .components()
                .zip(directory.components())
                .take_while(|(left, right)| left == right)
                .map(|(component, _)| component)
                .collect::<PathBuf>(),
        };
        if prefix.as_os_str().is_empty() {
            return None;
        }
        common = Some(prefix);
    }
    common
}

/// Splits a glob that is a single top-level brace group (`{a,b,c}`) into its
/// alternatives, so each can be extglob-converted independently; returns
/// anything else unchanged. A glob that starts with `{` and ends with `}` can
/// still be several groups (`{a,b}/x.{c,d}`), which globset expands natively,
/// so only a group whose opening brace closes at the final character is split.
/// The common path returns a borrowing `Once` to stay allocation-free.
fn potential_glob_split(
    glob: &str,
) -> itertools::Either<std::vec::IntoIter<&str>, std::iter::Once<&str>> {
    use itertools::Either::*;
    let bytes = glob.as_bytes();
    if bytes.first() != Some(&b'{') || bytes.last() != Some(&b'}') {
        return Right(std::iter::once(glob));
    }

    // Not a single group if the opening brace closes before the final char.
    let mut depth = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        match b {
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 && i != bytes.len() - 1 {
                    return Right(std::iter::once(glob));
                }
            }
            _ => {}
        }
    }

    // Split on commas at the outer depth, leaving any nested `{...}` intact.
    let inner = &glob[1..bytes.len() - 1];
    let mut parts = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    for (i, &b) in inner.as_bytes().iter().enumerate() {
        match b {
            b'{' => depth += 1,
            b'}' => depth -= 1,
            b',' if depth == 0 => {
                parts.push(&inner[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    parts.push(&inner[start..]);
    Left(parts.into_iter())
}

/// `glob` in the matching engine's syntax: a lone top-level brace group split
/// into its alternatives, extglobs converted. A `!` marks a glob that
/// excludes, whether the input negated or an extglob negates part of it.
pub(crate) fn converted_globs(glob: &str) -> anyhow::Result<Vec<String>> {
    Ok(potential_glob_split(glob)
        .map(convert_glob)
        .collect::<anyhow::Result<Vec<_>>>()?
        .concat())
}

/// Positive globs already in the engine's syntax, see `converted_globs`,
/// compiled without converting them again: a path matches if any does. A
/// leading `!` is part of a glob.
pub(crate) fn build_converted_glob_set(globs: &[String]) -> anyhow::Result<Arc<NxGlobSet>> {
    let cache_key = format!("\u{1}converted\0{}", globs.join("\0"));
    if let Some(cached) = GLOB_CACHE.get(&cache_key) {
        return Ok(Arc::clone(cached.value()));
    }
    let mut builder = NxGlobSetBuilder::new::<&str>(&[])?;
    for glob in globs {
        builder.add_signed(glob, false)?;
    }
    let glob_set = Arc::new(builder.build(None)?);
    GLOB_CACHE.insert(cache_key, Arc::clone(&glob_set));
    Ok(glob_set)
}

pub(crate) fn build_glob_set<S: AsRef<str> + Debug>(globs: &[S]) -> anyhow::Result<Arc<NxGlobSet>> {
    let mut sorted_globs: Vec<&str> = globs.iter().map(|s| s.as_ref()).collect();
    sorted_globs.sort();
    // Counted, so no globs and one empty glob do not share a key.
    let cache_key = format!("{}\0{}", sorted_globs.len(), sorted_globs.join("\0"));

    if let Some(cached) = GLOB_CACHE.get(&cache_key) {
        return Ok(Arc::clone(cached.value()));
    }

    let result = globs
        .iter()
        .map(|glob| converted_globs(glob.as_ref()))
        .collect::<anyhow::Result<Vec<_>>>()?
        .concat();

    trace!(?globs, ?result, "converted globs");

    let glob_set = Arc::new(NxGlobSetBuilder::new(&result)?.build(common_glob_prefix(&result))?);
    GLOB_CACHE.insert(cache_key, Arc::clone(&glob_set));
    Ok(glob_set)
}

/// `path` as a glob that matches only that path. The Nx Cloud client escapes
/// the same characters before writing a path into a snapshot. Keep the set in
/// step with `escapeGlob` in `src/utils/globs.ts` and in `@nx/devkit`.
pub(crate) fn escape_glob_literal(path: &str) -> String {
    path.chars()
        .flat_map(|c| {
            let escape = matches!(
                c,
                '\\' | '*' | '?' | '[' | ']' | '{' | '}' | '(' | ')' | '!'
            );
            escape.then_some('\\').into_iter().chain([c])
        })
        .collect()
}

#[napi]
/// Checks which `paths` match the given `globs`, using the same glob engine
/// as the task hasher (`build_glob_set`). Used to statically match
/// `dependentTasksOutputFiles` globs against candidate paths.
pub fn match_glob_paths(globs: Vec<String>, paths: Vec<String>) -> anyhow::Result<Vec<bool>> {
    let glob_set = build_glob_set(&globs)?;
    Ok(paths.iter().map(|path| glob_set.is_match(path)).collect())
}

#[cfg(test)]
mod test {
    use super::*;
    use crate::native::utils::Normalize;

    /// Pins convert_glob, partition_glob and the narrowing prefix for a corpus
    /// of real globs, so a change to them shows up as a snapshot diff.
    #[test]
    fn glob_readers_agree_with_the_recorded_corpus() {
        let corpus = include_str!("glob/fixtures/glob_corpus.txt");
        let mut report = String::new();
        for glob in corpus.lines() {
            let converted = match convert_glob(glob) {
                Ok(globs) => format!("{globs:?}"),
                Err(_) => "error".into(),
            };
            let prefix = match build_glob_set(&[glob]) {
                // Normalized so a prefix rebuilt from components prints `/` on Windows too.
                Ok(set) => format!(
                    "{:?}",
                    set.literal_prefix().map(|p| p.to_normalized_string())
                ),
                Err(_) => "error".into(),
            };
            report.push_str(&format!(
                "{glob}\n  convert: {converted}\n  partition: {:?}\n  prefix: {prefix}\n",
                partition_glob(glob),
            ));
        }
        // Windows reads the escaped `\` as a separator, which moves the one
        // literal-backslash prefix in the corpus.
        #[cfg(windows)]
        let report = {
            let windows = r#"prefix: Some("path/to/file.css")"#;
            assert!(report.contains(windows), "{report}");
            report.replace(windows, r#"prefix: Some("path/to\\file.css")"#)
        };
        insta::assert_snapshot!(report);
    }

    #[test]
    fn no_globs_and_one_empty_glob_are_cached_apart() {
        assert!(build_glob_set::<&str>(&[]).unwrap().is_match("x.ts"));
        assert!(!build_glob_set(&[""]).unwrap().is_match("x.ts"));
    }

    #[test]
    fn jest_extglobs_narrow_to_a_shared_ancestor() {
        let globs = [
            "e2e/深/左/**/+(*.)+(spec|test).+(ts|js)?(x)",
            "e2e/深/右/**",
        ];
        assert_eq!(
            build_glob_set(&globs).unwrap().literal_prefix(),
            Some(Path::new("e2e/深"))
        );
        for globs in [vec!["!e2e/react/**"], vec![]] {
            assert!(build_glob_set(&globs).unwrap().literal_prefix().is_none());
        }
    }

    #[test]
    fn a_backslash_in_a_prefix_escapes_on_every_platform() {
        // `\` escapes, as globset reads it: `\r` is `r`.
        let expected = [None, Some("e2ereact"), Some("e2ereact*.spec.ts")];
        for (pattern, expected) in [
            r"e2e\react\**\+(*.)+(spec|test).+(ts|js)?(x)",
            r"e2e\react/**/*.spec.ts",
            r"e2e\react\*.spec.ts",
        ]
        .into_iter()
        .zip(expected)
        {
            let globs = [pattern.to_string()];
            assert_eq!(
                build_glob_set(&globs).unwrap().literal_prefix(),
                expected.map(Path::new),
                "{pattern}"
            );
        }
    }

    #[test]
    fn should_not_strip_literal_chars_from_plain_negated_globs() {
        // A leading `!` is not extglob syntax. Routing a plain exclusion
        // through convert_glob because of it used to eat the `@`/`+`, so the
        // exclusion matched nothing at all.
        let glob_set = build_glob_set(&["dist/**", "!dist/libs/@scope/pkg/.cache/**"]).unwrap();
        assert!(glob_set.is_match("dist/libs/@scope/pkg/index.js"));
        assert!(!glob_set.is_match("dist/libs/@scope/pkg/.cache/x"));

        let glob_set = build_glob_set(&["dist/**", "!dist/libs/a+b/.cache/**"]).unwrap();
        assert!(!glob_set.is_match("dist/libs/a+b/.cache/x"));

        // A `+` that begins no group is a literal `+`, so this excludes
        // `b.+spec.ts` and not `b.spec.ts`. The shipped default inputs write
        // the group out, `+(spec|test)`, and are unaffected.
        let glob_set = build_glob_set(&["libs/**/*", "!libs/**/?(*.)+spec.ts?(.snap)"]).unwrap();
        assert!(!glob_set.is_match("libs/a/b.+spec.ts"));
        assert!(glob_set.is_match("libs/a/b.spec.ts"));
        assert!(glob_set.is_match("libs/a/b.ts"));

        // The well-formed default still excludes what it always did.
        let glob_set =
            build_glob_set(&["libs/**/*", "!libs/**/?(*.)+(spec|test).[jt]s?(x)?(.snap)"]).unwrap();
        assert!(!glob_set.is_match("libs/a/b.spec.ts"));
        assert!(!glob_set.is_match("libs/a/b.test.tsx"));
        assert!(glob_set.is_match("libs/a/b.ts"));
    }

    #[test]
    fn should_match_glob_paths() {
        let result = match_glob_paths(
            vec!["**/*.d.ts".to_string()],
            vec![
                "dist/libs/dep/index.d.ts".to_string(),
                "dist/libs/dep/index.js".to_string(),
            ],
        )
        .unwrap();
        assert_eq!(result, vec![true, false]);
    }

    #[test]
    fn should_work_with_simple_globs() {
        let glob_set = build_glob_set(&["**/*"]).unwrap();
        assert!(glob_set.is_match("packages/nx/package.json"));

        let glob_set = build_glob_set(&["!test/*.spec.ts"]).unwrap();
        assert!(!glob_set.is_match("test/file.spec.ts"));
        assert!(glob_set.is_match("test/file.ts"));

        let glob_set = build_glob_set(&["test/*.spec.ts"]).unwrap();
        assert!(glob_set.is_match("test/file.spec.ts"));
        assert!(!glob_set.is_match("test/file.ts"));
    }

    #[test]
    fn should_detect_package_json() {
        let glob_set = build_glob_set(&["packages/*/package.json"]).unwrap();
        assert!(glob_set.is_match("packages/nx/package.json"))
    }

    #[test]
    fn should_not_detect_deeply_nested_package_json() {
        let glob_set = build_glob_set(&["packages/*/package.json"]).unwrap();
        assert!(!glob_set.is_match("packages/nx/test-files/package.json"))
    }

    #[test]
    fn should_detect_deeply_nested_package_json() {
        let glob_set = build_glob_set(&["packages/**/package.json"]).unwrap();
        assert!(glob_set.is_match("packages/nx/test-files/package.json"))
    }

    #[test]
    fn should_detect_node_modules() {
        let glob_set = build_glob_set(&["**/node_modules"]).unwrap();
        assert!(glob_set.is_match("node_modules"));
        assert!(glob_set.is_match("packages/nx/node_modules"));
    }

    #[test]
    fn should_not_detect_root_plugin_configs() {
        let glob_set = build_glob_set(&["*/**/Cargo.toml"]).unwrap();
        assert!(glob_set.is_match("packages/a/Cargo.toml"));
        assert!(glob_set.is_match("a/Cargo.toml"));
        assert!(!glob_set.is_match("Cargo.toml"))
    }

    #[test]
    fn should_handle_negated_globs() {
        let glob_set = build_glob_set(&["!nested/ignore/", "nested/"]).unwrap();
        assert!(!glob_set.is_match("file.map"));
        assert!(!glob_set.is_match("nested/ignore/file.js"));
        assert!(!glob_set.is_match("another-nested/nested/file.ts"));
        assert!(glob_set.is_match("nested/file.js"));
        assert!(glob_set.is_match("nested/nested/file.ts"));

        let glob_set = build_glob_set(&["nested/", "!nested/*.{css,map}"]).unwrap();
        assert!(glob_set.is_match("nested/file.js"));
        assert!(glob_set.is_match("nested/file.ts"));
        assert!(!glob_set.is_match("nested/file.css"));
        assert!(!glob_set.is_match("nested/file.map"));

        let glob_set = build_glob_set(&["!nested/**/ignore/", "nested/**"]).unwrap();
        assert!(glob_set.is_match("nested/nested/file.js"));
        assert!(!glob_set.is_match("nested/ignore/file.ts"));
        assert!(!glob_set.is_match("nested/nested/ignore/file.ts"));
    }

    #[test]
    fn should_handle_multiple_globs() {
        let glob_set = build_glob_set(&["nested/", "doesnt-exist/"]).unwrap();
        assert!(glob_set.is_match("nested/file.js"));
        assert!(!glob_set.is_match("file.js"));
    }

    #[test]
    fn should_handle_complex_patterns() {
        let glob_set =
            build_glob_set(&["dist/!(cache|cache2)/**/!(README|LICENSE).(txt|md)"]).unwrap();

        // matches
        assert!(glob_set.is_match("dist/nested/file.txt"));
        assert!(glob_set.is_match("dist/nested/file.md"));
        assert!(glob_set.is_match("dist/nested/doublenested/triplenested/file.txt"));
        // no matches
        assert!(!glob_set.is_match("dist/file.txt"));
        assert!(!glob_set.is_match("dist/cache/nested/README.txt"));
        assert!(!glob_set.is_match("dist/nested/LICENSE.md"));
        assert!(!glob_set.is_match("dist/cache/file.txt"));
        assert!(!glob_set.is_match("dist/cache2/file.txt"));
        assert!(!glob_set.is_match("dist/cache2/README.txt"));
        assert!(!glob_set.is_match("dist/LICENSE.md"));
        assert!(!glob_set.is_match("dist/README.txt"));

        let glob_set = build_glob_set(&["dist/*.(js|ts)"]).unwrap();
        // matches
        assert!(glob_set.is_match("dist/file.js"));
        assert!(glob_set.is_match("dist/file.ts"));
        //no matches
        assert!(!glob_set.is_match("dist/file.txt"));
        assert!(!glob_set.is_match("dist/nested/file.js"));

        let glob_set = build_glob_set(&["dist/**/!(main).(js|ts)"]).unwrap();
        // matches
        assert!(glob_set.is_match("dist/file.js"));
        //no matches
        assert!(!glob_set.is_match("dist/main.js"));

        let glob_set = build_glob_set(&["dist/!(main|cache)/"]).unwrap();
        // matches
        assert!(glob_set.is_match("dist/nested/"));
        // no matches
        assert!(!glob_set.is_match("dist/main.js"));
        assert!(!glob_set.is_match("dist/file.js"));
        assert!(!glob_set.is_match("dist/cache/"));
        assert!(!glob_set.is_match("dist/main/"));

        let glob_set = build_glob_set(&["**/*.spec.ts{,.snap}"]).unwrap();
        // matches
        assert!(glob_set.is_match("src/file.spec.ts"));
        assert!(glob_set.is_match("src/file.spec.ts.snap"));
        // no matches
        assert!(!glob_set.is_match("src/file.ts"));
    }

    #[test]
    fn should_handle_negative_globs_with_one_directory() {
        let glob_set = build_glob_set(&["packages/!(package-a)*"]).unwrap();

        // matches
        assert!(glob_set.is_match("packages/package-b"));
        assert!(glob_set.is_match("packages/package-c"));
        // no matches
        assert!(!glob_set.is_match("packages/package-a"));
        assert!(!glob_set.is_match("packages/package-a-b"));
        assert!(!glob_set.is_match("packages/package-a-b/nested"));
        assert!(!glob_set.is_match("packages/package-b/nested"));

        let glob_set = build_glob_set(&["packages/!(package-a)*/package.json"]).unwrap();
        assert!(glob_set.is_match("packages/package-b/package.json"));
        assert!(glob_set.is_match("packages/package-c/package.json"));
        assert!(!glob_set.is_match("packages/package-a/package.json"));
        assert!(!glob_set.is_match("packages/package/a/package.json"));
    }

    #[test]
    fn should_handle_complex_extglob_patterns() {
        let glob_set = build_glob_set(&["**/?(*.)+(spec|test).[jt]s?(x)?(.snap)"]).unwrap();
        // matches
        assert!(glob_set.is_match("packages/package-a/spec.jsx.snap"));
        assert!(glob_set.is_match("packages/package-a/spec.js.snap"));
        assert!(glob_set.is_match("packages/package-a/spec.jsx"));
        assert!(glob_set.is_match("packages/package-a/spec.js"));
        assert!(glob_set.is_match("packages/package-a/spec.tsx.snap"));
        assert!(glob_set.is_match("packages/package-a/spec.ts.snap"));
        assert!(glob_set.is_match("packages/package-a/spec.tsx"));
        assert!(glob_set.is_match("packages/package-a/spec.ts"));
        assert!(glob_set.is_match("packages/package-a/file.spec.jsx.snap"));
        assert!(glob_set.is_match("packages/package-a/file.spec.js.snap"));
        assert!(glob_set.is_match("packages/package-a/file.spec.jsx"));
        assert!(glob_set.is_match("packages/package-a/file.spec.js"));
        assert!(glob_set.is_match("packages/package-a/file.spec.tsx.snap"));
        assert!(glob_set.is_match("packages/package-a/file.spec.ts.snap"));
        assert!(glob_set.is_match("packages/package-a/file.spec.tsx"));
        assert!(glob_set.is_match("packages/package-a/file.spec.ts"));
        assert!(glob_set.is_match("spec.jsx.snap"));
        assert!(glob_set.is_match("spec.js.snap"));
        assert!(glob_set.is_match("spec.jsx"));
        assert!(glob_set.is_match("spec.js"));
        assert!(glob_set.is_match("spec.tsx.snap"));
        assert!(glob_set.is_match("spec.ts.snap"));
        assert!(glob_set.is_match("spec.tsx"));
        assert!(glob_set.is_match("spec.ts"));
        assert!(glob_set.is_match("file.spec.jsx.snap"));
        assert!(glob_set.is_match("file.spec.js.snap"));
        assert!(glob_set.is_match("file.spec.jsx"));
        assert!(glob_set.is_match("file.spec.js"));
        assert!(glob_set.is_match("file.spec.tsx.snap"));
        assert!(glob_set.is_match("file.spec.ts.snap"));
        assert!(glob_set.is_match("file.spec.tsx"));
        assert!(glob_set.is_match("file.spec.ts"));

        // no matches
        assert!(!glob_set.is_match("packages/package-a/spec.jsx.snapx"));
        assert!(!glob_set.is_match("packages/package-a/spec.js.snapx"));
        assert!(!glob_set.is_match("packages/package-a/file.ts"));

        let glob_set = build_glob_set(&["**/!(*.module).ts"]).unwrap();
        //matches
        assert!(glob_set.is_match("test.ts"));
        assert!(glob_set.is_match("nested/comp.test.ts"));
        //no matches
        assert!(!glob_set.is_match("test.module.ts"));

        // A negated file group followed by a brace extension, as the script
        // plugins use to leave specs, tests, stories and typings out.
        let glob_set =
            build_glob_set(&["**/!(*.spec|*.test|*.stories|*.d).{js,cjs,mjs,ts,cts,mts}"]).unwrap();
        //matches
        assert!(glob_set.is_match("scripts/seed.ts"));
        assert!(glob_set.is_match("apps/api/src/main.cts"));
        assert!(glob_set.is_match("tools/run.mjs"));
        assert!(glob_set.is_match("libs/a/seed.spec.helper.ts"));
        //no matches
        assert!(!glob_set.is_match("libs/a/seed.spec.ts"));
        assert!(!glob_set.is_match("libs/a/seed.test.js"));
        assert!(!glob_set.is_match("libs/a/seed.stories.ts"));
        assert!(!glob_set.is_match("libs/a/index.d.ts"));
        assert!(!glob_set.is_match("libs/a/index.d.mts"));
        assert!(!glob_set.is_match("libs/a/seed.tsx"));

        let glob_set = build_glob_set(&["**/*.*(component,module).ts?(x)"]).unwrap();
        //matches
        assert!(glob_set.is_match("test.component.ts"));
        assert!(glob_set.is_match("test.module.ts"));
        assert!(glob_set.is_match("test.component.tsx"));
        assert!(glob_set.is_match("test.module.tsx"));
        assert!(glob_set.is_match("nested/comp.test.component.ts"));
        assert!(glob_set.is_match("nested/comp.test.module.ts"));
        assert!(glob_set.is_match("nested/comp.test.component.tsx"));
        assert!(glob_set.is_match("nested/comp.test.module.tsx"));
        //no matches
        assert!(!glob_set.is_match("test.ts"));
        assert!(!glob_set.is_match("test.component.spec.ts"));
        assert!(!glob_set.is_match("test.module.spec.ts"));
        assert!(!glob_set.is_match("test.component.spec.tsx"));
        assert!(!glob_set.is_match("test.module.spec.tsx"));
        assert!(!glob_set.is_match("nested/comp.test.component.spec.ts"));
    }

    #[test]
    fn supports_brace_expansion() {
        let glob_set = build_glob_set(&["{packages,apps}/*"]).unwrap();
        assert!(glob_set.is_match("packages/package-a"));
        assert!(glob_set.is_match("apps/app-a"));
        assert!(!glob_set.is_match("apps/app-a/nested"));

        let glob_set = build_glob_set(&["{package-lock.json,yarn.lock,pnpm-lock.yaml}"]).unwrap();
        assert!(glob_set.is_match("package-lock.json"));
        assert!(glob_set.is_match("yarn.lock"));
        assert!(glob_set.is_match("pnpm-lock.yaml"));

        let glob_set =
            build_glob_set(&["{packages/!(package-a)*/package.json,packages/*/package.json}"])
                .unwrap();
        assert!(glob_set.is_match("packages/package-b/package.json"));
        assert!(glob_set.is_match("packages/package-c/package.json"));
        assert!(!glob_set.is_match("packages/package-a/package.json"));
    }

    #[test]
    fn a_double_backslash_reads_as_a_literal_backslash() {
        assert_eq!(literal_segment(r"a\\b").as_deref(), Some(r"a\b"));
    }

    /// Windows reads `\` in a path as a separator, so no file name there
    /// holds one.
    #[cfg(unix)]
    #[test]
    fn a_double_backslash_matches_a_literal_backslash() {
        let glob_set = build_glob_set(&[r"libs/a\\b/**", r"x\\(y)"]).unwrap();
        assert!(glob_set.is_match(r"libs/a\b/c.ts"));
        assert!(!glob_set.is_match("libs/a/b/c.ts"));
        // `\\(` is a literal `\` followed by a real group.
        assert!(glob_set.is_match(r"x\y"));
    }

    #[test]
    fn every_escaped_literal_path_matches_only_itself() {
        let names = [
            "(group)", "a(b", "a)b", "!name", "a!b", "!(x)", "?(x)", "+(x)", "@(x)", "*(x)",
            "a+(b)", "@scope", "a{,b}", "{a,b}", "a,b", "a|b", "[id]", "[!x]", "a*b", "a?b",
            r"a\b", r"a\(b", "{,", "}", "]", "a b", "雪(x)",
        ];
        for name in names {
            let path = format!("libs/{name}/x.ts");
            let glob = escape_glob_literal(&path);
            let glob_set = build_glob_set(&[glob.as_str()])
                .unwrap_or_else(|e| panic!("{glob:?} failed to build: {e}"));
            // Windows reads `\` in a path as a separator.
            if cfg!(unix) || !name.contains('\\') {
                assert!(glob_set.is_match(&path), "{glob:?} should match {path:?}");
            }
            assert!(
                !glob_set.is_match("libs/x/x.ts"),
                "{glob:?} matched a sibling"
            );
            assert_eq!(
                literal_segment(&escape_glob_literal(name)).as_deref(),
                Some(name),
                "{name:?}"
            );
        }
    }

    #[test]
    fn an_escaped_brace_and_comma_stay_literal() {
        let glob_set = build_glob_set(&[r"libs/a\{,b\}/x.ts"]).unwrap();
        assert!(glob_set.is_match("libs/a{,b}/x.ts"));
        assert!(!glob_set.is_match("libs/a/x.ts"));
        assert!(!glob_set.is_match("libs/ab/x.ts"));
        assert_eq!(literal_segment(r"a\{,b\}").as_deref(), Some("a{,b}"));
    }

    #[test]
    fn a_backslash_escaped_parenthesis_matches_literally() {
        let glob_set = build_glob_set(&[r"app/\(marketing\)/**"]).unwrap();
        assert!(glob_set.is_match("app/(marketing)/page.tsx"));
        assert!(!glob_set.is_match("app/marketing/page.tsx"));
    }

    #[test]
    fn a_class_matches_a_literal_parenthesis() {
        let glob_set = build_glob_set(&["app/[(]marketing[)]/**"]).unwrap();
        assert!(glob_set.is_match("app/(marketing)/page.tsx"));
        assert!(!glob_set.is_match("app/xmarketingx/page.tsx"));
        assert!(!glob_set.is_match("app/marketing/page.tsx"));
    }

    #[test]
    fn supports_multiple_brace_groups() {
        // The vite/vitest generators write this include; for a workspace-root
        // project it reaches the native glob unprefixed, so it starts with `{`,
        // ends with `}`, and spans three groups.
        let glob_set =
            build_glob_set(&["{src,tests}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}"])
                .unwrap();
        assert!(glob_set.is_match("src/a.spec.ts"));
        assert!(glob_set.is_match("tests/b.test.tsx"));
        assert!(glob_set.is_match("src/deep/c.spec.mts"));
        assert!(!glob_set.is_match("src/helper.ts"));
        assert!(!glob_set.is_match("lib/a.spec.ts"));
    }

    #[test]
    fn potential_glob_split_only_splits_a_single_enclosing_group() {
        let split = |glob| potential_glob_split(glob).collect::<Vec<_>>();
        // A single top-level group is split so each branch converts on its own.
        assert_eq!(split("{a,b,c}"), vec!["a", "b", "c"]);
        // Multiple groups spanning the string are left whole for globset.
        assert_eq!(
            split("{src,tests}/**/*.{test,spec}.{js,ts}"),
            vec!["{src,tests}/**/*.{test,spec}.{js,ts}"]
        );
        // A comma nested inside a group is not a split point.
        assert_eq!(split("{a,@(b|c).{d,e}}"), vec!["a", "@(b|c).{d,e}"]);
        // Not a single enclosing group -> unchanged.
        assert_eq!(split("{a,b}/*"), vec!["{a,b}/*"]);
        assert_eq!(split("src/**/*.ts"), vec!["src/**/*.ts"]);
    }

    #[test]
    fn a_malformed_extglob_is_read_literally() {
        let glob_set = build_glob_set(&[
            "libs/**/*",
            "!libs/**/?(*.)+spec.ts?(.snap)",
            "!libs/tsconfig.spec.json",
            "!libs/jest.config.ts",
            "!libs/.eslintrc.json",
            "!libs/**/test-setup.ts",
        ])
        .unwrap();

        assert!(glob_set.is_match("libs/src/index.ts"));
        // `+spec.ts` names a file called that, and no longer stands in for
        // `spec.ts`, so a real spec file is not excluded by it.
        assert!(glob_set.is_match("libs/src/index.spec.ts"));
        assert!(!glob_set.is_match("libs/src/index.+spec.ts"));
    }
}
