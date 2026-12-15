use nx_core::ide::install;

use super::detection::SupportedEditor;

#[napi]
pub async fn can_install_nx_console() -> bool {
    install::can_install_nx_console().await
}

#[napi]
pub async fn can_install_nx_console_for_editor(editor: SupportedEditor) -> bool {
    install::can_install_nx_console_for_editor(editor.into()).await
}

#[napi]
pub async fn install_nx_console() -> bool {
    install::install_nx_console().await
}

#[napi]
pub async fn install_nx_console_for_editor(editor: SupportedEditor) -> bool {
    install::install_nx_console_for_editor(editor.into()).await
}

#[napi]
pub async fn is_editor_installed(editor: SupportedEditor) -> bool {
    install::is_editor_installed(editor.into()).await
}
