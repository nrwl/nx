use nx_core::affected::tasks as core;

/// A changed file that reached a task, and the input pattern it reached it by.
#[napi(object)]
pub struct InputMatch {
    pub file: String,
    /// The fileset that matched. Absent for an instruction with no pattern to
    /// name, such as the root tsconfig.
    pub pattern: Option<String>,
}

/// What reached one task: the files its filesets matched and the packages it
/// hashes that moved.
#[napi(object)]
pub struct TaskInputMatches {
    pub files: Vec<InputMatch>,
    /// External node names the plan hashes one by one that moved.
    pub packages: Vec<String>,
    /// The plan hashes every external dependency, and one moved.
    pub all_externals: bool,
    /// Changed config files of the projects whose configuration the plan hashes.
    pub project_configs: Vec<String>,
    /// Ecosystems a change moved whole, without naming packages, that the plan
    /// hashes packages of. Reported once rather than per package.
    pub moved_ecosystems: Vec<String>,
}

impl From<core::InputMatch> for InputMatch {
    fn from(input_match: core::InputMatch) -> Self {
        Self {
            file: input_match.file,
            pattern: input_match.pattern,
        }
    }
}

impl From<core::TaskInputMatches> for TaskInputMatches {
    fn from(matches: core::TaskInputMatches) -> Self {
        Self {
            files: matches.files.into_iter().map(Into::into).collect(),
            packages: matches.packages,
            all_externals: matches.all_externals,
            project_configs: matches.project_configs,
            moved_ecosystems: matches.moved_ecosystems,
        }
    }
}
