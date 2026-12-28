#!/usr/bin/env bash
# Type-checks the native crate for wasm. `cargo check` never links, but SQLite's
# C sources still compile, so this needs wasi-sdk.
set -euo pipefail

# napi-build reads this; nothing is linked, but the build script still resolves it.
export EMNAPI_LINK_DIR="$PWD/node_modules/emnapi/lib/wasm32-wasi-threads"

exec "$(dirname "$0")/with-wasi-sdk.sh" cargo check -p nx --target wasm32-wasip1-threads
