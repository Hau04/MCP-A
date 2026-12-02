#!/usr/bin/env bash
# Build the NAS release asset:  dist/MCP-A-NAS.tar.gz
#   bash scripts/build-nas-tar.sh [VERSION]      (VERSION defaults to "dev")
#
# Layout (what nas/docker-compose.yml downloads and runs):
#   MCP-A-NAS/
#     nas/panel.js  nas/docker-compose.yml  nas/README.md
#     runtime/package.json  runtime/package-lock.json
#     VERSION  LICENSE
# Used by .github/workflows/release.yml; works the same locally.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION="${1:-dev}"
NAME="MCP-A-NAS"
OUT="dist/$NAME.tar.gz"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

D="$STAGE/$NAME"
mkdir -p "$D/nas" "$D/runtime"
cp nas/panel.js nas/docker-compose.yml nas/README.md "$D/nas/"
cp runtime/package.json runtime/package-lock.json "$D/runtime/"
cp LICENSE "$D/LICENSE"
printf '%s\n' "$VERSION" > "$D/VERSION"

node --check "$D/nas/panel.js"

mkdir -p dist
tar -czf "$OUT" --owner=0 --group=0 --numeric-owner -C "$STAGE" "$NAME"
echo "built $OUT ($(stat -c %s "$OUT") bytes)"
