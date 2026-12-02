#!/usr/bin/env bash
# MCP-A agent bootstrap - run this ONCE in a fresh AI sandbox (e.g. an Arena.ai Agent Mode workspace).
#   bash agent/bootstrap.sh
# Installs the Python packages the client needs and checks that agent/mcpa.py works.
# Safe to run again (it only installs what is missing).
set -euo pipefail
cd "$(dirname "$0")"

PY="${PYTHON:-python3}"
command -v "$PY" >/dev/null 2>&1 || { echo "python3 not found" >&2; exit 1; }

"$PY" - <<'EOF' || exit 1
import sys
if sys.version_info < (3, 10):
    sys.exit(f"Python 3.10+ needed, found {sys.version.split()[0]}")
EOF

if "$PY" -c "import mcp, httpx" >/dev/null 2>&1; then
  echo "mcp + httpx already installed"
else
  echo "Installing python packages: mcp httpx ..."
  if ! "$PY" -m pip install --quiet --disable-pip-version-check "mcp>=1.9" httpx 2>/tmp/mcpa-pip.log; then
    # PEP 668 "externally managed" environments
    "$PY" -m pip install --quiet --disable-pip-version-check --user --break-system-packages "mcp>=1.9" httpx \
      || { cat /tmp/mcpa-pip.log >&2; echo "pip install failed" >&2; exit 1; }
  fi
fi

"$PY" -c "import mcp, httpx; from importlib.metadata import version; print('mcp', version('mcp'), '| httpx', httpx.__version__)"
"$PY" mcpa.py --version
echo
echo "Ready. Next: ask the user to start the bridge on their PC and paste the URL, then run:"
echo "  python3 agent/mcpa.py connect '<URL>'"
