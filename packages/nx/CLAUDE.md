# nx

## Language

Write new code in Rust under `src/native/` (the `nx_core` crate), and expose it to JS through napi-rs bindings in `napi/` (the `nx` crate). Reserve TypeScript for changes to existing TypeScript code, unless there is a strong reason to write the new code in TypeScript.

See `src/native/CLAUDE.md` for the Rust workflow.
