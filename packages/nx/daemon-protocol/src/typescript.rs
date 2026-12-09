//! Renders the protocol as TS: `daemon-messages.ts` with the shared types,
//! and one module per request and push type under `message-types/`.

use crate::*;
use std::collections::BTreeSet;
use std::path::Path;
use strum::VariantNames;
use ts_rs::{Config, TS};

const MESSAGES_DIR: &str = "message-types";

const NOTICE: &str = "\
// Generated from packages/nx/daemon-protocol. Do not edit; building the nx
// crate regenerates it.
";

const IMPORTS: &str = "
import type { TaskGraph, Task } from '../../config/task-graph';
import type { FileData, ProjectGraph } from '../../config/project-graph';
import type { Hash } from '../../hasher/task-hasher';
import type {
  NxWorkspaceFiles,
  PluginGlobs,
  TaskOutputs,
  TaskRun,
  TaskTarget,
} from '../../native';
import type { AffectedTasksRequest } from '../../project-graph/affected/affected-tasks';
import type { InternedExplanation } from '../../project-graph/affected/affected-reasons';
import type { NxPluginCapabilities } from '../../project-graph/plugins/nx-plugin-capabilities';
import type { PreTasksExecutionContext } from '../../project-graph/plugins';
import type { MaybeStubbedPostTasksExecutionContext } from '../../project-graph/plugins/task-results-stub';
import type { ConfigurationSourceMaps } from '../../project-graph/utils/project-configuration/source-maps';
import type { TaskSelection } from '../../tasks-runner/run-command';
import type {
  FlushSyncGeneratorChangesResult,
  SyncGeneratorRunResult,
} from '../../utils/sync-generators';
";

const FOOTER: &str = "
export type DaemonMessage = DaemonRequest & DaemonEnvelope;

export type DaemonRequestType = DaemonRequest['type'];

export type DaemonRequestOf<T extends DaemonRequestType> = Extract<
  DaemonRequest,
  { type: T }
>;

export type DaemonResponseOf<T extends DaemonRequestType> = DaemonResponses[T];

export type DaemonPushType = DaemonPush['type'];

export type DaemonPushOf<T extends DaemonPushType> = Extract<DaemonPush, { type: T }>;
";

/// The shared file, and the names it declares.
fn render_typescript() -> (String, BTreeSet<String>) {
    let config = Config::default();
    macro_rules! declared {
        ($($t:ty),* $(,)?) => {
            [$((<$t as TS>::ident(&config), <$t as TS>::decl(&config))),*]
        };
    }
    let declarations = declared![
        DaemonRequest,
        HashTasksPayload,
        SharedTaskEnvs,
        UltracacheConfigurationVersion,
        FileWatcherConfig,
        WatchProjects,
        AllProjects,
        DaemonPush,
        EmitLogLevel,
        FileWatcherChanges,
        ChangedFile,
        ChangeType,
        NxConsoleStatusResponse,
        SetNxConsolePreferenceAndInstallResponse,
        AgentStatusInfo,
        ConfigureAiAgentsStatusResponse,
        RegisteredSyncGenerators,
        SelectAffectedTasksResponse,
        ResetConfigureAiAgentsStatusResponse,
        DaemonResponses,
        DaemonErrorCode,
        DaemonErrorDetails,
        DaemonEnvelope,
    ];
    let mut out = format!("{NOTICE}{IMPORTS}");
    let mut names = BTreeSet::new();
    for (name, declaration) in declarations {
        out.push_str("\nexport ");
        out.push_str(&declaration);
        out.push('\n');
        names.insert(name);
    }
    out.push_str(FOOTER);
    (out, names)
}

fn pascal_case(request_type: &str) -> String {
    request_type
        .split('_')
        .map(|word| {
            let lower = word.to_lowercase();
            let mut chars = lower.chars();
            chars
                .next()
                .map(|first| first.to_uppercase().chain(chars).collect::<String>())
                .unwrap_or_default()
        })
        .collect()
}

fn message_file_name(message_type: &str) -> String {
    format!("{}.ts", message_type.to_lowercase().replace('_', "-"))
}

fn guard(name: &str, message_type: &str) -> String {
    format!(
        "export function is{name}(message: unknown): message is {name} {{
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === {message_type}
  );
}}
"
    )
}

/// One push type's constant, type and guard. `UPDATE_PROGRESS_MESSAGE`
/// already ends in `Message`, so it is not doubled.
fn render_push_file(push_type: &str, shared: &BTreeSet<String>) -> String {
    let pascal = pascal_case(push_type);
    let name = if pascal.ends_with("Message") {
        pascal
    } else {
        format!("{pascal}Message")
    };
    assert!(
        !shared.contains(&name),
        "{name} is declared in daemon-messages.ts and would be shadowed"
    );
    format!(
        "{NOTICE}
import type {{ DaemonPushOf }} from '../daemon-messages';

export const {push_type} = '{push_type}' as const;

export type {name} = DaemonPushOf<typeof {push_type}>;

{guard}",
        guard = guard(&name, push_type)
    )
}

/// One request type's constant, types and guard. A response the shared
/// file already declares under the same name is re-exported.
fn render_request_file(request_type: &str, shared: &BTreeSet<String>) -> String {
    let name = pascal_case(request_type);
    let request = format!("{name}Request");
    let response = format!("{name}Response");
    assert!(
        !shared.contains(&request),
        "{request} is declared in daemon-messages.ts and would be shadowed"
    );
    let reexported = shared.contains(&response);
    let imports = if reexported {
        format!(
            "import type {{ DaemonRequestOf }} from '../daemon-messages';\n\n\
             export type {{ {response} }} from '../daemon-messages';\n"
        )
    } else {
        "import type {\n  DaemonRequestOf,\n  DaemonResponseOf,\n} from '../daemon-messages';\n"
            .to_string()
    };
    let response_alias = if reexported {
        String::new()
    } else {
        format!("\nexport type {response} = DaemonResponseOf<typeof {request_type}>;\n")
    };
    format!(
        "{NOTICE}
{imports}
export const {request_type} = '{request_type}' as const;

export type {request} = DaemonRequestOf<typeof {request_type}>;
{response_alias}
{guard}",
        guard = guard(&request, request_type)
    )
}

/// Every generated file, by path relative to the generated directory. Panics
/// when the protocol is inconsistent, which fails the build that renders it.
pub fn files() -> Vec<(String, String)> {
    check_wire_names();
    check_responses();
    let (shared, names) = render_typescript();
    let mut files = vec![("daemon-messages.ts".to_string(), shared)];
    for request_type in DaemonRequest::VARIANTS {
        files.push((
            format!("{MESSAGES_DIR}/{}", message_file_name(request_type)),
            render_request_file(request_type, &names),
        ));
    }
    for push_type in DaemonPush::VARIANTS {
        files.push((
            format!("{MESSAGES_DIR}/{}", message_file_name(push_type)),
            render_push_file(push_type, &names),
        ));
    }
    let mut paths = BTreeSet::new();
    for (path, _) in &files {
        assert!(paths.insert(path), "two message types render to {path}");
    }
    files
}

/// Brings `dir` in line with `files()`: writes what changed and removes
/// modules no message type renders. With `check_only`, changes nothing and
/// returns the paths that are stale.
pub fn sync(dir: &Path, check_only: bool) -> std::io::Result<Vec<String>> {
    let files = files();
    let mut stale = Vec::new();
    for (path, content) in &files {
        let target = dir.join(path);
        if std::fs::read_to_string(&target).ok().as_deref() == Some(content.as_str()) {
            continue;
        }
        stale.push(path.clone());
        if !check_only {
            std::fs::create_dir_all(target.parent().unwrap())?;
            std::fs::write(&target, content)?;
        }
    }
    let expected: BTreeSet<&str> = files.iter().map(|(path, _)| path.as_str()).collect();
    let entries = match std::fs::read_dir(dir.join(MESSAGES_DIR)) {
        Ok(entries) => Some(entries),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    if let Some(entries) = entries {
        for entry in entries {
            let path = entry?.path();
            let relative = format!(
                "{MESSAGES_DIR}/{}",
                path.file_name().unwrap().to_string_lossy()
            );
            if expected.contains(relative.as_str()) {
                continue;
            }
            stale.push(relative);
            if !check_only {
                std::fs::remove_file(&path)?;
            }
        }
    }
    Ok(stale)
}

/// The modules take their names from strum, the wire from serde; the
/// declaration ts-rs renders carries the serde names.
fn check_wire_names() {
    let config = Config::default();
    let wire_names = |declaration: String| -> BTreeSet<String> {
        declaration
            .split("\"type\": \"")
            .skip(1)
            .map(|rest| rest.split('"').next().unwrap().to_string())
            .collect()
    };
    let names = |variants: &[&str]| -> BTreeSet<String> {
        variants.iter().map(|v| v.to_string()).collect()
    };
    assert_eq!(
        wire_names(DaemonRequest::decl(&config)),
        names(DaemonRequest::VARIANTS),
        "a DaemonRequest strum name differs from its serde name"
    );
    assert_eq!(
        wire_names(DaemonPush::decl(&config)),
        names(DaemonPush::VARIANTS),
        "a DaemonPush strum name differs from its serde name"
    );
    // Subscription events stringify a code with strum, error details with
    // serde; both must give the same name.
    for name in DaemonErrorCode::VARIANTS {
        let code: DaemonErrorCode = serde_json::from_value(serde_json::json!(name))
            .unwrap_or_else(|_| panic!("{name} is not a DaemonErrorCode serde name"));
        assert_eq!(
            <&str>::from(code),
            *name,
            "a DaemonErrorCode strum name differs from its serde name"
        );
    }
}

/// Every request type has exactly one entry in `DaemonResponses`.
fn check_responses() {
    let responses = serde_json::to_value(DaemonResponses::default()).unwrap();
    let keyed: BTreeSet<String> = responses.as_object().unwrap().keys().cloned().collect();
    let declared: BTreeSet<String> = DaemonRequest::VARIANTS
        .iter()
        .map(|v| v.to_string())
        .collect();
    assert_eq!(
        keyed, declared,
        "DaemonResponses keys differ from the request types"
    );
}
