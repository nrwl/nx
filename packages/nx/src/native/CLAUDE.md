# Nx Native (Rust Core) Development Guide

This directory contains the core Nx functionality written in Rust, providing high-performance operations for the Nx monorepo platform.

## Overview

The Rust code is three crates in the root Cargo workspace:

| Crate     | Source                   | Builds                                |
| --------- | ------------------------ | ------------------------------------- |
| `nx_core` | `packages/nx/src/native` | All logic, as plain Rust. No napi.    |
| `nx`      | `packages/nx/napi`       | The `.node` binding, built by napi-rs |
| `nx_cli`  | `packages/nx/cli`        | The `nx` binary                       |

`nx_core` builds on smaller crates in `src/native/crates`, such as `nx_ipc` (the socket message format) and `nx_project_graph` (the project graph and the `nx.json` and project configuration it is built from).

Core never depends on napi. Everything JS sees (`#[napi]` functions, classes and objects, `External<T>`, threadsafe functions) lives in `packages/nx/napi`, mirroring the core module it wraps, and converts to and from core types. Its doc comments generate `index.d.ts`.

## Building the Native Module

After making changes to any Rust code in this directory, you must rebuild the nx package:

```bash
nx build nx
```

This command:

- Compiles the Rust code
- Generates TypeScript bindings
- Creates the native module for your current platform

## Development Workflow

1. **Make Rust Changes**: Edit `.rs` files in this directory
2. **Build Native Module**: Run `nx build-native nx --configuration local`
3. **Test Changes**: Run tests to verify functionality
4. **Format Code**: Ensure Rust code follows project conventions using `cargo fmt`

## Important Notes

- Always rebuild after Rust changes - TypeScript won't see updates until you rebuild
- The generated TypeScript bindings are in `packages/nx/src/native/index.js` and `.d.ts`
- Performance-critical operations should be implemented here rather than in TypeScript
- Use appropriate error handling - Rust panics will crash the Node.js process

## Testing

Run Rust tests with:

```bash
cargo test -p nx_core   # no Node needed
cargo test -p nx        # the napi conversions
```

Integration tests that verify the TypeScript/Rust boundary should be written in the TypeScript test files.

## Changing the Workspace Database

To change a table, column or index, edit its `SCHEMA` constant and bump `DB_VERSION` in `db/initialize.rs`. Don't write code that upgrades an existing database.

- The bump gives Nx new database files, created with the new schema. The task cache's is `<machine id>-v<DB_VERSION>.db`, and the checkout's own in `.nx/workspace-data` is `workspace-v<DB_VERSION>.db`.
- An older Nx keeps its own file, which is deleted after 7 days without use.
- The new file starts empty, so task history and the local cache index start over once.

## Common Issues

- **Module not found errors**: Ensure you've run the build command after changes
- **Type mismatches**: Check that the napi-rs attributes in `packages/nx/napi` match the TypeScript expectations
- **Performance regressions**: Profile before and after changes to ensure optimizations work as expected
