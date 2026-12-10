//! Renders the TS helpers for the protocol: `daemon-messages.ts`, which
//! re-exports the types napi renders into `native/index.d.ts` beside the
//! helpers built on them, and one module per request and push type under
//! `message-types/`.

use crate::*;
use std::collections::BTreeSet;
use std::path::Path;
use strum::{IntoEnumIterator, VariantNames};

const MESSAGES_DIR: &str = "message-types";

const NOTICE: &str = "\
// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.
";

/// The protocol types napi renders, which `daemon-messages.ts` re-exports.
const NATIVE_TYPES: &[&str] = &[
    "AgentStatusInfo",
    "ChangedFile",
    "ConfigureAiAgentsStatusResponse",
    "DaemonEnvelope",
    "DaemonErrorCode",
    "DaemonErrorDetails",
    "DaemonPush",
    "DaemonRequest",
    "DaemonResponses",
    "FileWatcherChanges",
    "FileWatcherConfig",
    "NxConsoleStatusResponse",
    "RegisteredSyncGenerators",
    "ResetConfigureAiAgentsStatusResponse",
    "SelectAffectedTasksResponse",
    "SetNxConsolePreferenceAndInstallResponse",
    "SharedTaskEnvs",
    "UltracacheConfigurationVersion",
];

const HELPERS: &str = "
export type DaemonMessage = DaemonRequest & DaemonEnvelope;

export type DaemonRequestType = DaemonRequest['type'];

export type DaemonRequestOf<T extends DaemonRequestType> = Extract<
  DaemonRequest,
  { type: T }
>;

export type DaemonResponseOf<T extends DaemonRequestType> = DaemonResponses[T];

export type DaemonPushType = DaemonPush['type'];

export type DaemonPushOf<T extends DaemonPushType> = Extract<DaemonPush, { type: T }>;

export type HashTasksPayload = Omit<DaemonRequestOf<'HASH_TASKS'>, 'type'>;

export type EmitLogLevel = DaemonPushOf<'EMIT_LOG'>['level'];

export type ChangeType = ChangedFile['type'];
";

/// Names `daemon-messages.ts` declares, which a message module must not
/// shadow.
const HELPER_TYPES: &[&str] = &[
    "DaemonMessage",
    "DaemonRequestType",
    "DaemonRequestOf",
    "DaemonResponseOf",
    "DaemonPushType",
    "DaemonPushOf",
    "HashTasksPayload",
    "EmitLogLevel",
    "ChangeType",
];

fn union(names: &[&str]) -> String {
    names.iter().map(|name| format!("\n  | '{name}'")).collect()
}

/// The shared file, and the names it declares. The modules are named from
/// strum and napi names the union members from the variants, so tsc fails
/// when the two disagree.
fn render_typescript() -> (String, BTreeSet<String>) {
    let mut out = format!("{NOTICE}\nimport type {{\n");
    for name in [
        "ChangedFile",
        "DaemonEnvelope",
        "DaemonPush",
        "DaemonRequest",
        "DaemonResponses",
    ] {
        out.push_str(&format!("  {name},\n"));
    }
    out.push_str("} from '../../native';\n\nexport type {\n");
    for name in NATIVE_TYPES {
        out.push_str(&format!("  {name},\n"));
    }
    out.push_str("} from '../../native';\n");
    out.push_str(HELPERS);
    out.push_str(&format!(
        "
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;

/** Fails to compile when napi's request names differ from the modules'. */
export type RequestTypesMatch = Expect<
  Same<DaemonRequestType,{requests}>
>;

/** Fails to compile when napi's push names differ from the modules'. */
export type PushTypesMatch = Expect<
  Same<DaemonPushType,{pushes}>
>;
",
        requests = union(DaemonRequest::VARIANTS),
        pushes = union(DaemonPush::VARIANTS),
    ));
    let names = NATIVE_TYPES
        .iter()
        .chain(HELPER_TYPES)
        .map(|name| name.to_string())
        .collect();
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

/// The modules take their names from strum, the wire from serde.
fn check_wire_names() {
    for request in DaemonRequest::iter() {
        let wire = serde_json::to_value(&request).unwrap()["type"].clone();
        assert_eq!(
            wire.as_str(),
            Some(<&str>::from(&request)),
            "a DaemonRequest strum name differs from its serde name"
        );
    }
    for push in DaemonPush::iter() {
        let wire = serde_json::to_value(&push).unwrap()["type"].clone();
        assert_eq!(
            wire.as_str(),
            Some(<&str>::from(&push)),
            "a DaemonPush strum name differs from its serde name"
        );
    }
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
