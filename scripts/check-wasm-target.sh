#!/usr/bin/env bash
# Type-checks the native crate for wasm. `cargo check` never links, so it needs none
# of the wasi-sdk / cmake / sqlite machinery a full `pnpm build:wasm` does.
set -euo pipefail

TARGET=wasm32-wasip1-threads

rustup target add "$TARGET"

# napi-build reads this; nothing is linked, but the build script still resolves it.
export EMNAPI_LINK_DIR="$PWD/node_modules/emnapi/lib/wasm32-wasi-threads"

exec cargo check -p nx --target "$TARGET"
