#!/usr/bin/env bash
# Build the Windows release asset:  dist/MCP-A-Windows.zip
#   bash scripts/build-windows-zip.sh [VERSION]      (VERSION defaults to "dev")
#
# Zip layout (everything the Windows launcher needs, nothing else):
#   MCP-A-Windows/
#     START-MCP-FULL.bat  START-MCP-FILES.bat  Start-MCP.ps1  Restart-MCP.ps1
#     runtime/package.json  runtime/package-lock.json
#     runtime-chrome/package.json  runtime-chrome/package-lock.json   (Chrome control, Windows only)
#     extras/catalog.json  extras/seeds/*.json   (on-demand PowerPoint/Excel/Gemini: what to download + tool lists)
#     README - START HERE.txt  LICENSE.txt  VERSION.txt
# Used by .github/workflows/release.yml; works the same locally.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION="${1:-dev}"
NAME="MCP-A-Windows"
OUT="dist/$NAME.zip"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

crlf() { # copy a text file with CRLF line endings (works whether the source is LF or CRLF)
  sed 's/\r$//; s/$/\r/' "$1" > "$2"
}

D="$STAGE/$NAME"
mkdir -p "$D/runtime" "$D/runtime-chrome" "$D/runtime-edge"
crlf windows/START-MCP-FULL.bat  "$D/START-MCP-FULL.bat"
crlf windows/START-MCP-FILES.bat "$D/START-MCP-FILES.bat"
crlf windows/Start-MCP.ps1       "$D/Start-MCP.ps1"
crlf windows/Restart-MCP.ps1     "$D/Restart-MCP.ps1"
cp windows/mcp-idle-bridge.js    "$D/mcp-idle-bridge.js"
crlf windows/README.txt          "$D/README - START HERE.txt"
crlf LICENSE                     "$D/LICENSE.txt"
cp runtime/package.json runtime/package-lock.json "$D/runtime/"
cp windows/runtime-chrome/package.json windows/runtime-chrome/package-lock.json "$D/runtime-chrome/"
cp windows/runtime-edge/package.json windows/runtime-edge/package-lock.json "$D/runtime-edge/"
mkdir -p "$D/extras/seeds"
cp windows/extras/catalog.json "$D/extras/"
cp windows/extras/seeds/*.json "$D/extras/seeds/"
printf 'MCP-A for Windows %s\r\nhttps://github.com/Hau04/MCP-A\r\n' "$VERSION" > "$D/VERSION.txt"

# sanity: Windows PowerShell 5.1 needs ASCII scripts
if LC_ALL=C grep -nP '[^\x00-\x7F]' "$D"/*.ps1 "$D"/*.bat "$D"/*.txt; then
  echo "non-ASCII characters found (break Windows PowerShell 5.1)" >&2
  exit 1
fi

mkdir -p dist
rm -f "$OUT"
# fixed timestamps -> same input gives the same zip
find "$STAGE" -exec touch -h -d '2026-01-01 00:00:00' {} +
( cd "$STAGE" && find "$NAME" -print | LC_ALL=C sort | zip -X -q -9 "$OLDPWD/$OUT" -@ )
echo "built $OUT ($(wc -c < "$OUT") bytes)"
unzip -l "$OUT"
