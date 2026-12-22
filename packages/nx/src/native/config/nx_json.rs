use indexmap::IndexMap;
use serde::de::{Error as _, Unexpected};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use super::project::{InputEntry, TargetConfiguration};
use crate::native::ipc::value::DaemonValue;

/// A boolean literal type such as `true` or `false` in TS.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct BoolLiteral<const V: bool>;

pub type True = BoolLiteral<true>;
pub type False = BoolLiteral<false>;

impl<const V: bool> Serialize for BoolLiteral<V> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_bool(V)
    }
}

impl<'de, const V: bool> Deserialize<'de> for BoolLiteral<V> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = bool::deserialize(deserializer)?;
        if value == V {
            Ok(BoolLiteral)
        } else {
            Err(D::Error::invalid_value(
                Unexpected::Bool(value),
                &if V { "true" } else { "false" },
            ))
        }
    }
}

/// `string | string[]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum StringOrStrings {
    String(String),
    Strings(Vec<String>),
}

/// `string | number`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum StringOrNumber {
    Number(f64),
    String(String),
}

/// `boolean | T`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum BooleanOr<T> {
    Bool(bool),
    Value(T),
}

/// `true | T`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TrueOr<T> {
    True(True),
    Value(T),
}

/// `string | false`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum StringOrFalse {
    False(False),
    String(String),
}

/// The `'*'` literal in `ImplicitDependencyEntry` in config/nx-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AllProjects {
    #[serde(rename = "*")]
    All,
}

/// `ImplicitDependencyEntry` in config/nx-json.ts.
pub type ImplicitDependencyEntry = IndexMap<String, ImplicitDependencyValue>;

/// `ImplicitJsonSubsetDependency` in config/nx-json.ts.
pub type ImplicitJsonSubsetDependency = IndexMap<String, ImplicitDependencyValue>;

/// `T | ImplicitJsonSubsetDependency<T>` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ImplicitDependencyValue {
    All(AllProjects),
    Projects(Vec<String>),
    Subset(ImplicitJsonSubsetDependency),
}

/// `NxAffectedConfig` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxAffectedConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_base: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `TargetDefaultFilter` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetDefaultFilter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projects: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executor: Option<String>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `TargetDefaultArrayEntry` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetDefaultArrayEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filter: Option<TargetDefaultFilter>,
    #[serde(flatten)]
    pub config: TargetConfiguration,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `TargetDefaultValue` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TargetDefaultValue {
    Entries(Vec<TargetDefaultArrayEntry>),
    Config(Box<TargetConfiguration>),
}

/// `TargetDefaults` in config/nx-json.ts.
pub type TargetDefaults = IndexMap<String, TargetDefaultValue>;

/// `NxInstallationConfiguration` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxInstallationConfiguration {
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugins: Option<IndexMap<String, String>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `ManifestRootToUpdate` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum ManifestRootToUpdate {
    Path(String),
    Config {
        path: String,
        preserve_local_dependency_protocols: bool,
    },
}

/// `NxReleaseDockerConfiguration` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseDockerConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_version_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skip_version_actions: Option<BooleanOr<Vec<String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_schemes: Option<IndexMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_url: Option<String>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxReleaseVersionConfiguration['specifierSource']` in config/nx-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SpecifierSource {
    #[serde(rename = "prompt")]
    Prompt,
    #[serde(rename = "conventional-commits")]
    ConventionalCommits,
    #[serde(rename = "version-plans")]
    VersionPlans,
}

/// `NxReleaseVersionConfiguration['currentVersionResolver']` in config/nx-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CurrentVersionResolver {
    #[serde(rename = "registry")]
    Registry,
    #[serde(rename = "disk")]
    Disk,
    #[serde(rename = "git-tag")]
    GitTag,
    #[serde(rename = "none")]
    None,
}

/// `NxReleaseVersionConfiguration['fallbackCurrentVersionResolver']` in config/nx-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FallbackCurrentVersionResolver {
    #[serde(rename = "disk")]
    Disk,
}

/// `validReleaseVersionPrefixes` in command-line/release/utils/release-graph.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum VersionPrefix {
    #[serde(rename = "auto")]
    Auto,
    #[serde(rename = "")]
    Exact,
    #[serde(rename = "~")]
    Tilde,
    #[serde(rename = "^")]
    Caret,
    #[serde(rename = "=")]
    Equals,
}

/// `NxReleaseVersionConfiguration['updateDependents']` in config/nx-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum UpdateDependents {
    #[serde(rename = "auto")]
    Auto,
    #[serde(rename = "always")]
    Always,
    #[serde(rename = "never")]
    Never,
}

/// Dependency field names in `preserveMatchingDependencyRanges` in config/nx-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DependencyType {
    #[serde(rename = "dependencies")]
    Dependencies,
    #[serde(rename = "devDependencies")]
    DevDependencies,
    #[serde(rename = "peerDependencies")]
    PeerDependencies,
    #[serde(rename = "optionalDependencies")]
    OptionalDependencies,
}

/// `NxReleaseVersionConfiguration` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseVersionConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conventional_commits: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_version_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub specifier_source: Option<SpecifierSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manifest_roots_to_update: Option<Vec<ManifestRootToUpdate>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_version_resolver: Option<CurrentVersionResolver>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_version_resolver_metadata: Option<IndexMap<String, DaemonValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_current_version_resolver: Option<FallbackCurrentVersionResolver>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_release: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_prefix: Option<VersionPrefix>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delete_version_plans: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_dependents: Option<UpdateDependents>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_unchanged_projects: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_actions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_actions_options: Option<IndexMap<String, DaemonValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preserve_local_dependency_protocols: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preserve_matching_dependency_ranges: Option<BooleanOr<Vec<DependencyType>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adjust_semver_bumps_for_zero_major_version: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub apply_preid_to_dependents: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `createRelease` providers named by string in config/nx-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CreateReleaseProvider {
    #[serde(rename = "github")]
    Github,
    #[serde(rename = "gitlab")]
    Gitlab,
}

/// `createRelease` providers configured by object in config/nx-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CreateReleaseServerProvider {
    #[serde(rename = "github-enterprise-server")]
    GithubEnterpriseServer,
    #[serde(rename = "gitlab")]
    Gitlab,
}

/// `NxReleaseChangelogConfiguration['createRelease']` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum CreateRelease {
    False(False),
    Provider(CreateReleaseProvider),
    Server {
        provider: CreateReleaseServerProvider,
        hostname: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        api_base_url: Option<String>,
    },
}

/// `NxReleaseChangelogConfiguration` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseChangelogConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub create_release: Option<CreateRelease>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_when_no_changes: Option<StringOrFalse>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<StringOrFalse>,
    /// A path; the `typeof ChangelogRenderer` form exists only in the programmatic API.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub renderer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub render_options: Option<IndexMap<String, DaemonValue>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxReleaseGitConfiguration` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseGitConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_args: Option<StringOrStrings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage_changes: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_args: Option<StringOrStrings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push_args: Option<StringOrStrings>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `semverBump` of a conventional commit type in config/nx-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SemverBump {
    #[serde(rename = "patch")]
    Patch,
    #[serde(rename = "minor")]
    Minor,
    #[serde(rename = "major")]
    Major,
    #[serde(rename = "none")]
    None,
}

/// Object form of a conventional commit type's `changelog` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConventionalCommitChangelog {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// Object form of a conventional commit `types` value in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConventionalCommitType {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semver_bump: Option<SemverBump>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changelog: Option<BooleanOr<ConventionalCommitChangelog>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxReleaseConventionalCommitsConfiguration` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseConventionalCommitsConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_commit_scope: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub types: Option<IndexMap<String, BooleanOr<ConventionalCommitType>>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxReleaseVersionPlansConfiguration` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseVersionPlansConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ignore_patterns_for_plan_check: Option<Vec<String>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `projectsRelationship` in config/nx-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ProjectsRelationship {
    #[serde(rename = "fixed")]
    Fixed,
    #[serde(rename = "independent")]
    Independent,
}

/// The `'both'` literal of `releaseTag.preferDockerVersion` in config/nx-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PreferDockerVersionBoth {
    #[serde(rename = "both")]
    Both,
}

/// `releaseTag` of `NxReleaseConfiguration` and its groups in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseTagConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_all_branches_when: Option<BooleanOr<Vec<String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub require_semver: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefer_docker_version: Option<BooleanOr<PreferDockerVersionBoth>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strict_preid: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// Group `docker` object of `NxReleaseConfiguration['groups']` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseGroupDockerConfiguration {
    #[serde(flatten)]
    pub docker: NxReleaseDockerConfiguration,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_pre_version_command: Option<String>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// Group `version` of `NxReleaseConfiguration['groups']` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseGroupVersionConfiguration {
    #[serde(flatten)]
    pub version: NxReleaseVersionConfiguration,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_pre_version_command: Option<String>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// A value of `NxReleaseConfiguration['groups']` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseGroup {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projects_relationship: Option<ProjectsRelationship>,
    pub projects: StringOrStrings,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docker: Option<TrueOr<NxReleaseGroupDockerConfiguration>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<NxReleaseGroupVersionConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changelog: Option<BooleanOr<NxReleaseChangelogConfiguration>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_tag: Option<NxReleaseTagConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_plans: Option<BooleanOr<NxReleaseVersionPlansConfiguration>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxReleaseConfiguration['changelog']` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseChangelogSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git: Option<NxReleaseGitConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_changelog: Option<BooleanOr<NxReleaseChangelogConfiguration>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_changelogs: Option<BooleanOr<NxReleaseChangelogConfiguration>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub automatic_from_ref: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `version.releaseBoundaryCheck` in config/nx-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReleaseBoundaryCheck {
    #[serde(rename = "off")]
    Off,
    #[serde(rename = "warn")]
    Warn,
    #[serde(rename = "error")]
    Error,
}

/// `NxReleaseConfiguration['version']` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseRootVersionConfiguration {
    #[serde(flatten)]
    pub version: NxReleaseVersionConfiguration,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git: Option<NxReleaseGitConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_boundary_check: Option<ReleaseBoundaryCheck>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxReleaseConfiguration` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projects: Option<StringOrStrings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docker: Option<TrueOr<NxReleaseDockerConfiguration>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub groups: Option<IndexMap<String, NxReleaseGroup>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projects_relationship: Option<ProjectsRelationship>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changelog: Option<NxReleaseChangelogSettings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<NxReleaseRootVersionConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_tag: Option<NxReleaseTagConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git: Option<NxReleaseGitConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conventional_commits: Option<NxReleaseConventionalCommitsConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_plans: Option<BooleanOr<NxReleaseVersionPlansConfiguration>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// A `projects` entry of a conformance rule in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ConformanceProjectMatcher {
    Matcher(String),
    Explained {
        matcher: String,
        explanation: String,
    },
}

/// A conformance rule's `status` in config/nx-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ConformanceRuleStatus {
    #[serde(rename = "enforced")]
    Enforced,
    #[serde(rename = "evaluated")]
    Evaluated,
    #[serde(rename = "disabled")]
    Disabled,
}

/// An entry of `NxConformanceConfiguration['rules']` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxConformanceRule {
    pub rule: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<IndexMap<String, DaemonValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projects: Option<Vec<ConformanceProjectMatcher>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub explanation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<ConformanceRuleStatus>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxConformanceConfiguration` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxConformanceConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_path: Option<StringOrFalse>,
    pub rules: Vec<NxConformanceRule>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxOwnersPatternBase['owners']` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum NxOwners {
    False(False),
    Owners(Vec<String>),
}

/// `NxOwnersPatternTarget` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum NxOwnersPatternTarget {
    ProjectFiles {
        projects: Vec<String>,
        files: Vec<String>,
    },
    Projects {
        projects: Vec<String>,
    },
    Files {
        files: Vec<String>,
    },
}

/// `NxOwnersPattern` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxOwnersPattern {
    pub owners: NxOwners,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub apply_prefix: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    #[serde(flatten)]
    pub target: NxOwnersPatternTarget,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxOwnersSectionPattern` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxOwnersSectionPattern {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owners: Option<NxOwners>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub apply_prefix: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    #[serde(flatten)]
    pub target: NxOwnersPatternTarget,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// An entry of `NxOwnersConfiguration['sections']` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxOwnersSection {
    pub name: String,
    pub patterns: Vec<NxOwnersSectionPattern>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_owners: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number_of_required_approvals: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optional: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxOwnersConfiguration['format']` in config/nx-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum NxOwnersFormat {
    #[serde(rename = "github")]
    Github,
    #[serde(rename = "gitlab")]
    Gitlab,
    #[serde(rename = "bitbucket")]
    Bitbucket,
}

/// `NxOwnersConfiguration` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxOwnersConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<NxOwnersFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub patterns: Option<Vec<NxOwnersPattern>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sections: Option<Vec<NxOwnersSection>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxSyncConfiguration` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxSyncConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_generators: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generator_options: Option<IndexMap<String, IndexMap<String, DaemonValue>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub apply_changes: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabled_task_sync_generators: Option<Vec<String>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `MigrateInclude` in command-line/migrate/command-object.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum MigrateInclude {
    #[serde(rename = "required")]
    Required,
    #[serde(rename = "optional")]
    Optional,
    #[serde(rename = "all")]
    All,
}

/// `MultiMajorMode` in command-line/migrate/command-object.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum MultiMajorMode {
    #[serde(rename = "direct")]
    Direct,
    #[serde(rename = "gradual")]
    Gradual,
}

/// `AgentId` in command-line/migrate/agentic/cli-args.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AgentId {
    #[serde(rename = "claude-code")]
    ClaudeCode,
    #[serde(rename = "codex")]
    Codex,
    #[serde(rename = "opencode")]
    Opencode,
    #[serde(rename = "copilot")]
    Copilot,
    #[serde(rename = "antigravity")]
    Antigravity,
    #[serde(rename = "grok")]
    Grok,
}

/// `NxMigrateConfiguration` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxMigrateConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub create_commits: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_prefix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include: Option<MigrateInclude>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multi_major_mode: Option<MultiMajorMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_registry_resolution: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agentic: Option<BooleanOr<AgentId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub validate: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub final_validation: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxJsonConfiguration['workspaceLayout']` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxWorkspaceLayout {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub libs_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub apps_dir: Option<String>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// A value of `NxJsonConfiguration['tasksRunnerOptions']` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TasksRunnerConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<DaemonValue>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `PackageManager` in utils/package-manager.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PackageManager {
    #[serde(rename = "yarn")]
    Yarn,
    #[serde(rename = "pnpm")]
    Pnpm,
    #[serde(rename = "npm")]
    Npm,
    #[serde(rename = "bun")]
    Bun,
}

/// `NxJsonConfiguration['cli']` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxCliConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_manager: Option<PackageManager>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_project_name: Option<String>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxJsonConfiguration['tui']` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxTuiConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_exit: Option<BooleanOr<f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suppress_hints: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `ExpandedPluginConfiguration` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpandedPluginConfiguration {
    pub plugin: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<DaemonValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude: Option<Vec<String>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `PluginConfiguration` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PluginConfiguration {
    Name(String),
    Expanded(ExpandedPluginConfiguration),
}

/// `NxJsonConfiguration` in config/nx-json.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxJsonConfiguration {
    #[serde(rename = "$schema", default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extends: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub implicit_dependencies: Option<ImplicitDependencyEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub named_inputs: Option<IndexMap<String, Vec<InputEntry>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_defaults: Option<TargetDefaults>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub affected: Option<NxAffectedConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_base: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_layout: Option<NxWorkspaceLayout>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tasks_runner_options: Option<IndexMap<String, TasksRunnerConfiguration>>,
    /// Typed per collection in TS but never checked, so any value passes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generators: Option<IndexMap<String, DaemonValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<NxCliConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugins: Option<Vec<PluginConfiguration>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugins_config: Option<IndexMap<String, IndexMap<String, DaemonValue>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installation: Option<NxInstallationConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release: Option<NxReleaseConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nx_cloud_access_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nx_cloud_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nx_cloud_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nx_cloud_encryption_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parallel: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_directory: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_daemon_process: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_inference_plugins: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub never_connect_to_cloud: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub analytics: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync: Option<NxSyncConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub migrate: Option<NxMigrateConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conformance: Option<NxConformanceConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owners: Option<BooleanOr<NxOwnersConfiguration>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_cache_size: Option<StringOrNumber>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tui: Option<NxTuiConfiguration>,
    /// Keys nx.json files carry that the TS type does not declare.
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn round_trip(json: Value) -> NxJsonConfiguration {
        let parsed: NxJsonConfiguration = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), json);
        parsed
    }

    #[test]
    fn reads_a_cache_size_of_either_type() {
        round_trip(json!({ "maxCacheSize": "10GB" }));
        round_trip(json!({ "maxCacheSize": 0.0 }));
    }

    #[test]
    fn passes_through_generator_defaults_of_any_shape() {
        round_trip(json!({
            "generators": {
                "@nx/react:component": "components",
                "environments": ["dev", "prod"],
                "tier": 1,
                "enabled": true,
                "@nx/react": { "library": { "style": "scss" } },
            },
        }));
    }

    #[test]
    fn round_trips_a_full_nx_json() {
        let parsed = round_trip(json!({
            "$schema": "./node_modules/nx/schemas/nx-schema.json",
            "defaultBase": "main",
            "parallel": 3.0,
            "namedInputs": {
                "default": ["{projectRoot}/**/*", "sharedGlobals"],
                "production": [
                    "default",
                    "!{projectRoot}/**/*.spec.ts",
                    { "externalDependencies": ["typescript"] },
                    { "input": "production", "projects": ["lib-a"] },
                    { "fileset": "{workspaceRoot}/x.json", "dependencies": true },
                    { "env": "CI" },
                    { "json": "{projectRoot}/package.json", "fields": ["version"] }
                ]
            },
            "targetDefaults": {
                "build": {
                    "dependsOn": ["^build"],
                    "cache": true,
                    "options": { "sourceMap": true, "custom": { "nested": [1, 2] } }
                },
                "test": [
                    { "cache": true },
                    { "filter": { "plugin": "@nx/vite" }, "inputs": ["default"] }
                ]
            },
            "plugins": [
                "@nx/js",
                {
                    "plugin": "@nx/jest/plugin",
                    "options": { "targetName": "test" },
                    "exclude": ["e2e/**"]
                }
            ],
            "release": {
                "projects": ["packages/*"],
                "docker": true,
                "groups": {
                    "core": {
                        "projects": "packages/core-*",
                        "projectsRelationship": "independent",
                        "version": {
                            "groupPreVersionCommand": "nx build",
                            "specifierSource": "conventional-commits"
                        },
                        "changelog": false
                    }
                },
                "version": {
                    "preVersionCommand": "nx run-many -t build",
                    "currentVersionResolver": "git-tag",
                    "versionPrefix": "",
                    "manifestRootsToUpdate": [
                        "dist/{projectRoot}",
                        { "path": "{projectRoot}", "preserveLocalDependencyProtocols": true }
                    ],
                    "preserveMatchingDependencyRanges": ["peerDependencies"],
                    "git": { "commitArgs": "--no-verify" },
                    "releaseBoundaryCheck": "warn"
                },
                "changelog": {
                    "workspaceChangelog": {
                        "createRelease": {
                            "provider": "github-enterprise-server",
                            "hostname": "ghe.example.com"
                        },
                        "file": false
                    },
                    "projectChangelogs": true
                },
                "releaseTag": {
                    "pattern": "v{version}",
                    "checkAllBranchesWhen": ["main"],
                    "preferDockerVersion": "both"
                },
                "conventionalCommits": {
                    "types": {
                        "docs": false,
                        "feat": { "semverBump": "minor", "changelog": { "title": "Features" } }
                    }
                },
                "versionPlans": { "ignorePatternsForPlanCheck": ["**/*.md"] }
            },
            "sync": {
                "globalGenerators": ["@nx/js:typescript-sync"],
                "generatorOptions": { "@nx/js:typescript-sync": { "verbose": true } },
                "applyChanges": true
            },
            "tui": { "enabled": true, "autoExit": 5.0 },
            "migrate": { "agentic": "claude-code", "include": "required" },
            "owners": {
                "patterns": [
                    { "owners": false, "files": ["**/*.lock"] },
                    { "owners": ["@org/team"], "projects": ["app"], "files": ["src/**"] }
                ]
            },
            "conformance": {
                "outputPath": false,
                "rules": [{
                    "rule": "@nx/conformance/enforce-project-boundaries",
                    "projects": ["*", { "matcher": "legacy", "explanation": "tbd" }]
                }]
            },
            "implicitDependencies": {
                "package.json": { "dependencies": "*", "devDependencies": ["app"] }
            },
            "tasksRunnerOptions": {
                "default": {
                    "runner": "nx/tasks-runners/default",
                    "options": { "cacheableOperations": ["build"] }
                }
            },
            "generators": { "@nx/react": { "library": { "style": "scss" } } },
            "cli": { "packageManager": "pnpm" }
        }));

        let plugins = parsed.plugins.unwrap();
        assert!(matches!(&plugins[0], PluginConfiguration::Name(name) if name == "@nx/js"));
        let PluginConfiguration::Expanded(jest) = &plugins[1] else {
            panic!("expected the expanded plugin form");
        };
        assert_eq!(
            jest.options
                .as_ref()
                .unwrap()
                .get("targetName")
                .unwrap()
                .as_str(),
            Some("test")
        );

        let target_defaults = parsed.target_defaults.unwrap();
        let TargetDefaultValue::Config(build) = &target_defaults["build"] else {
            panic!("expected the object form");
        };
        assert!(build.options.as_ref().unwrap().get("custom").is_some());
        let TargetDefaultValue::Entries(test) = &target_defaults["test"] else {
            panic!("expected the array form");
        };
        assert_eq!(
            test[1].filter.as_ref().unwrap().plugin.as_deref(),
            Some("@nx/vite")
        );

        let release = parsed.release.unwrap();
        assert_eq!(release.docker, Some(TrueOr::True(BoolLiteral)));
        assert_eq!(
            release.version.unwrap().version.version_prefix,
            Some(VersionPrefix::Exact)
        );
    }

    #[test]
    fn literal_booleans_reject_the_other_value() {
        assert!(serde_json::from_value::<True>(json!(false)).is_err());
        assert!(serde_json::from_value::<False>(json!(true)).is_err());
        assert!(
            serde_json::from_value::<NxReleaseConfiguration>(json!({ "docker": false })).is_err()
        );
    }
}
