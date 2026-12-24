use std::env;

/// `isCI()` from `utils/is-ci.ts`
pub fn is_ci() -> bool {
    is_ci_with(|name| env::var(name).ok())
}

fn is_ci_with(var: impl Fn(&str) -> Option<String>) -> bool {
    let ci = var("CI");
    if ci.as_deref() == Some("false") {
        return false;
    }
    let set = |name: &str| var(name).is_some_and(|v| !v.is_empty());
    let is_true = |name: &str| var(name).as_deref() == Some("true");
    set("CI")
        || [
            "TF_BUILD",
            "GITHUB_ACTIONS",
            "BUILDKITE",
            "CIRCLECI",
            "CIRRUS_CI",
            "TRAVIS",
        ]
        .into_iter()
        .any(is_true)
        || [
            "bamboo.buildKey",
            "bamboo_buildKey",
            "CODEBUILD_BUILD_ID",
            "GITLAB_CI",
            "HEROKU_TEST_RUN_ID",
            "BUILD_ID",
            "BUILD_NUMBER",
            "BUILD_BUILDID",
            "TEAMCITY_VERSION",
            "JENKINS_URL",
            "HUDSON_URL",
        ]
        .into_iter()
        .any(set)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ci(vars: &[(&str, &str)]) -> bool {
        is_ci_with(|name| {
            vars.iter()
                .find(|(n, _)| *n == name)
                .map(|(_, v)| v.to_string())
        })
    }

    #[test]
    fn reads_the_env_as_is_ci_does() {
        assert!(!ci(&[]));
        assert!(ci(&[("CI", "1")]));
        assert!(!ci(&[("CI", "")]));
        assert!(!ci(&[("CI", "false"), ("GITHUB_ACTIONS", "true")]));
        assert!(ci(&[("GITHUB_ACTIONS", "true")]));
        assert!(!ci(&[("GITHUB_ACTIONS", "1")]));
        assert!(!ci(&[("GITLAB_CI", "")]));
        assert!(ci(&[("JENKINS_URL", "http://jenkins")]));
        assert!(ci(&[("BUILD_NUMBER", "7")]));
    }
}
