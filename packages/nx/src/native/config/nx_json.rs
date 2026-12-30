use indexmap::IndexMap;
use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize};
use serde_with::skip_serializing_none;

use super::project::{InputEntry, TargetConfiguration};
use super::tolerant::{FromAuthored, Object, TolerantObject, place_by_serde, tolerant_object};
use super::ts_types::{
    BooleanOr, False, MaybeAbsent, StringOrFalse, StringOrNumber, StringOrStrings, TrueOr,
};
use crate::native::ipc::serde_value::from_value;
use crate::native::ipc::value::DaemonValue;
use crate::native::project_graph::configuration::utils::{is_truthy, js_to_string};
use crate::native::project_graph::configuration::value::spread_entries;

/// The `'*'` literal in `ImplicitDependencyEntry` in config/nx-json.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AllProjectsGlob {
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
    All(AllProjectsGlob),
    Projects(Vec<String>),
    Subset(ImplicitJsonSubsetDependency),
}

/// `NxAffectedConfig` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxAffectedConfig {
    pub default_base: Option<String>,
    pub legacy: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `TargetDefaultFilter` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetDefaultFilter {
    pub plugin: Option<String>,
    pub projects: Option<Vec<String>>,
    pub executor: Option<String>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `TargetDefaultArrayEntry` in config/nx-json.ts. Keys `TargetConfiguration`
/// does not declare land in `config.rest`.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetDefaultArrayEntry {
    pub filter: Option<TargetDefaultFilter>,
    #[serde(flatten)]
    pub config: TargetConfiguration,
}

/// `TargetDefaultValue` in config/nx-json.ts. The TS type forbids `filter` on
/// the object form, but graph construction honors one there.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum TargetDefaultValue {
    Entries(Vec<TargetDefaultArrayEntry>),
    Config(Box<TargetDefaultArrayEntry>),
}

impl<'de> Deserialize<'de> for TargetDefaultValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(match DaemonValue::deserialize(deserializer)? {
            DaemonValue::Array(entries) => {
                Self::Entries(entries.into_iter().map(target_default_entry).collect())
            }
            entry => Self::Config(Box::new(target_default_entry(entry))),
        })
    }
}

/// `const { filter, ...config } = entry ?? {}`.
fn target_default_entry(entry: DaemonValue) -> TargetDefaultArrayEntry {
    let mut config = Object::from_authored(entry).unwrap_or_default();
    TargetDefaultArrayEntry {
        filter: config
            .shift_remove("filter")
            .filter(is_truthy)
            .map(target_default_filter),
        config: TargetConfiguration::from_object(config),
    }
}

/// A filter's criteria as `entryFilterMatches` reads them: a falsy one is
/// skipped, and `projects` is spread into an array.
fn target_default_filter(filter: DaemonValue) -> TargetDefaultFilter {
    let mut rest = Object::from_authored(filter).unwrap_or_default();
    let mut take = |key| rest.shift_remove(key).filter(is_truthy);
    let text = |value| js_to_string(Some(&value));
    TargetDefaultFilter {
        plugin: take("plugin").map(text),
        projects: take("projects").map(|projects| {
            spread_entries(&projects)
                .into_iter()
                .map(|(_, project)| text(project))
                .collect()
        }),
        executor: take("executor").map(text),
        rest,
    }
}

/// `TargetDefaults` in config/nx-json.ts.
pub type TargetDefaults = IndexMap<String, TargetDefaultValue>;

/// `NxInstallationConfiguration` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxInstallationConfiguration {
    pub version: String,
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
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseDockerConfiguration {
    pub pre_version_command: Option<String>,
    pub skip_version_actions: Option<BooleanOr<Vec<String>>>,
    pub version_schemes: Option<IndexMap<String, String>>,
    pub repository_name: Option<String>,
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
pub enum DependencyField {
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
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseVersionConfiguration {
    pub conventional_commits: Option<bool>,
    pub pre_version_command: Option<String>,
    pub specifier_source: Option<SpecifierSource>,
    pub manifest_roots_to_update: Option<Vec<ManifestRootToUpdate>>,
    pub current_version_resolver: Option<CurrentVersionResolver>,
    pub current_version_resolver_metadata: Option<IndexMap<String, DaemonValue>>,
    pub fallback_current_version_resolver: Option<FallbackCurrentVersionResolver>,
    pub first_release: Option<bool>,
    pub version_prefix: Option<VersionPrefix>,
    pub delete_version_plans: Option<bool>,
    pub update_dependents: Option<UpdateDependents>,
    pub log_unchanged_projects: Option<bool>,
    pub version_actions: Option<String>,
    pub version_actions_options: Option<IndexMap<String, DaemonValue>>,
    pub preserve_local_dependency_protocols: Option<bool>,
    pub preserve_matching_dependency_ranges: Option<BooleanOr<Vec<DependencyField>>>,
    pub adjust_semver_bumps_for_zero_major_version: Option<bool>,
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
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum CreateRelease {
    False(False),
    Provider(CreateReleaseProvider),
    Server {
        provider: CreateReleaseServerProvider,
        hostname: String,
        api_base_url: Option<String>,
    },
}

/// `NxReleaseChangelogConfiguration` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseChangelogConfiguration {
    pub create_release: Option<CreateRelease>,
    pub entry_when_no_changes: Option<StringOrFalse>,
    pub file: Option<StringOrFalse>,
    /// A path; the `typeof ChangelogRenderer` form exists only in the programmatic API.
    pub renderer: Option<String>,
    pub render_options: Option<IndexMap<String, DaemonValue>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxReleaseGitConfiguration` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseGitConfiguration {
    pub commit: Option<bool>,
    pub commit_message: Option<String>,
    pub commit_args: Option<StringOrStrings>,
    pub stage_changes: Option<bool>,
    pub tag: Option<bool>,
    pub tag_message: Option<String>,
    pub tag_args: Option<StringOrStrings>,
    pub push: Option<bool>,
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
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConventionalCommitChangelog {
    pub title: Option<String>,
    pub hidden: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// Object form of a conventional commit `types` value in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConventionalCommitType {
    pub semver_bump: Option<SemverBump>,
    pub changelog: Option<BooleanOr<ConventionalCommitChangelog>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxReleaseConventionalCommitsConfiguration` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseConventionalCommitsConfiguration {
    pub use_commit_scope: Option<bool>,
    pub types: Option<IndexMap<String, BooleanOr<ConventionalCommitType>>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxReleaseVersionPlansConfiguration` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseVersionPlansConfiguration {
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
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseTagConfiguration {
    pub pattern: Option<String>,
    pub check_all_branches_when: Option<BooleanOr<Vec<String>>>,
    pub require_semver: Option<bool>,
    pub prefer_docker_version: Option<BooleanOr<PreferDockerVersionBoth>>,
    pub strict_preid: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// Group `docker` object of `NxReleaseConfiguration['groups']` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseGroupDockerConfiguration {
    #[serde(flatten)]
    pub docker: NxReleaseDockerConfiguration,
    pub group_pre_version_command: Option<String>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// Group `version` of `NxReleaseConfiguration['groups']` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseGroupVersionConfiguration {
    #[serde(flatten)]
    pub version: NxReleaseVersionConfiguration,
    pub group_pre_version_command: Option<String>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// A value of `NxReleaseConfiguration['groups']` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseGroup {
    pub projects_relationship: Option<ProjectsRelationship>,
    pub projects: StringOrStrings,
    pub docker: Option<TrueOr<NxReleaseGroupDockerConfiguration>>,
    pub version: Option<NxReleaseGroupVersionConfiguration>,
    pub changelog: Option<BooleanOr<NxReleaseChangelogConfiguration>>,
    pub release_tag: Option<NxReleaseTagConfiguration>,
    pub version_plans: Option<BooleanOr<NxReleaseVersionPlansConfiguration>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxReleaseConfiguration['changelog']` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseChangelogSettings {
    pub git: Option<NxReleaseGitConfiguration>,
    pub workspace_changelog: Option<BooleanOr<NxReleaseChangelogConfiguration>>,
    pub project_changelogs: Option<BooleanOr<NxReleaseChangelogConfiguration>>,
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
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseRootVersionConfiguration {
    #[serde(flatten)]
    pub version: NxReleaseVersionConfiguration,
    pub git: Option<NxReleaseGitConfiguration>,
    pub release_boundary_check: Option<ReleaseBoundaryCheck>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxReleaseConfiguration` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxReleaseConfiguration {
    pub projects: Option<StringOrStrings>,
    pub docker: Option<TrueOr<NxReleaseDockerConfiguration>>,
    pub groups: Option<IndexMap<String, NxReleaseGroup>>,
    pub projects_relationship: Option<ProjectsRelationship>,
    pub changelog: Option<NxReleaseChangelogSettings>,
    pub version: Option<NxReleaseRootVersionConfiguration>,
    pub release_tag: Option<NxReleaseTagConfiguration>,
    pub git: Option<NxReleaseGitConfiguration>,
    pub conventional_commits: Option<NxReleaseConventionalCommitsConfiguration>,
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
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxConformanceRule {
    pub rule: String,
    pub options: Option<IndexMap<String, DaemonValue>>,
    pub projects: Option<Vec<ConformanceProjectMatcher>>,
    pub explanation: Option<String>,
    pub status: Option<ConformanceRuleStatus>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxConformanceConfiguration` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxConformanceConfiguration {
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

impl MaybeAbsent for NxOwners {}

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
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    rename_all = "camelCase",
    bound(
        serialize = "O: Serialize + MaybeAbsent",
        deserialize = "O: Deserialize<'de>"
    )
)]
pub struct NxOwnersPattern<O = NxOwners> {
    #[serde(skip_serializing_if = "MaybeAbsent::is_absent")]
    pub owners: O,
    pub description: Option<String>,
    pub apply_prefix: Option<bool>,
    pub prefix: Option<String>,
    #[serde(flatten)]
    pub target: NxOwnersPatternTarget,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxOwnersSectionPattern` in config/nx-json.ts.
pub type NxOwnersSectionPattern = NxOwnersPattern<Option<NxOwners>>;

/// An entry of `NxOwnersConfiguration['sections']` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxOwnersSection {
    pub name: String,
    pub patterns: Vec<NxOwnersSectionPattern>,
    pub default_owners: Option<Vec<String>>,
    pub number_of_required_approvals: Option<f64>,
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
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxOwnersConfiguration {
    pub format: Option<NxOwnersFormat>,
    pub output_path: Option<String>,
    pub prefix: Option<String>,
    pub patterns: Option<Vec<NxOwnersPattern>>,
    pub sections: Option<Vec<NxOwnersSection>>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxSyncConfiguration` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxSyncConfiguration {
    pub global_generators: Option<Vec<String>>,
    pub generator_options: Option<IndexMap<String, IndexMap<String, DaemonValue>>>,
    pub apply_changes: Option<bool>,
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
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxMigrateConfiguration {
    pub create_commits: Option<bool>,
    pub commit_prefix: Option<String>,
    pub include: Option<MigrateInclude>,
    pub multi_major_mode: Option<MultiMajorMode>,
    pub use_registry_resolution: Option<bool>,
    pub agentic: Option<BooleanOr<AgentId>>,
    pub validate: Option<bool>,
    pub final_validation: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxJsonConfiguration['workspaceLayout']` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxWorkspaceLayout {
    pub libs_dir: Option<String>,
    pub apps_dir: Option<String>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// A value of `NxJsonConfiguration['tasksRunnerOptions']` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TasksRunnerConfiguration {
    pub runner: Option<String>,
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
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxCliConfiguration {
    pub package_manager: Option<PackageManager>,
    pub default_project_name: Option<String>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `NxJsonConfiguration['tui']` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxTuiConfiguration {
    pub enabled: Option<bool>,
    pub auto_exit: Option<BooleanOr<f64>>,
    pub suppress_hints: Option<bool>,
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `ExpandedPluginConfiguration` in config/nx-json.ts.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpandedPluginConfiguration {
    pub plugin: String,
    pub options: Option<DaemonValue>,
    pub include: Option<Vec<String>>,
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
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NxJsonConfiguration {
    #[serde(rename = "$schema")]
    pub schema: Option<String>,
    pub extends: Option<String>,
    pub implicit_dependencies: Option<ImplicitDependencyEntry>,
    pub named_inputs: Option<IndexMap<String, Vec<InputEntry>>>,
    pub target_defaults: Option<TargetDefaults>,
    pub affected: Option<NxAffectedConfig>,
    pub default_base: Option<String>,
    pub workspace_layout: Option<NxWorkspaceLayout>,
    pub tasks_runner_options: Option<IndexMap<String, TasksRunnerConfiguration>>,
    /// Typed per collection in TS but never checked, so any value passes.
    pub generators: Option<IndexMap<String, DaemonValue>>,
    pub cli: Option<NxCliConfiguration>,
    pub plugins: Option<Vec<PluginConfiguration>>,
    pub plugins_config: Option<IndexMap<String, IndexMap<String, DaemonValue>>>,
    pub default_project: Option<String>,
    pub installation: Option<NxInstallationConfiguration>,
    pub release: Option<NxReleaseConfiguration>,
    pub nx_cloud_access_token: Option<String>,
    pub nx_cloud_id: Option<String>,
    pub nx_cloud_url: Option<String>,
    pub nx_cloud_encryption_key: Option<String>,
    pub parallel: Option<f64>,
    pub cache_directory: Option<String>,
    pub use_daemon_process: Option<bool>,
    pub use_inference_plugins: Option<bool>,
    pub never_connect_to_cloud: Option<bool>,
    pub analytics: Option<bool>,
    pub sync: Option<NxSyncConfiguration>,
    pub migrate: Option<NxMigrateConfiguration>,
    pub conformance: Option<NxConformanceConfiguration>,
    pub owners: Option<BooleanOr<NxOwnersConfiguration>>,
    pub max_cache_size: Option<StringOrNumber>,
    pub tui: Option<NxTuiConfiguration>,
    /// Keys nx.json files carry that the TS type does not declare.
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

tolerant_object!(NxJsonConfiguration, place_by_serde, {
    schema: "$schema",
    extends: "extends",
    implicit_dependencies: "implicitDependencies",
    named_inputs: "namedInputs",
    target_defaults: "targetDefaults",
    affected: "affected",
    default_base: "defaultBase",
    workspace_layout: "workspaceLayout",
    tasks_runner_options: "tasksRunnerOptions",
    generators: "generators",
    cli: "cli",
    plugins: "plugins",
    plugins_config: "pluginsConfig",
    default_project: "defaultProject",
    installation: "installation",
    release: "release",
    nx_cloud_access_token: "nxCloudAccessToken",
    nx_cloud_id: "nxCloudId",
    nx_cloud_url: "nxCloudUrl",
    nx_cloud_encryption_key: "nxCloudEncryptionKey",
    parallel: "parallel",
    cache_directory: "cacheDirectory",
    use_daemon_process: "useDaemonProcess",
    use_inference_plugins: "useInferencePlugins",
    never_connect_to_cloud: "neverConnectToCloud",
    analytics: "analytics",
    sync: "sync",
    migrate: "migrate",
    conformance: "conformance",
    owners: "owners",
    max_cache_size: "maxCacheSize",
    tui: "tui",
});

impl<'de> Deserialize<'de> for NxJsonConfiguration {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let nx_json = Self::from_object(Object::deserialize(deserializer)?);
        // Read as absent, these would build a graph without the plugins.
        if let Some(plugins) = nx_json.rest.get("plugins").filter(|p| !p.is_null()) {
            from_value::<Vec<PluginConfiguration>>(plugins).map_err(|error| {
                D::Error::custom(format!("\"plugins\" in nx.json is invalid: {error}"))
            })?;
        }
        Ok(nx_json)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::config::ts_types::BoolLiteral;
    use serde_json::{Value, json};

    fn round_trip(json: Value) -> NxJsonConfiguration {
        let parsed: NxJsonConfiguration = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), json);
        parsed
    }

    #[test]
    fn only_a_section_pattern_may_leave_out_its_owners() {
        let unowned = json!([{ "files": ["docs/**"] }]);
        round_trip(json!({
            "owners": {
                "patterns": [{ "owners": ["@org/a"], "projects": ["a"] }],
                "sections": [{ "name": "Docs", "patterns": unowned }]
            }
        }));
        assert!(serde_json::from_value::<Vec<NxOwnersPattern>>(unowned).is_err());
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
        assert!(
            build
                .config
                .options
                .as_ref()
                .unwrap()
                .get("custom")
                .is_some()
        );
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
    fn release_docker_refuses_false() {
        assert!(
            serde_json::from_value::<NxReleaseConfiguration>(json!({ "docker": false })).is_err()
        );
    }

    #[test]
    fn one_off_type_value_does_not_fail_nx_json() {
        let nx_json = round_trip(json!({
            "defaultBase": 1,
            "targetDefaults": {
                "build": { "cache": "true", "inputs": "default" },
                "test": [{ "ultracache": { "mode": "disabled" } }],
            },
        }));
        assert_eq!(nx_json.default_base, None);
        assert!(nx_json.rest.contains_key("defaultBase"));
        let defaults = nx_json.target_defaults.unwrap();
        assert!(matches!(&defaults["build"], TargetDefaultValue::Config(_)));
        assert!(matches!(&defaults["test"], TargetDefaultValue::Entries(e) if e.len() == 1));
    }

    #[test]
    fn a_null_target_default_is_an_empty_one() {
        let nx_json: NxJsonConfiguration =
            serde_json::from_value(json!({ "targetDefaults": { "build": null } })).unwrap();
        let TargetDefaultValue::Config(build) = &nx_json.target_defaults.unwrap()["build"] else {
            panic!("expected an object");
        };
        assert_eq!(**build, TargetDefaultArrayEntry::default());
    }

    #[test]
    fn invalid_plugins_fail_nx_json_by_name() {
        let error = serde_json::from_value::<NxJsonConfiguration>(
            json!({ "plugins": [{ "options": {} }] }),
        )
        .unwrap_err();
        assert!(
            error.to_string().contains("\"plugins\" in nx.json"),
            "{error}"
        );
    }
}
