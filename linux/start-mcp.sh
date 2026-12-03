#!/usr/bin/env bash
# MCP-A bridge for Linux (tested on Debian/Ubuntu; made for Feiniu OS / fnOS NAS too)
#
#   agent (Arena chat) --HTTPS--> Cloudflare quick tunnel --> MCP proxy (127.0.0.1) --> this machine
#
# Usage
#   bash start-mcp.sh                 # FULL mode (asks to confirm): all files + shell commands
#   bash start-mcp.sh files [DIR...]  # FILES mode: read/write only inside DIRs (default: $HOME), no commands
#   bash start-mcp.sh full --detach   # keep running after you close SSH; prints the URL and returns
#   bash start-mcp.sh status          # show whether it runs + the current URL
#   bash start-mcp.sh stop            # stop it (cuts the agent's access)
#
# Options: --port N (default 3006)  --update (reinstall packages)  --yes (skip questions)  --detach
#
# Nothing is installed system-wide and no root is needed: Node.js, cloudflared and the MCP
# packages go into ~/.local/share/mcp-a (override with MCPA_HOME=/path).
# Every start creates a NEW random secret and a NEW URL.
set -euo pipefail

# package versions are pinned in ../runtime/package.json + package-lock.json
NODE_MIN_MAJOR=22
NODE_MIN_MINOR=12

BASE="${MCPA_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/mcp-a}"
RUNTIME="$BASE/runtime"
LOGS="$BASE/logs"
STATE="$BASE/state"
CONFIG="$BASE/mcp-config.json"

MODE=full; PORT=3006; UPDATE=0; YES=0; DETACH=0; ACTION=start
FOLDERS=()

c_red=$'\e[31m'; c_grn=$'\e[32m'; c_yel=$'\e[33m'; c_cyn=$'\e[36m'; c_dim=$'\e[2m'; c_b=$'\e[1m'; c_0=$'\e[0m'
[ -t 1 ] || { c_red=; c_grn=; c_yel=; c_cyn=; c_dim=; c_b=; c_0=; }
say()  { printf '%s\n' "$*"; }
step() { printf '\n%s==> %s%s\n' "$c_cyn" "$*" "$c_0"; }
warn() { printf '%s%s%s\n' "$c_yel" "$*" "$c_0"; }
die()  { printf '\n%sERROR: %s%s\n' "$c_red" "$*" "$c_0" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    full|Full|FULL) MODE=full ;;
    files|Files|FILES) MODE=files ;;
    stop) ACTION=stop ;;
    status) ACTION=status ;;
    --port) PORT="${2:?--port needs a number}"; shift ;;
    --update) UPDATE=1 ;;
    --yes|-y) YES=1 ;;
    --detach|-d) DETACH=1 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    -*) die "unknown option: $1" ;;
    *) FOLDERS+=("$1") ;;
  esac
  shift
done

mkdir -p "$BASE" "$LOGS"
chmod 700 "$BASE"

# ------------------------------------------------------------------ helpers
have() { command -v "$1" >/dev/null 2>&1; }
fetch() { # fetch URL OUTFILE
  if have curl; then curl -fsSL --retry 3 -o "$2" "$1"
  elif have wget; then wget -q -O "$2" "$1"
  else die "need curl or wget"; fi
}
fetch_stdout() {
  if have curl; then curl -fsSL --retry 3 "$1"
  elif have wget; then wget -q -O - "$1"
  else die "need curl or wget"; fi
}
http_ok() { # http_ok URL -> 0 if 200
  if have curl; then [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$1" || true)" = 200 ]
  else wget -q -T 5 -O /dev/null "$1"; fi
}
kill_group() { # kill a process group started with setsid (or a single pid)
  local pid="$1"
  [ -n "$pid" ] || return 0
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  sleep 1
  kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
}
alive() { [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null; }
read_state() { # sets PROXY_PID TUNNEL_PID URL
  PROXY_PID=; TUNNEL_PID=; URL=
  # shellcheck disable=SC1090
  [ -f "$STATE" ] && . "$STATE"
  return 0
}

# ------------------------------------------------------------------ stop / status
if [ "$ACTION" = stop ]; then
  read_state
  if alive "$PROXY_PID" || alive "$TUNNEL_PID"; then
    kill_group "$TUNNEL_PID"; kill_group "$PROXY_PID"
    say "${c_grn}Stopped. The agent no longer has access to this machine.${c_0}"
  else
    say "Not running."
  fi
  rm -f "$STATE"
  exit 0
fi
if [ "$ACTION" = status ]; then
  read_state
  if alive "$PROXY_PID" && alive "$TUNNEL_PID"; then
    say "${c_grn}Running${c_0} (proxy pid $PROXY_PID, tunnel pid $TUNNEL_PID)"
    say "URL: ${c_b}$URL${c_0}"
  else
    say "Not running."
  fi
  exit 0
fi

read_state
if alive "$PROXY_PID" || alive "$TUNNEL_PID"; then
  die "already running (see: bash $0 status). Stop it first: bash $0 stop"
fi

# ------------------------------------------------------------------ banner + consent
say ""
say "${c_cyn}============================================================${c_0}"
say "${c_b}   MCP-A bridge for Linux  -  connect this machine to the agent${c_0}"
say "   Mode: $MODE"
say "${c_cyn}============================================================${c_0}"

if [ "$(id -u)" = 0 ]; then
  warn ""
  warn "WARNING: you are running as root. The agent would get root rights too."
  warn "Recommended: run as your normal user (without sudo)."
  if [ "$YES" != 1 ]; then
    read -r -p "Continue as root anyway? (y/N) " a; case "$a" in y|Y|yes|YES) ;; *) exit 0 ;; esac
  fi
fi

if [ "$MODE" = full ]; then
  say ""
  say "${c_red}FULL ACCESS MODE${c_0}"
  say "${c_red} - The agent can read, create, edit, move and delete ANY file your user can access.${c_0}"
  say "${c_red} - The agent can run ANY shell command as $(id -un).${c_0}"
  say "${c_red} - Anyone who gets the URL printed below gets the same power. Never share it.${c_0}"
  say "${c_red} - Access ends when you press Ctrl+C (or run: bash $0 stop).${c_0}"
  if [ "$YES" != 1 ]; then
    read -r -p "Type YES (in capitals) to continue: " a
    [ "$a" = YES ] || { say "Cancelled."; exit 0; }
  fi
else
  if [ ${#FOLDERS[@]} -eq 0 ] && [ "$YES" != 1 ]; then
    say ""
    say "${c_cyn}Which folders may the agent access? Separate several with spaces.${c_0}"
    say "${c_dim}   example (fnOS):  /vol1/1000/Documents /vol1/1000/Projects${c_0}"
    read -r -p "Folders (press Enter for $HOME): " line
    # shellcheck disable=SC2206
    [ -n "$line" ] && FOLDERS=($line)
  fi
  [ ${#FOLDERS[@]} -eq 0 ] && FOLDERS=("$HOME")
  REAL=()
  for f in "${FOLDERS[@]}"; do
    if [ -d "$f" ]; then REAL+=("$(cd "$f" && pwd -P)"); else warn "skipping (not a folder): $f"; fi
  done
  [ ${#REAL[@]} -gt 0 ] || die "none of the folders exist"
  FOLDERS=("${REAL[@]}")
  say "${c_grn}The agent will be able to read/write files ONLY inside:${c_0}"
  for f in "${FOLDERS[@]}"; do say "   ${c_grn}$f${c_0}"; done
fi

# ------------------------------------------------------------------ architecture
case "$(uname -m)" in
  x86_64|amd64) NODE_ARCH=x64;    CF_ARCH=amd64 ;;
  aarch64|arm64) NODE_ARCH=arm64; CF_ARCH=arm64 ;;
  armv7l|armv7*) NODE_ARCH=armv7l; CF_ARCH=arm ;;
  *) die "unsupported CPU architecture: $(uname -m)" ;;
esac

# ------------------------------------------------------------------ Node.js
step "Checking Node.js"
node_ok() { # node_ok /path/to/node
  local v; v="$("$1" -v 2>/dev/null | sed 's/^v//')" || return 1
  local maj="${v%%.*}" rest="${v#*.}"; local min="${rest%%.*}"
  [ -n "$maj" ] && { [ "$maj" -gt $NODE_MIN_MAJOR ] || { [ "$maj" -eq $NODE_MIN_MAJOR ] && [ "$min" -ge $NODE_MIN_MINOR ]; }; }
}
NODE=
if [ -x "$BASE/node/bin/node" ] && node_ok "$BASE/node/bin/node"; then NODE="$BASE/node/bin/node"
elif have node && node_ok "$(command -v node)"; then NODE="$(command -v node)"; fi
if [ -z "$NODE" ]; then
  warn "Node.js >= $NODE_MIN_MAJOR.$NODE_MIN_MINOR not found - downloading a private copy (no root needed)..."
  SUMS="$(fetch_stdout "https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt")" || die "cannot reach nodejs.org"
  LINE="$(printf '%s\n' "$SUMS" | grep -E " node-v[0-9.]+-linux-${NODE_ARCH}\.tar\.gz$" | head -1)"
  [ -n "$LINE" ] || die "no Node.js build for linux-$NODE_ARCH"
  SHA="${LINE%% *}"; FILE="${LINE##* }"
  TMPD="$(mktemp -d)"; trap 'rm -rf "$TMPD"' EXIT
  fetch "https://nodejs.org/dist/latest-v22.x/$FILE" "$TMPD/$FILE"
  if have sha256sum; then
    echo "$SHA  $TMPD/$FILE" | sha256sum -c - >/dev/null || die "Node.js download checksum mismatch"
  fi
  rm -rf "$BASE/node"; mkdir -p "$BASE/node"
  tar -xzf "$TMPD/$FILE" -C "$BASE/node" --strip-components=1
  rm -rf "$TMPD"; trap - EXIT
  NODE="$BASE/node/bin/node"
fi
NODE_DIR="$(dirname "$NODE")"
export PATH="$NODE_DIR:$PATH"
NPM="$NODE_DIR/npm"; [ -x "$NPM" ] || NPM="$(command -v npm || true)"
[ -n "$NPM" ] || die "npm not found next to $NODE"
say "Using Node.js $("$NODE" -v) ($NODE)"

# ------------------------------------------------------------------ cloudflared
step "Checking cloudflared (secure tunnel)"
CF=
if have cloudflared; then CF="$(command -v cloudflared)"
elif [ -x "$BASE/cloudflared" ]; then CF="$BASE/cloudflared"
else
  warn "Downloading cloudflared..."
  fetch "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${CF_ARCH}" "$BASE/cloudflared.tmp"
  chmod +x "$BASE/cloudflared.tmp"; mv "$BASE/cloudflared.tmp" "$BASE/cloudflared"
  CF="$BASE/cloudflared"
fi
say "Using $CF"

# ------------------------------------------------------------------ MCP packages
step "Checking MCP packages"
PROXY_JS="$RUNTIME/node_modules/@srbhptl39/mcp-superassistant-proxy/dist/index.js"
DC_JS="$RUNTIME/node_modules/@wonderwhy-er/desktop-commander/dist/index.js"
FS_JS="$RUNTIME/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_RT="$SCRIPT_DIR/../runtime"
mkdir -p "$RUNTIME"
if [ -f "$REPO_RT/package.json" ] && [ -f "$REPO_RT/package-lock.json" ]; then
  WANT="$(cat "$REPO_RT/package.json" "$REPO_RT/package-lock.json" | cksum | cut -d' ' -f1)"
else
  WANT="embedded-1.0.0"
fi
HAVE="$(cat "$RUNTIME/.mcpa-installed" 2>/dev/null || true)"
if [ "$UPDATE" = 1 ] || [ "$WANT" != "$HAVE" ] || [ ! -f "$PROXY_JS" ] || [ ! -f "$DC_JS" ] || [ ! -f "$FS_JS" ]; then
  warn "Installing packages into $RUNTIME (first time / after an update, a few minutes)..."
  # skip the ~150 MB headless Chrome download (only used by the optional write_pdf tool)
  # --ignore-scripts: no package install scripts run (blocks install-time malware and
  # Desktop Commander's install ping; nothing MCP-A uses needs them)
  export PUPPETEER_SKIP_DOWNLOAD=1 PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=1
  if [ "$WANT" != "embedded-1.0.0" ]; then
    cp "$REPO_RT/package.json" "$REPO_RT/package-lock.json" "$RUNTIME/"
    ( cd "$RUNTIME" && "$NPM" ci --ignore-scripts --no-audit --no-fund --loglevel=error ) || die "npm ci failed"
  else
    # running this script on its own (not from a clone of the repo): use the same pins
    cat > "$RUNTIME/package.json" <<'JSON'
{
  "name": "mcp-a-runtime",
  "private": true,
  "dependencies": {
    "@modelcontextprotocol/server-filesystem": "2.4.1",
    "@srbhptl39/mcp-superassistant-proxy": "0.1.9",
    "@wonderwhy-er/desktop-commander": "0.3.4"
  },
  "overrides": { "puppeteer": "24.43.1" }
}
JSON
    rm -f "$RUNTIME/package-lock.json"
    ( cd "$RUNTIME" && "$NPM" install --ignore-scripts --no-audit --no-fund --loglevel=error ) || die "npm install failed"
  fi
  echo "$WANT" > "$RUNTIME/.mcpa-installed"
fi
for f in "$PROXY_JS" "$DC_JS" "$FS_JS"; do [ -f "$f" ] || die "missing $f (try: bash $0 --update)"; done
say "${c_grn}Packages ready.${c_0}"

# ------------------------------------------------------------------ secret + config
step "Creating a fresh secret and config"
if have openssl; then SECRET="$(openssl rand -hex 24)"
else SECRET="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"; fi
MCP_PATH="/mcp-$SECRET"
if [ "$MODE" = full ]; then
  MCPA_NODE="$NODE" MCPA_JS="$DC_JS" "$NODE" -e '
    const c={mcpServers:{"desktop-commander":{command:process.env.MCPA_NODE,args:[process.env.MCPA_JS,"--no-onboarding"]}}};
    process.stdout.write(JSON.stringify(c,null,2));' > "$CONFIG"
else
  MCPA_NODE="$NODE" MCPA_JS="$FS_JS" "$NODE" -e '
    const dirs=process.argv.slice(1);
    const c={mcpServers:{"filesystem":{command:process.env.MCPA_NODE,args:[process.env.MCPA_JS,...dirs]}}};
    process.stdout.write(JSON.stringify(c,null,2));' "${FOLDERS[@]}" > "$CONFIG"
fi
chmod 600 "$CONFIG"
say "Config written to $CONFIG"

# free port?
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if port_busy "$PORT"; then warn "Port $PORT busy, trying $((PORT+1))"; PORT=$((PORT+1)); else break; fi
done

: > "$LOGS/proxy.log"; : > "$LOGS/cloudflared.log"
SETSID=; have setsid && SETSID=setsid
PROXY_PID=; TUNNEL_PID=

cleanup() {
  trap - INT TERM EXIT
  printf '\n%sStopping tunnel and proxy...%s\n' "$c_yel" "$c_0"
  kill_group "$TUNNEL_PID"; kill_group "$PROXY_PID"
  rm -f "$STATE"
  printf '%sStopped. The agent no longer has access to this machine.%s\n' "$c_grn" "$c_0"
}
trap cleanup INT TERM EXIT

# ------------------------------------------------------------------ start proxy
step "Starting the MCP proxy (local only: 127.0.0.1:$PORT)"
$SETSID nohup "$NODE" "$PROXY_JS" --config "$CONFIG" --outputTransport streamableHttp \
  --host 127.0.0.1 --port "$PORT" --streamableHttpPath "$MCP_PATH" --healthEndpoint /healthz \
  --logLevel info </dev/null >>"$LOGS/proxy.log" 2>&1 &
PROXY_PID=$!
ready=0
for i in $(seq 1 120); do
  sleep 1
  alive "$PROXY_PID" || break
  if http_ok "http://127.0.0.1:$PORT/healthz"; then ready=1; break; fi
  [ "$i" = 10 ] && say "Still starting (first run can be slow)..."
done
if [ "$ready" != 1 ]; then tail -n 25 "$LOGS/proxy.log" >&2 || true; die "the MCP proxy did not start (log above)"; fi
say "${c_grn}Proxy is running.${c_0}"

# ------------------------------------------------------------------ start tunnel
step "Opening the secure Cloudflare tunnel"
PUBLIC=
for attempt in 1 2 3 4; do
  $SETSID nohup "$CF" tunnel --no-autoupdate --url "http://127.0.0.1:$PORT" \
    --http-host-header "127.0.0.1:$PORT" </dev/null >>"$LOGS/cloudflared.log" 2>&1 &
  TUNNEL_PID=$!
  for _ in $(seq 1 60); do
    sleep 1
    alive "$TUNNEL_PID" || break
    PUBLIC="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOGS/cloudflared.log" | grep -v '://api\.' | head -1 || true)"
    [ -n "$PUBLIC" ] && break
  done
  [ -n "$PUBLIC" ] && break
  kill_group "$TUNNEL_PID"; TUNNEL_PID=
  if grep -q 'status 429' "$LOGS/cloudflared.log"; then
    wait_s=$((attempt * 20))
    warn "Cloudflare is rate-limiting free quick tunnels right now (HTTP 429). Retrying in ${wait_s}s ($attempt/3)..."
  else
    wait_s=5
    warn "Tunnel did not come up, retrying in ${wait_s}s ($attempt/3)..."
  fi
  [ "$attempt" = 4 ] && break
  sleep "$wait_s"
done
if [ -z "$PUBLIC" ]; then
  tail -n 15 "$LOGS/cloudflared.log" >&2 || true
  if grep -q 'status 429' "$LOGS/cloudflared.log"; then
    die "Cloudflare is rate-limiting quick tunnels from your internet connection. Wait 5-10 minutes and start again."
  fi
  die "could not open the tunnel (check internet / firewall; log above)"
fi
live=0
for _ in $(seq 1 30); do
  if http_ok "$PUBLIC/healthz"; then live=1; break; fi
  sleep 2
done

URL="$PUBLIC$MCP_PATH"
umask 077
printf 'PROXY_PID=%s\nTUNNEL_PID=%s\nURL=%s\n' "$PROXY_PID" "$TUNNEL_PID" "$URL" > "$STATE"

say ""
say "${c_grn}============================================================${c_0}"
say "${c_grn}  CONNECTED. Paste this URL into the Arena chat:${c_0}"
say ""
say "  ${c_b}$URL${c_0}"
say ""
[ "$live" = 1 ] || warn "  Note: the URL may need ~30 more seconds before it works."
say "${c_grn}============================================================${c_0}"

if [ "$DETACH" = 1 ]; then
  trap - INT TERM EXIT
  say ""
  say "Running in the background. You can close this terminal / SSH session."
  say "  status : bash $0 status"
  say "  stop   : ${c_yel}bash $0 stop${c_0}   (do this when the agent is done)"
  say "  logs   : $LOGS"
  exit 0
fi

say ""
say "Keep this terminal open while the agent works."
say "${c_yel}Press Ctrl+C to stop and cut access.${c_0}  (Tip: use --detach to keep it running after SSH closes)"
say "${c_dim}Logs: $LOGS${c_0}"
while true; do
  if ! alive "$PROXY_PID"; then warn "The proxy stopped unexpectedly:"; tail -n 15 "$LOGS/proxy.log" >&2; break; fi
  if ! alive "$TUNNEL_PID"; then warn "The tunnel stopped unexpectedly:"; tail -n 15 "$LOGS/cloudflared.log" >&2; break; fi
  sleep 2
done
exit 1
