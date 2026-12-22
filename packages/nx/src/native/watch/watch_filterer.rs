use globset::GlobSet;
use ignore::Match;
use ignore::gitignore::{Gitignore, GitignoreBuilder, gitconfig_excludes_path};
use notify::EventKind;
use notify::event::{CreateKind, ModifyKind, RemoveKind};
use std::path::PathBuf;
use tracing::trace;

use crate::native::utils::Normalize;
use crate::native::walker::HARDCODED_IGNORE_PATTERNS;
use crate::native::walker::unignored::{Place, negation_parents, verdict};
use crate::native::watch::types::RawWatchEvent;

const NXIGNORE_RANK: u8 = 2;

#[derive(Debug)]
pub struct WatchFilterer {
    origin: PathBuf,
    /// Per-directory ignore matchers, first-match-wins at each path level.
    /// Each entry is (directory the matcher applies in, class rank, compiled matcher), sorted
    /// by rank then depth so the higher class wins at any depth and the deepest
    /// file wins within a class: .nxignore > .gitignore > .git-exclude/global.
    /// That is how the ignore crate resolves a path, so the watcher and
    /// `create_walker` agree. The root `.nxignore` is an ordinary entry at the
    /// .nxignore rank, so a nested one beats it.
    git_ignores: Vec<(PathBuf, u8, Gitignore)>,
    /// The directories above each path a `.nxignore` negates. The walk enters
    /// no other ignored directory.
    negation_parents: Option<GlobSet>,
    /// node_modules/.git/.nx/cache/.nx/workspace-data/.yarn/cache. A hard veto
    /// that no user .gitignore or .nxignore negation can beat, mirroring
    /// `create_walker`'s filter_entry so the watcher and the walk agree.
    hardcoded: Gitignore,
    /// nx's own watch-scoping globs (create_filter's `additional_globs`, e.g. the
    /// watch's `!.nx/workspace-data/.../server-process.json`). An
    /// internal opt-in, so it outranks even the hardcoded veto — the veto only
    /// stops USER ignore files un-ignoring hardcoded paths, not nx's own scoping.
    additional_globs: Option<Gitignore>,
}

impl WatchFilterer {
    /// Whether the policy admits `path` (absolute, under the origin) as a file
    /// or a directory, independent of any event.
    pub(crate) fn admits(&self, path: &std::path::Path, is_dir: bool) -> bool {
        self.filter_path(path, is_dir)
    }

    fn filter_path(&self, path: &std::path::Path, is_dir: bool) -> bool {
        let path = dunce::simplified(path);

        // A path outside the workspace is not subject to its ignore rules, and
        // the origin-rooted matchers panic on one (matched_path_or_any_parents
        // asserts the path is under the root). canonicalize_event_paths can
        // produce one on Linux by resolving a watched symlink out of the tree.
        // Reject it rather than admit it — admitting emits an out-of-workspace
        // path into the file map and nx watch, and still panics the transform's
        // Create branch when a root .nxignore is present.
        if !path.starts_with(&self.origin) {
            return false;
        }

        // nx's own watch globs are an internal opt-in and take precedence over
        // everything, the hardcoded veto included: the watch's
        // `!.nx/workspace-data/.../server-process.json` must punch through the
        // .nx/workspace-data veto, or the watch loses its prompt
        // shutdown signal (server.ts's 20ms poll still terminates the daemon).
        // The veto is only there to stop USER ignore files un-ignoring
        // hardcoded paths.
        if let Some(globs) = &self.additional_globs {
            match globs.matched_path_or_any_parents(path, is_dir) {
                Match::Whitelist(_) => return true,
                Match::Ignore(_) => return false,
                Match::None => {}
            }
        }

        // The brought-in USER ignore files decide keep/drop, then the hardcoded
        // patterns veto unconditionally — applied last so a .gitignore whitelist
        // (a zero-install `!.yarn/cache`) cannot un-ignore them, matching
        // create_walker's filter_entry.
        self.brought_in_allows(path, is_dir)
            && !matches!(
                self.hardcoded.matched_path_or_any_parents(path, is_dir),
                Match::Ignore(_)
            )
    }

    fn brought_in_allows(&self, path: &std::path::Path, is_dir: bool) -> bool {
        let Ok(relative) = path.strip_prefix(&self.origin) else {
            return false;
        };
        // Judged one level at a time from the root, as the walk goes.
        let mut place = Place::Walked;
        let mut current = self.origin.clone();
        let mut parts = relative.components().peekable();
        while let Some(part) = parts.next() {
            current.push(part);
            let is_last = parts.peek().is_none();
            // Each matcher only covers paths under the directory of its file.
            let rules = self
                .git_ignores
                .iter()
                .filter(|(dir, _, _)| current != *dir && current.starts_with(dir))
                .map(|(_, rank, rule)| (*rank == NXIGNORE_RANK, rule));
            let Some(next) = place.of_child(verdict(rules, &current, is_dir || !is_last)) else {
                trace!(?path, "ignored by .nxignore - blocked");
                return false;
            };
            place = next;
            if place == Place::Ignored && (is_last || !self.leads_to_negation(&current)) {
                trace!(?path, "ignore file match - blocked");
                return false;
            }
        }
        true
    }

    fn leads_to_negation(&self, dir: &std::path::Path) -> bool {
        self.negation_parents.as_ref().is_some_and(|parents| {
            dir.strip_prefix(&self.origin)
                .is_ok_and(|relative| parents.is_match(relative))
        })
    }

    /// Check whether a watch event should be passed through.
    pub(super) fn check_event(&self, event: &RawWatchEvent) -> bool {
        trace!(event = ?event.event, "checking if event is valid");

        // Check event kind — only allow file-relevant event types.
        match event.kind() {
            EventKind::Modify(ModifyKind::Name(_)) => {}
            EventKind::Modify(ModifyKind::Data(_)) => {}
            EventKind::Create(CreateKind::File) => {}
            EventKind::Remove(RemoveKind::File) => {}

            #[cfg(target_os = "linux")]
            EventKind::Create(CreateKind::Folder)
            | EventKind::Create(CreateKind::Any)
            | EventKind::Remove(RemoveKind::Any)
            | EventKind::Modify(ModifyKind::Any) => {}

            #[cfg(target_os = "macos")]
            EventKind::Create(CreateKind::Folder) | EventKind::Modify(ModifyKind::Metadata(_)) => {}

            #[cfg(windows)]
            EventKind::Modify(ModifyKind::Any)
            | EventKind::Create(CreateKind::Any)
            | EventKind::Remove(RemoveKind::Any) => {}

            other => {
                trace!(?other, "event kind rejected");
                return false;
            }
        }

        // Check each path against ignore rules. is_dir_at answers from the
        // event kind when it can, so a filtered event with a precise kind is
        // rejected without ever statting it.
        for (index, path) in event.event.paths.iter().enumerate() {
            // Reject paths ending with ~ (editor backup files)
            if path.display().to_string().ends_with('~') {
                trace!(?path, "path ends with ~ - rejected");
                return false;
            }

            if !self.filter_path(path, event.is_dir_at(index)) {
                return false;
            }
        }

        trace!(event = ?event.event, "event passed all checks");
        true
    }
}

/// `ignore_files` are absolute paths under `origin` plus any parent
/// `.gitignore`. `None` applies only the hardcoded ignores and `additional_globs`.
pub(crate) fn create_filter(
    origin: &str,
    additional_globs: &[String],
    ignore_files: Option<Vec<PathBuf>>,
) -> anyhow::Result<WatchFilterer> {
    // `origin` is expected canonical and in dunce form (no Windows `\\?\`
    // verbatim prefix): WatchPipeline::new canonicalizes it with
    // dunce::canonicalize and hands the same string here and to origin_path.
    // filter_path rejects any path not under origin and dunce::simplifies event
    // paths, so a `\\?\` origin would reject every event. The disallowed_methods
    // clippy lint keeps lib code on dunce, but `lint-native` runs clippy without
    // --all-targets, so cfg(test) is unlinted — tests must hold this by hand.
    trace!(
        ?additional_globs,
        ?ignore_files,
        "Using these ignore files for the watcher"
    );

    let mut git_ignores: Vec<(PathBuf, u8, Gitignore)> = Vec::new();

    // Per-directory matchers from every .gitignore and .nxignore, the root's
    // included. create_walker honours a nested `.nxignore`, and a file the
    // watcher admits but the rescan walk drops is reported deleted.
    if let Some(paths) = ignore_files {
        for path in paths {
            let rank = if path.ends_with(".nxignore") {
                NXIGNORE_RANK
            } else {
                1
            };
            let (gitignore, err) = Gitignore::new(&path);
            if let Some(err) = err {
                trace!(
                    ?err,
                    ?path,
                    "error parsing ignore file, using partial result"
                );
            }
            let dir = path.parent().unwrap_or(&path).to_path_buf();
            git_ignores.push((dir, rank, gitignore));
        }

        // `.git/info/exclude` and the global core.excludesFile: the canonical
        // homes for local, uncommittable exclusions (scratch, secrets). Both
        // are gitignore-format and apply workspace-wide, so they are rooted at
        // origin (not at their own parent dir, which would break the prefix
        // strip in Gitignore::matched) and take the lowest rank, below
        // any per-directory rule.
        let mut workspace_wide = GitignoreBuilder::new(origin);
        let git_exclude = PathBuf::from(origin)
            .join(".git")
            .join("info")
            .join("exclude");
        if git_exclude.is_file()
            && let Some(err) = workspace_wide.add(&git_exclude)
        {
            trace!(?err, ?git_exclude, "error parsing .git/info/exclude");
        }
        if let Some(global_excludes) = gitconfig_excludes_path()
            && global_excludes.is_file()
            && let Some(err) = workspace_wide.add(&global_excludes)
        {
            trace!(?err, ?global_excludes, "error parsing global gitignore");
        }
        git_ignores.push((PathBuf::from(origin), 0, workspace_wide.build()?));
    }

    // nx's own watch-scoping globs, kept OUT of git_ignores and the hardcoded
    // veto: they are an internal opt-in that must win. The watch passes
    // `!.nx/workspace-data/.../server-process.json` to punch through the
    // .nx/workspace-data hardcoded ignore so it keeps its prompt shutdown signal.
    let additional_globs = if additional_globs.is_empty() {
        None
    } else {
        let mut builder = GitignoreBuilder::new(origin);
        for glob in additional_globs {
            builder.add_line(None, glob)?;
        }
        Some(builder.build()?)
    };

    // Rank before depth, matching how the ignore crate combines classes: it
    // keeps the deepest match per class and then prefers the higher class, so a
    // nested .nxignore beats a .gitignore at ANY depth. Sorting depth first
    // would let a deeper .gitignore negation un-ignore it.
    git_ignores.sort_by(|(a, ra, _), (b, rb, _)| {
        let a_depth = a.components().count();
        let b_depth = b.components().count();
        rb.cmp(ra).then(b_depth.cmp(&a_depth))
    });

    // The hardcoded ignores are enforced unconditionally, independent of the
    // brought-in files, exactly as `create_walker`
    // applies them.
    let mut hardcoded_builder = GitignoreBuilder::new(origin);
    for pattern in HARDCODED_IGNORE_PATTERNS {
        hardcoded_builder.add_line(None, pattern)?;
    }
    let hardcoded = hardcoded_builder.build()?;

    let nxignore_dirs: Vec<String> = git_ignores
        .iter()
        .filter(|(_, rank, _)| *rank == NXIGNORE_RANK)
        .filter_map(|(dir, _, _)| dir.strip_prefix(origin).ok())
        .map(|dir| dir.to_normalized_string())
        .collect();

    Ok(WatchFilterer {
        origin: PathBuf::from(origin),
        negation_parents: negation_parents(
            std::path::Path::new(origin),
            nxignore_dirs.iter().map(String::as_str),
        ),
        git_ignores,
        hardcoded,
        additional_globs,
    })
}
