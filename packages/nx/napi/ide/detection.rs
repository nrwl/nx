use nx_core::ide::detection::SupportedEditor as CoreSupportedEditor;

#[napi]
pub enum SupportedEditor {
    VSCode,
    VSCodeInsiders,
    Cursor,
    Windsurf,
    JetBrains,
    Unknown,
}

impl From<SupportedEditor> for CoreSupportedEditor {
    fn from(editor: SupportedEditor) -> Self {
        match editor {
            SupportedEditor::VSCode => Self::VSCode,
            SupportedEditor::VSCodeInsiders => Self::VSCodeInsiders,
            SupportedEditor::Cursor => Self::Cursor,
            SupportedEditor::Windsurf => Self::Windsurf,
            SupportedEditor::JetBrains => Self::JetBrains,
            SupportedEditor::Unknown => Self::Unknown,
        }
    }
}
