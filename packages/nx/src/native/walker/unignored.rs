//! The ignore crate never enters an ignored directory, so a `.nxignore`
//! negation below one, such as `!dist/keep` under a gitignored `dist`, has no
//! effect on its walk. This finds the files such negations bring back.

use std::fs::{DirEntry, read_dir, read_to_string};
use std::path::{Path, PathBuf};

use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use ignore::Match;
use ignore::gitignore::{Gitignore, GitignoreBuilder};

use super::{
    HARDCODED_IGNORE_PATTERNS, IGNORE_FILE_NAMES, NxFile, build_glob_set, is_hashable_file,
};
use crate::native::glob::NxGlobSet;
use crate::native::utils::{
    Normalize, get_metadata_key, get_mod_time, git::parent_gitignore_files,
};

const GITIGNORE: &str = IGNORE_FILE_NAMES[0];
const NXIGNORE: &str = IGNORE_FILE_NAMES[1];

#[derive(Default)]
pub(super) struct Unignored {
    pub(super) files: Vec<NxFile>,
    /// The ignore files applied below the ignored directories, relative to the root.
    pub(super) ignore_files: Vec<PathBuf>,
}

/// The files under `root` that a `.nxignore` negation brings back from inside
/// a gitignored directory. `walked` is what the ignore crate's walk found.
pub(super) fn find_unignored(root: &Path, walked: &[NxFile]) -> Unignored {
    let mut found = Unignored::default();
    let nested = walked.iter().filter_map(|file| {
        file.normalized_path
            .strip_suffix(NXIGNORE)?
            .strip_suffix('/')
    });
    let Some(parents) = negation_parents(root, std::iter::once("").chain(nested)) else {
        return found;
    };
    let finder = Finder {
        root,
        parents,
        hardcoded: build_glob_set(HARDCODED_IGNORE_PATTERNS)
            .expect("These static ignores always build"),
    };
    finder.visit(root, Place::Walked, &mut Rules::above(root), &mut found);
    found
}

/// Matches the directories above each path negated by the `.nxignore` of one
/// of `dirs`. `None` when no negation names a parent directory. A negation is
/// followed only as far as its first `**`, which could lead anywhere.
fn negation_parents<'a>(root: &Path, dirs: impl Iterator<Item = &'a str>) -> Option<GlobSet> {
    let mut parents = GlobSetBuilder::new();
    let mut any = false;
    for dir in dirs {
        let Ok(content) = read_to_string(root.join(dir).join(NXIGNORE)) else {
            continue;
        };
        let base: Vec<String> = dir
            .split('/')
            .filter(|part| !part.is_empty())
            .map(globset::escape)
            .collect();
        for negated in content.lines().filter_map(|line| line.strip_prefix('!')) {
            let segments: Vec<&str> = negated.trim_end().trim_matches('/').split('/').collect();
            let above = &segments[..segments.len() - 1];
            let above = above.iter().take_while(|segment| **segment != "**");
            let above: Vec<&str> = above.copied().collect();
            if above.is_empty() {
                continue;
            }
            let path: Vec<&str> = base.iter().map(String::as_str).chain(above).collect();
            for depth in 1..=path.len() {
                if let Ok(glob) = GlobBuilder::new(&path[..depth].join("/"))
                    .literal_separator(true)
                    .backslash_escape(true)
                    .build()
                {
                    parents.add(glob);
                    any = true;
                }
            }
        }
    }
    any.then(|| parents.build().ok()).flatten()
}

/// How a directory being visited relates to the ignore rules.
#[derive(Clone, Copy, PartialEq)]
enum Place {
    /// Not ignored, so the ignore crate's walk already covers its files.
    Walked,
    Ignored,
    /// Brought back from inside an ignored directory.
    Unignored,
}

struct Finder<'a> {
    root: &'a Path,
    parents: GlobSet,
    hardcoded: std::sync::Arc<NxGlobSet>,
}

impl Finder<'_> {
    fn visit(&self, dir: &Path, place: Place, rules: &mut Rules, found: &mut Unignored) {
        let Ok(entries) = read_dir(dir) else {
            return;
        };
        let depth = rules.enter(dir);
        if place != Place::Walked
            && let Ok(relative) = dir.strip_prefix(self.root)
        {
            let applied = IGNORE_FILE_NAMES
                .iter()
                .filter(|name| dir.join(name).is_file())
                .map(|name| relative.join(name));
            found.ignore_files.extend(applied);
        }
        for entry in entries.flatten() {
            self.visit_entry(&entry, place, rules, found);
        }
        rules.leave(depth);
    }

    fn visit_entry(
        &self,
        entry: &DirEntry,
        parent: Place,
        rules: &mut Rules,
        found: &mut Unignored,
    ) {
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            return;
        };
        let Ok(relative) = path.strip_prefix(self.root) else {
            return;
        };
        if self.hardcoded.is_match(&path) {
            return;
        }
        let is_dir = file_type.is_dir();
        let place = match (rules.verdict(&path, is_dir), parent) {
            (Verdict::NxIgnored, _) => return,
            (Verdict::GitIgnored, _) => Place::Ignored,
            (Verdict::NxUnignored, Place::Ignored) => Place::Unignored,
            (Verdict::NxUnignored | Verdict::None, _) => parent,
        };
        if is_dir {
            if place == Place::Unignored || self.parents.is_match(relative) {
                self.visit(&path, place, rules, found);
            }
        } else if place == Place::Unignored
            && is_hashable_file(&file_type)
            && let Ok(metadata) = entry.metadata()
        {
            found.files.push(NxFile {
                full_path: String::from(path.to_string_lossy()),
                normalized_path: relative.to_normalized_string(),
                mod_time: get_mod_time(&metadata),
                metadata_key: get_metadata_key(&metadata),
            });
        }
    }
}

enum Verdict {
    NxIgnored,
    NxUnignored,
    GitIgnored,
    None,
}

/// The ignore files in effect for a directory, the deepest last.
struct Rules {
    nx: Vec<Gitignore>,
    git: Vec<Gitignore>,
}

impl Rules {
    /// The rules that reach `root` from outside its own ignore files.
    fn above(root: &Path) -> Self {
        let mut exclude = GitignoreBuilder::new(root);
        exclude.add(root.join(".git/info/exclude"));
        let mut rules = Rules {
            nx: vec![],
            git: vec![GitignoreBuilder::new(root).build_global().0],
        };
        rules.git.extend(exclude.build());
        match parent_gitignore_files(root) {
            Some(files) => rules
                .git
                .extend(files.iter().rev().map(|file| Gitignore::new(file).0)),
            None => {
                let mut above: Vec<&Path> = root.ancestors().skip(1).collect();
                above.reverse();
                for dir in above {
                    rules.enter(dir);
                }
            }
        }
        rules
    }

    /// Applies the ignore files of `dir`, and returns what `leave` needs to
    /// drop them again.
    fn enter(&mut self, dir: &Path) -> (usize, usize) {
        let depth = (self.nx.len(), self.git.len());
        for (name, rules) in [(NXIGNORE, &mut self.nx), (GITIGNORE, &mut self.git)] {
            let file = dir.join(name);
            if file.is_file() {
                rules.push(Gitignore::new(file).0);
            }
        }
        depth
    }

    fn leave(&mut self, (nx, git): (usize, usize)) {
        self.nx.truncate(nx);
        self.git.truncate(git);
    }

    /// What the rules say of `path` itself, whatever they say of its parents.
    /// Any `.nxignore` outranks every `.gitignore`, as in the ignore crate.
    fn verdict(&self, path: &Path, is_dir: bool) -> Verdict {
        let last_match = |rules: &[Gitignore]| {
            rules
                .iter()
                .rev()
                .map(|rule| rule.matched(path, is_dir).map(|_| ()))
                .find(|found| !found.is_none())
                .unwrap_or(Match::None)
        };
        match last_match(&self.nx) {
            Match::Ignore(()) => Verdict::NxIgnored,
            Match::Whitelist(()) => Verdict::NxUnignored,
            Match::None => match last_match(&self.git) {
                Match::Ignore(()) => Verdict::GitIgnored,
                _ => Verdict::None,
            },
        }
    }
}
