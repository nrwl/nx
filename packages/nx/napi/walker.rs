use crate::native::walker::HARDCODED_IGNORE_PATTERNS;

/// The same list, for JavaScript callers that walk a tree rather than the
/// filesystem - `visitNotIgnoredFiles` - so both sides apply one baseline
/// instead of maintaining a second copy that drifts.
///
/// The patterns are gitignore-shaped, so they read the same to the `ignore`
/// crate here and the `ignore` npm package there.
#[napi]
pub fn get_hardcoded_ignore_patterns() -> Vec<String> {
    HARDCODED_IGNORE_PATTERNS
        .iter()
        .map(|pattern| pattern.to_string())
        .collect()
}
