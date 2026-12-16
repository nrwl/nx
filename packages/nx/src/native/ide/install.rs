use std::collections::HashMap;

use crate::ide::detection::{SupportedEditor, detect_editor};
use crate::utils::command::create_command;
use anyhow::{Result, anyhow};
use tracing::{debug, trace};

const NX_CONSOLE_EXTENSION_ID: &str = "nrwl.angular-console";

fn is_nx_console_installed(command: &str) -> Result<bool> {
    debug!(
        "Checking if Nx Console extension is installed with: {} --list-extensions",
        command
    );

    let output = match create_command(command).arg("--list-extensions").output() {
        Ok(output) => output,
        Err(e) => match e.kind() {
            std::io::ErrorKind::NotFound => {
                debug!(
                    "Command '{}' not found, cannot check extension status",
                    command
                );
                return Ok(false);
            }
            _ => {
                debug!("Failed to execute command: {}", e);
                return Err(anyhow!("Failed to run command '{}': {}", command, e));
            }
        },
    };

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);

    // Check if we got extension list in stdout even if command failed
    // This handles the VS Code Insiders crash that happens after listing extensions
    if !stdout.is_empty() {
        let is_installed = stdout
            .lines()
            .any(|line| line.trim() == NX_CONSOLE_EXTENSION_ID);
        if is_installed {
            debug!("Nx Console extension is installed");
        } else {
            debug!("Nx Console extension is not installed");
        }
        return Ok(is_installed);
    }

    // Log the error output for debugging if no stdout
    if !output.status.success() {
        debug!("Command failed with status: {:?}", output.status);
        if !stderr.is_empty() {
            trace!("Command stderr: {}", stderr.trim());
        }
    }

    // No output or command failed without output, assume not installed
    Ok(false)
}

fn install_extension(command: &str) -> Result<bool> {
    debug!(
        "Attempting to install Nx Console extension with: {} --install-extension {}",
        command, NX_CONSOLE_EXTENSION_ID
    );

    let output = match create_command(command)
        .arg("--install-extension")
        .arg(NX_CONSOLE_EXTENSION_ID)
        .output()
    {
        Ok(output) => output,
        Err(e) => match e.kind() {
            std::io::ErrorKind::NotFound => {
                debug!(
                    "Command '{}' not found, skipping extension installation",
                    command
                );
                return Ok(false);
            }
            _ => {
                debug!("Failed to execute command: {}", e);
                return Err(anyhow!("Failed to run command '{}': {}", command, e));
            }
        },
    };

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);

    if output.status.success() {
        trace!("Command output: {}", stdout.trim());
        if stdout.contains("already installed") {
            debug!("Nx Console extension is already installed");
            return Ok(false);
        } else {
            debug!("Successfully installed Nx Console");
            return Ok(true);
        }
    }

    // Check for "already installed" message in stdout or stderr
    let combined_output = format!("{} {}", stdout, stderr);
    if combined_output.contains("already installed") {
        debug!("Nx Console extension is already installed");
        return Ok(false);
    }

    // Log the error output for debugging
    debug!("Command failed with status: {:?}", output.status);
    if !stdout.is_empty() {
        trace!("Command stdout: {}", stdout.trim());
    }
    if !stderr.is_empty() {
        trace!("Command stderr: {}", stderr.trim());
    }

    // Command failed but this is OK - we don't want to crash Nx
    Ok(false)
}

/// Whether Nx Console can be installed in the editor `env` runs in.
pub async fn can_install_nx_console(env: &HashMap<String, String>) -> bool {
    let current_editor = detect_editor(env);
    debug!("Detected editor: {:?}", current_editor);

    can_install_nx_console_for_editor(current_editor, env).await
}

pub async fn can_install_nx_console_for_editor(
    editor: SupportedEditor,
    env: &HashMap<String, String>,
) -> bool {
    if let Some(command) = get_command_for_editor(&editor, env) {
        if let Ok(installed) = is_nx_console_installed(&command) {
            !installed // Can install if NOT installed
        } else {
            false
        }
    } else {
        false
    }
}

/// Installs Nx Console in the editor `env` runs in.
pub async fn install_nx_console(env: &HashMap<String, String>) -> bool {
    let current_editor = detect_editor(env);
    debug!("Detected editor: {:?}", current_editor);

    install_nx_console_for_editor(current_editor, env).await
}

pub async fn install_nx_console_for_editor(
    editor: SupportedEditor,
    env: &HashMap<String, String>,
) -> bool {
    if let Some(command) = get_command_for_editor(&editor, env) {
        debug!("Attempting to install Nx Console for {:?}", editor);
        match install_extension(command) {
            Ok(installed) => {
                if installed {
                    debug!("Nx Console extension installed successfully");
                }
                installed
            }
            Err(e) => {
                debug!("Failed to install Nx Console extension: {}", e);
                false
            }
        }
    } else {
        debug!(
            "Could not get command for editor {:?}, skipping installation",
            editor
        );
        false
    }
}

fn get_command_for_editor(
    editor: &SupportedEditor,
    env: &HashMap<String, String>,
) -> Option<&'static str> {
    // Check if installation should be skipped
    let skip_install = env
        .get("NX_SKIP_VSCODE_EXTENSION_INSTALL")
        .is_some_and(|v| v == "true");

    if skip_install {
        debug!("Nx Console extension installation disabled via NX_SKIP_VSCODE_EXTENSION_INSTALL");
        return None;
    }

    // Check for dev container environment variables
    let dev_container_vars = ["CODESPACES", "DEVCONTAINER", "REMOTE_CONTAINERS"];
    for var in &dev_container_vars {
        if env.contains_key(*var) {
            debug!(
                "Nx Console extension installation skipped - detected dev container environment variable: {}",
                var
            );
            return None;
        }
    }

    match editor {
        SupportedEditor::VSCode => {
            #[cfg(target_os = "windows")]
            {
                Some("code.cmd")
            }
            #[cfg(not(target_os = "windows"))]
            {
                Some("code")
            }
        }
        SupportedEditor::VSCodeInsiders => {
            #[cfg(target_os = "windows")]
            {
                Some("code-insiders.cmd")
            }
            #[cfg(not(target_os = "windows"))]
            {
                Some("code-insiders")
            }
        }
        SupportedEditor::Cursor => {
            if cfg!(target_os = "windows") {
                Some("cursor.cmd")
            } else if cfg!(target_os = "macos") {
                Some("cursor")
            } else {
                debug!("Cursor extension installation not supported on this platform");
                None
            }
        }
        SupportedEditor::Windsurf => {
            #[cfg(target_os = "windows")]
            {
                Some("windsurf.cmd")
            }
            #[cfg(not(target_os = "windows"))]
            {
                Some("windsurf")
            }
        }
        _ => None,
    }
}

pub async fn is_editor_installed(editor: SupportedEditor, env: &HashMap<String, String>) -> bool {
    if let Some(command) = get_command_for_editor(&editor, env) {
        // Just check if the command exists and is executable
        match create_command(command).arg("--version").output() {
            Ok(_) => {
                debug!("Editor command '{}' is installed", command);
                true
            }
            Err(e) => match e.kind() {
                std::io::ErrorKind::NotFound => {
                    debug!("Editor command '{}' not found", command);
                    false
                }
                _ => {
                    debug!("Could not determine if '{}' is installed: {}", command, e);
                    false
                }
            },
        }
    } else {
        debug!("No command available for editor: {:?}", editor);
        false
    }
}
