#!/usr/bin/env bash
# CI smoke test for the NAS (fnOS) mode: runs the REAL nas/docker-compose.yml on a Linux
# host with Docker and checks that Start gives the AI control of the HOST (not the container).
#   bash scripts/nas-smoke.sh [RUN_AS]     (needs: docker compose, sudo, curl, python3)
# Uses a locally built MCP-A-NAS.tar.gz. By default no tunnel (MCPA_NO_TUNNEL=1);
# SMOKE_TUNNEL=1 opens a REAL trycloudflare tunnel from inside the real image (catches e.g. missing
# CA certificates). A Cloudflare rate limit (429) there is only a warning; a TLS/x509 error fails.
# SMOKE_OWN_TUNNEL=1 sets a well-formed but FAKE TUNNEL_TOKEN: the real cloudflared must be refused by
# Cloudflare, Start must end with a clear error, and the token must never appear in a log/argv/other env.
set -euo pipefail
cd "$(dirname "$0")/.."
RUN_AS="${1:-}"
if [ "${SMOKE_TUNNEL:-0}" = 1 ] || [ "${SMOKE_OWN_TUNNEL:-0}" = 1 ]; then NO_TUNNEL=0; else NO_TUNNEL=1; fi
TT=""
if [ "${SMOKE_OWN_TUNNEL:-0}" = 1 ]; then
  TT="$(python3 -c 'import base64,json,os,uuid;print(base64.b64encode(json.dumps({"a":os.urandom(16).hex(),"t":str(uuid.uuid4()),"s":base64.b64encode(os.urandom(32)).decode()}).encode()).decode())')"
fi
B=http://127.0.0.1:3700
J="$(mktemp)"
PW=ci-password-123456
TOKEN="host-proof-$RANDOM$RANDOM"
fail() { echo "FAIL: $*" >&2; docker logs mcp-a 2>&1 | tail -40 >&2 || true; sudo tail -40 /opt/mcp-a/logs/proxy.log >&2 || true; exit 1; }

bash scripts/build-nas-tar.sh ci
sudo rm -rf /opt/mcp-a/app/ci && sudo mkdir -p /opt/mcp-a/app/ci
sudo tar -xzf dist/MCP-A-NAS.tar.gz -C /opt/mcp-a/app/ci --strip-components=1
echo "$TOKEN" | sudo tee /var/tmp/mcpa-host-proof >/dev/null      # exists ONLY on the host
sudo chmod 644 /var/tmp/mcpa-host-proof

cat > /tmp/mcpa-ci-override.yml <<YML
services:
  mcp-a:
    environment:
      MCPA_VERSION: "ci"
      PANEL_PASSWORD: "$PW"
      RUN_AS: "$RUN_AS"
      MCPA_NO_TUNNEL: "${NO_TUNNEL}"
      TUNNEL_TOKEN: "${TT}"
YML
docker compose -p mcpa-ci -f nas/docker-compose.yml -f /tmp/mcpa-ci-override.yml up -d
trap 'docker compose -p mcpa-ci -f nas/docker-compose.yml -f /tmp/mcpa-ci-override.yml down -t 5 >/dev/null 2>&1 || true' EXIT

for _ in $(seq 1 60); do curl -fs $B/healthz >/dev/null && break; sleep 2; done
curl -fs $B/healthz >/dev/null || fail "panel did not come up"
[ "$(curl -s -o /dev/null -w '%{http_code}' $B/api/status)" = 401 ] || fail "status should need login"
[ "$(curl -s -o /dev/null -w '%{http_code}' -d 'password=wrong' $B/login)" = 401 ] || fail "wrong password accepted"
[ "$(curl -s -c "$J" -o /dev/null -w '%{http_code}' -d "password=$PW" $B/login)" = 303 ] || fail "login failed"
[ "$(curl -s -b "$J" -o /dev/null -w '%{http_code}' -X POST $B/api/start)" = 403 ] || fail "start without X-MCPA header accepted"

curl -fs -b "$J" -H 'X-MCPA: 1' -d '{"autoStopMinutes":30}' $B/api/start >/dev/null || fail "start request"
if [ -n "$TT" ]; then
  T16="${TT:0:16}"; seen=0
  for _ in $(seq 1 100); do
    S="$(curl -s -b "$J" $B/api/status)"
    st="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["status"])' "$S")"
    # while cloudflared runs: of the processes the panel starts, only cloudflared may hold the token
    # (the panel's own /proc/PID/environ always shows the container env Docker started it with)
    for p in $(pgrep -f 'cloudflared|superassistant-proxy|desktop-commander' || true); do
      if sudo cat "/proc/$p/environ" 2>/dev/null | tr '\0' '\n' | grep -q "^TUNNEL_TOKEN=$T16"; then
        sudo grep -q cloudflared "/proc/$p/comm" || fail "token visible in the env of $(sudo cat "/proc/$p/comm")"
        seen=1
      fi
      if sudo cat "/proc/$p/cmdline" 2>/dev/null | tr '\0' ' ' | grep -q "$T16"; then fail "token on a command line"; fi
    done
    [ "$st" = error ] || [ "$st" = running ] && break
    sleep 3
  done
  [ "$st" = error ] || fail "a fake TUNNEL_TOKEN should end in an error, got: $st"
  E="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["error"])' "$S")"
  echo "panel error (expected): $E"
  grep -q 'Cloudflare refused TUNNEL_TOKEN' <<<"$E" || fail "unexpected error: $E"
  [ "$seen" = 1 ] || echo "::warning::cloudflared exited before its env could be checked"
  if sudo grep -rqF "$T16" /opt/mcp-a/logs; then fail "token written to a log"; fi
  if docker logs mcp-a 2>&1 | grep -qF "$T16"; then fail "token in the container log"; fi
  if pgrep -fa 'cloudflared tunnel|superassistant-proxy/dist|desktop-commander/dist'; then fail "processes left after the error"; fi
  echo "NAS own-tunnel smoke test OK"
  exit 0
fi
S=""
for _ in $(seq 1 100); do
  S="$(curl -s -b "$J" $B/api/status)"
  st="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["status"])' "$S")"
  [ "$st" = running ] && break
  if [ "$st" = error ]; then
    if [ "$NO_TUNNEL" = 0 ] && ! sudo grep -qiE 'x509|unknown authority|failed to verify' /opt/mcp-a/logs/cloudflared.log \
       && sudo grep -q '429' /opt/mcp-a/logs/cloudflared.log; then
      echo "::warning::Cloudflare rate-limited the CI quick tunnel (429) - no certificate errors, treating as pass"
      sudo grep -c 'x509' /opt/mcp-a/logs/cloudflared.log || true
      exit 0
    fi
    fail "start error: $(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["error"])' "$S")"
  fi
  sleep 3
done
[ "$st" = running ] || fail "did not reach running"
python3 - "$S" "$(hostname)" "$RUN_AS" <<'PY' || fail "host check"
import json, sys
d, host, run_as = json.loads(sys.argv[1]), sys.argv[2], sys.argv[3]
h = d["host"]; print("panel says host:", h)
assert h["hostname"] == host, f"tools run in {h['hostname']!r}, expected the host {host!r}"
assert (h["user"] == run_as) if run_as else (h["uid"] == 0), "wrong user"
PY
URL="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["url"])' "$S")"

# Talk MCP to the proxy from inside the container's network namespace, using the real agent CLI.
OUT="$(docker run --rm --network container:mcp-a -v "$PWD:/w:ro" -w /w -e MCPA_STATE_DIR=/tmp/s python:3.12-slim sh -c "
  pip install -q --disable-pip-version-check --root-user-action=ignore 'mcp>=1.9' httpx >/dev/null &&
  for i in 1 2 3 4 5 6; do python agent/mcpa.py connect '$URL' --force >/dev/null 2>&1 && break; sleep 10; done &&
  python agent/mcpa.py run -c 'cat /var/tmp/mcpa-host-proof; id -un; hostname'")" || fail "mcpa call: $OUT"
echo "$OUT"
grep -qx "$TOKEN" <<<"$OUT" || fail "AI could not read a host-only file"
grep -qx "${RUN_AS:-root}" <<<"$OUT" || fail "commands did not run as ${RUN_AS:-root}"

sudo grep -q 'MCP-A: Chrome download disabled' /opt/mcp-a/runtime/node_modules/@wonderwhy-er/desktop-commander/dist/tools/pdf/markdown.js \
  || fail "Desktop Commander's Chrome download was not disabled"
sleep 5
if sudo grep -q 'Downloading Chrome' /opt/mcp-a/logs/proxy.log; then fail "Desktop Commander still downloads Chrome"; fi

curl -fs -b "$J" -H 'X-MCPA: 1' -X POST $B/api/stop >/dev/null || fail "stop request"
sleep 2
[ "$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["status"])' "$(curl -s -b "$J" $B/api/status)")" = stopped ] || fail "not stopped"
# pid: host -> the host's process list includes the container's processes too
if pgrep -fa 'superassistant-proxy/dist|desktop-commander/dist'; then fail "processes left running after Stop"; fi
echo "NAS smoke test OK (RUN_AS='${RUN_AS}')"
