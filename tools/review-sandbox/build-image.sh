#!/usr/bin/env bash
# Build the review sandbox image from nrwl/nx master, so every worktree shares one image (and
# so one sandbox host) whatever its own lockfile says.
#
# A Dockerfile or mise.toml change rebuilds right away. A lockfile-only change waits until
# master is SANDBOX_IMAGE_MAX_AGE_DAYS (default 7) past the image's source, since it rebuilds
# the multi-GB store layer. SANDBOX_IMAGE_REF=<ref> builds from another commit, e.g. HEAD.
set -euo pipefail

IMAGE="${SANDBOX_IMAGE:-nx-review-sandbox:latest}"
MAX_AGE=$(( ${SANDBOX_IMAGE_MAX_AGE_DAYS:-7} * 86400 ))
repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
ctx="$repo_root/tmp/review-sandbox-ctx"

ref="${SANDBOX_IMAGE_REF:-}"
if [ -z "$ref" ]; then
  remote=$(git -C "$repo_root" remote -v | awk '$2 ~ /[\/:]nrwl\/nx(\.git)?$/ { print $1; exit }')
  ref="${remote:-origin}/master"
fi
if ! git -C "$repo_root" rev-parse -q --verify "$ref^{commit}" >/dev/null; then
  echo "sandbox image: $ref not found, building from HEAD"
  ref=HEAD
fi

# Minimal context — never the repo root, which would ship node_modules/.git/dist (many GB)
# to the daemon. Every entry is load-bearing; the Dockerfile says what each omission breaks.
tree=$(git -C "$repo_root" ls-tree "$ref" -- \
  mise.toml package.json pnpm-lock.yaml pnpm-workspace.yaml patches tools/review-sandbox/Dockerfile)
inputs=$(printf '%s\n' "$tree" | git hash-object --stdin)
toolchain=$(printf '%s\n' "$tree" | awk -F'\t' '$2 == "mise.toml" || $2 ~ /Dockerfile$/' | git hash-object --stdin)
source_time=$(git -C "$repo_root" log -1 --format=%ct "$ref")

labels='{{with index .Config "Labels"}}'
labels+='{{index . "nx-review-sandbox.toolchain"}} {{index . "nx-review-sandbox.inputs"}} '
labels+='{{index . "nx-review-sandbox.source-time"}}{{end}}'
read -r have_toolchain have_inputs have_time \
  < <(docker image inspect -f "$labels" "$IMAGE" 2>/dev/null || true) || true
case "${have_time:-}" in '' | *[!0-9]*) have_time=0 ;; esac

if [ "${have_toolchain:-}" = "$toolchain" ] &&
   { [ "${have_inputs:-}" = "$inputs" ] || [ $(( source_time - have_time )) -lt "$MAX_AGE" ]; }; then
  echo "sandbox image up to date"
  exit 0
fi

rm -rf "$ctx"
mkdir -p "$ctx/patches"
# shellcheck disable=SC2046 # paths come from ls-tree and contain no spaces
git -C "$repo_root" archive "$ref" $(printf '%s\n' "$tree" | cut -f2) | tar -x -C "$ctx"

# Image ID before/after is exact, where grepping the log for "CACHED" is a guess.
before=$(docker images -q "$IMAGE" 2>/dev/null || true)

if docker build -t "$IMAGE" \
     --label "nx-review-sandbox.toolchain=$toolchain" \
     --label "nx-review-sandbox.inputs=$inputs" \
     --label "nx-review-sandbox.source-time=$source_time" \
     -f "$ctx/tools/review-sandbox/Dockerfile" "$ctx" \
     >"$ctx/build.log" 2>&1; then
  after=$(docker images -q "$IMAGE" 2>/dev/null || true)
  # Say something either way: a review that pauses here should be self-explanatory.
  if [ -n "$before" ] && [ "$before" = "$after" ]; then
    echo "sandbox image up to date"
  else
    echo "sandbox image rebuilt from $ref (${before:-none} -> $after)"
    # Fails while a host still runs the old image; the sandbox CLI reaps both later.
    if [ -n "$before" ] && [ "$(docker image inspect -f '{{len .RepoTags}}' "$before" 2>/dev/null)" = 0 ]; then
      docker rmi "$before" >/dev/null 2>&1 || true
    fi
  fi
  exit 0
fi

echo "sandbox image build FAILED — last 20 lines:"
tail -20 "$ctx/build.log"
exit 1
