#!/bin/sh
set -eu

workspace_dir=$(CDPATH= cd "$(dirname "$0")" && pwd)

exec codex -C "$workspace_dir" \
    --sandbox workspace-write \
    -c sandbox_workspace_write.network_access=true \
    "$@"
