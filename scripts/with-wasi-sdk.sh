#!/usr/bin/env bash
# Runs a command with wasi-sdk, which building the native crate for wasm needs
# to compile SQLite's C sources. The rust target comes from nx:install-wasm-target.
# Usage: scripts/with-wasi-sdk.sh <command> [args...]
set -euo pipefail

VERSION=23.0

if [[ -z "${WASI_SDK_PATH:-}" ]]; then
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64 | Linux-amd64) platform=x86_64-linux sha=521838d92816c92a731dee9246b0364eb00e300c5e2336e6dfa38f26a6494b06 ;;
    Linux-aarch64 | Linux-arm64) platform=arm64-linux sha=96110f254e58f002e7c2a13bf63e0a7641f092a67684a537f4422c4cf5adf7dc ;;
    Darwin-x86_64) platform=x86_64-macos sha=9724921b48df925c45b593518fba5c19d0aacae93428327bacacbe03ba9f5926 ;;
    Darwin-arm64) platform=arm64-macos sha=808ae100b4328de391d5d2d72e6e96639fee2d36cf0ab8a774094aa829ec0711 ;;
    *)
      echo "with-wasi-sdk: no wasi-sdk build for $(uname -s) $(uname -m); set WASI_SDK_PATH" >&2
      exit 1
      ;;
  esac
  cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/nx-wasi-sdk"
  WASI_SDK_PATH="$cache_dir/wasi-sdk-$VERSION-$platform"
  if [[ ! -x "$WASI_SDK_PATH/bin/clang" ]]; then
    mkdir -p "$cache_dir"
    staging="$(mktemp -d "$cache_dir/.download.XXXXXX")"
    trap 'rm -rf "$staging"' EXIT
    archive="$staging/wasi-sdk.tar.gz"
    echo "with-wasi-sdk: downloading wasi-sdk $VERSION for $platform" >&2
    curl -fsSL --retry 3 -o "$archive" \
      "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-${VERSION%%.*}/wasi-sdk-$VERSION-$platform.tar.gz"
    if command -v sha256sum >/dev/null; then
      actual="$(sha256sum "$archive" | cut -d' ' -f1)"
    else
      actual="$(shasum -a 256 "$archive" | cut -d' ' -f1)"
    fi
    if [[ "$actual" != "$sha" ]]; then
      echo "with-wasi-sdk: checksum mismatch for wasi-sdk $VERSION $platform: $actual" >&2
      exit 1
    fi
    tar -xzf "$archive" -C "$staging"
    # Parallel tasks may race to install it; keep whichever lands first.
    [[ -e "$WASI_SDK_PATH" ]] || mv "$staging/wasi-sdk-$VERSION-$platform" "$WASI_SDK_PATH"
    rm -rf "$staging"
    trap - EXIT
  fi
fi
export WASI_SDK_PATH

# libsqlite3-sys builds SQLite single-threaded for WASI, but nx uses it from many threads.
export LIBSQLITE3_FLAGS="-USQLITE_THREADSAFE -DSQLITE_THREADSAFE=1 ${LIBSQLITE3_FLAGS:-}"

exec "$@"
