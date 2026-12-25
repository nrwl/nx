//! The ignore crate never enters an ignored directory, so a `.nxignore`
//! negation below one, such as `!dist/keep` under a gitignored `dist`, has no
//! effect on its walk. This finds the files such negations bring back, and
//! holds the rules the watcher shares to admit the same ones.

use std::collections::HashSet;
use std::fs::{DirEntry, read_dir, read_to_string};
use std::path::{Component, Path, PathBuf};

use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use ignore::Match;
use ignore::gitignore::{Gitignore, GitignoreBuilder};

use super::{
    HARDCODED_IGNORE_PATTERNS, IGNORE_FILE_NAMES, NxFile, build_glob_set, ignore_files_in,
    is_hashable_file,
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
    /// The ignore files of the directories brought back, relative to the root.
    pub(super) ignore_files: Vec<PathBuf>,
}

/// The files under `root` that a `.nxignore` negation brings back from inside
/// a gitignored directory. `walked` is what the ignore crate's walk found, and
/// `applied` the ignore files of the directories it entered.
pub(super) fn find_unignored(root: &Path, walked: &[NxFile], applied: &[PathBuf]) -> Unignored {
    let mut found = Unignored::default();
    let nested = applied
        .iter()
        .filter(|file| file.ends_with(NXIGNORE))
        .filter_map(|file| file.parent())
        .filter(|dir| !dir.as_os_str().is_empty());
    let Some(parents) = negation_parents(root, std::iter::once(Path::new("")).chain(nested)) else {
        return found;
    };
    let mut rules = Rules::above(root);
    rules.parents.push(parents);
    let finder = Finder {
        root,
        hardcoded: build_glob_set(HARDCODED_IGNORE_PATTERNS)
            .expect("These static ignores always build"),
    };
    finder.visit(root, Place::Walked, &mut rules, &mut found);
    if !found.files.is_empty() {
        // `create_walker` anchors a `.gitignore` above `root` at the working
        // directory, so its walk can list files from a directory ignored here.
        let walked: HashSet<&str> = walked.iter().map(|f| f.normalized_path.as_str()).collect();
        found
            .files
            .retain(|file| !walked.contains(file.normalized_path.as_str()));
    }
    found
}

/// Matches the directories above each path negated by the `.nxignore` of one
/// of `dirs`, relative to `root`. `None` when no negation names a parent
/// directory. A negation is followed only as far as its first `**`, which
/// could lead anywhere.
pub(crate) fn negation_parents<'a>(
    root: &Path,
    dirs: impl Iterator<Item = &'a Path>,
) -> Option<GlobSet> {
    let mut parents = GlobSetBuilder::new();
    let mut any = false;
    for dir in dirs {
        let Ok(content) = read_to_string(root.join(dir).join(NXIGNORE)) else {
            continue;
        };
        let base: Vec<String> = dir
            .components()
            .filter_map(|part| match part {
                Component::Normal(name) => Some(globset::escape(&name.to_string_lossy())),
                _ => None,
            })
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

/// How a path relates to the ignore rules.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Place {
    /// Not ignored, so the ignore crate's walk already covers its files.
    Walked,
    Ignored,
    /// Brought back from inside an ignored directory.
    Unignored,
}

impl Place {
    /// The place of an entry in a directory at this place. `None` when
    /// `.nxignore` ignores it, which nothing below it can undo.
    pub(crate) fn of_child(self, verdict: Verdict) -> Option<Place> {
        match (verdict, self) {
            (Verdict::NxIgnored, _) => None,
            (Verdict::GitIgnored, _) => Some(Place::Ignored),
            (Verdict::NxUnignored, Place::Ignored) => Some(Place::Unignored),
            (Verdict::NxUnignored | Verdict::None, _) => Some(self),
        }
    }
}

struct Finder<'a> {
    root: &'a Path,
    hardcoded: std::sync::Arc<NxGlobSet>,
}

impl Finder<'_> {
    fn visit(&self, dir: &Path, place: Place, rules: &mut Rules, found: &mut Unignored) {
        let Ok(entries) = read_dir(dir) else {
            return;
        };
        let depth = rules.depth();
        // As in git, the ignore files inside an ignored directory don't count.
        if place != Place::Ignored {
            rules.enter(dir);
        }
        if place == Place::Unignored
            && let Ok(relative) = dir.strip_prefix(self.root)
        {
            found.ignore_files.extend(ignore_files_in(dir, relative));
            rules
                .parents
                .extend(negation_parents(self.root, std::iter::once(relative)));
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
        let Some(place) = parent.of_child(rules.verdict(&path, is_dir)) else {
            return;
        };
        if is_dir {
            if place == Place::Unignored || rules.leads_to_negation(relative) {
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

pub(crate) enum Verdict {
    NxIgnored,
    NxUnignored,
    GitIgnored,
    None,
}

/// What `rules`, the highest-ranked first, say of `path` itself, whatever they
/// say of its parents. The flag marks a rule that comes from a `.nxignore`.
pub(crate) fn verdict<'a>(
    rules: impl Iterator<Item = (bool, &'a Gitignore)>,
    path: &Path,
    is_dir: bool,
) -> Verdict {
    for (is_nx, rule) in rules {
        return match (rule.matched(path, is_dir), is_nx) {
            (Match::None, _) => continue,
            (Match::Ignore(_), true) => Verdict::NxIgnored,
            (Match::Whitelist(_), true) => Verdict::NxUnignored,
            (Match::Ignore(_), false) => Verdict::GitIgnored,
            (Match::Whitelist(_), false) => Verdict::None,
        };
    }
    Verdict::None
}

/// The ignore files in effect for a directory, the deepest last.
struct Rules {
    /// The directories above the paths that the `.nxignore` files negate.
    parents: Vec<GlobSet>,
    nx: Vec<Gitignore>,
    git: Vec<Gitignore>,
}

impl Rules {
    /// The rules that reach `root` from outside its own ignore files.
    fn above(root: &Path) -> Self {
        let mut exclude = GitignoreBuilder::new(root);
        exclude.add(root.join(".git/info/exclude"));
        let mut rules = Rules {
            parents: vec![],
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

    fn enter(&mut self, dir: &Path) {
        for (name, rules) in [(NXIGNORE, &mut self.nx), (GITIGNORE, &mut self.git)] {
            let file = dir.join(name);
            if file.is_file() {
                rules.push(Gitignore::new(file).0);
            }
        }
    }

    fn depth(&self) -> [usize; 3] {
        [self.parents.len(), self.nx.len(), self.git.len()]
    }

    /// Drops what was added since `depth` was taken.
    fn leave(&mut self, [parents, nx, git]: [usize; 3]) {
        self.parents.truncate(parents);
        self.nx.truncate(nx);
        self.git.truncate(git);
    }

    fn leads_to_negation(&self, relative: &Path) -> bool {
        self.parents.iter().any(|set| set.is_match(relative))
    }

    /// Any `.nxignore` outranks every `.gitignore`, as in the ignore crate.
    fn verdict(&self, path: &Path, is_dir: bool) -> Verdict {
        let nx = self.nx.iter().rev().map(|rule| (true, rule));
        let git = self.git.iter().rev().map(|rule| (false, rule));
        verdict(nx.chain(git), path, is_dir)
    }
}
