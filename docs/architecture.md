# Architecture

```
┌────────────── AI sandbox (Arena chat) ──────────────┐        ┌──────────────────── user's computer ────────────────────┐
│                                                      │        │                                                          │
│  agent/mcpa.py  ── MCP Streamable HTTP over HTTPS ───┼──▶ Cloudflare ──▶ cloudflared ──▶ MCP SuperAssistant proxy        │
│  (python, mcp SDK)                                   │   quick tunnel     (outbound only)   127.0.0.1:3006 /mcp-<secret>   │
│                                                      │        │                                   │ stdio                 │
└──────────────────────────────────────────────────────┘        │                     FULL: Desktop Commander (files+shell)│
                                                                │                     FILES: MCP filesystem server (dirs)   │
                                                                └──────────────────────────────────────────────────────────┘
```

## Components

| Piece | Where | What it does |
|---|---|---|
| `windows/Start-MCP.ps1` (+ `.bat`) | PC | Installs Node.js/cloudflared if missing (winget), installs the pinned packages with `npm ci` into the data folder (default: the folder with the `.bat` files / the repo root, so `runtime\` in place; `DATA_DIR` in the `.bat` or `-DataDir` to change; falls back to `%LOCALAPPDATA%\MCP-Bridge` if that folder is read-only), writes the MCP config, starts proxy + tunnel, shows/copies the URL, stops everything on Q / window close. |
| `linux/start-mcp.sh` | Linux / fnOS | Same, without root: downloads a private Node.js 22 (checksum verified) and `cloudflared` into `~/.local/share/mcp-a` when missing. Foreground (Ctrl+C) or `--detach` with `status` / `stop`. |
| `nas/panel.js` + `nas/docker-compose.yml` | NAS (Docker) | Password-protected control page on port 3700 (no dependencies; works behind a reverse proxy / Cloudflare Worker). **Start** installs the pinned packages into `/opt/mcp-a`, copies the container's Node.js there, starts the proxy and a quick tunnel **inside the container**, and launches Desktop Commander **on the host** with `nsenter -t 1 -m -u -i -n -p` (`privileged` + `pid: host`; same `/opt/mcp-a` path on both sides so the host can run it), as root or `runuser -l RUN_AS`, with a clean environment. **Stop** / auto-stop kills tunnel + proxy (+ its children). The compose file uses the stock `node:22-bookworm-slim` image and downloads `MCP-A-NAS.tar.gz` from the release named in `MCPA_VERSION` (`latest` = resolved on every container start, cached in `/opt/mcp-a/app/<tag>`). Unless `ALLOW_CHROME_DOWNLOAD=1`, the panel patches Desktop Commander's `dist/tools/pdf/markdown.js` (original kept as `.mcpa-orig`) so it never downloads Chrome. cloudflared gets `SSL_CERT_FILE` = Node's built-in CA list (+ the system/NAS list), because slim images have no `/etc/ssl/certs`. |
| `runtime/package.json` + lock | repo | Exact versions of the Node packages: proxy `@srbhptl39/mcp-superassistant-proxy`, `@wonderwhy-er/desktop-commander`, `@modelcontextprotocol/server-filesystem`. `puppeteer` is pinned via `overrides`, and its Chrome download is skipped (only used by the optional `write_pdf` tool). |
| MCP SuperAssistant proxy | PC | Runs the MCP server(s) over stdio and exposes them as one **Streamable HTTP** endpoint on `127.0.0.1` at a random path, plus `/healthz`. Tool names get a server prefix: `desktop-commander.start_process`, `filesystem.read_text_file`. |
| cloudflared quick tunnel | PC | Outbound-only connection to Cloudflare; gives a random `https://<words>.trycloudflare.com` hostname. No account, no open ports. |
| cloudflared own tunnel (optional) | PC / NAS | With `TUNNEL_TOKEN` (compose env, `.bat`, or `-TunnelToken`) the launcher runs `cloudflared tunnel --no-autoupdate run` instead, the token passed **only** in cloudflared's environment (removed from the launcher's env first, so the proxy and the AI's tools never see it; never on a command line or in a log). It reads the remote-managed ingress from cloudflared's log (`Updated to new configuration config="…"`), picks the public hostname whose service is `http://localhost\|127.0.0.1:<port>` (or `TUNNEL_HOSTNAME`), and fails with a Cloudflare how-to if there is none or it points elsewhere. The port is not bumped when busy. Start/Stop bring the tunnel on/offline; the `/mcp-<secret>` path is new on every Start. See [custom-domain.md](custom-domain.md). |
| `agent/mcpa.py` | AI sandbox | Single-file CLI for the agent. Keeps the session in `/tmp/mcpa`, hides the URL, adds safety guard, chunked/verified file transfer and long-process handling. |

## Secret URL

Each start generates 24 random bytes → `/mcp-<48 hex>` as the proxy's HTTP path. The proxy itself has **no authentication**; requests to any other path get 404. So the full URL is the credential. A restart creates a new secret and a new hostname.

## How `mcpa` does things

* **connect** – opens an MCP session, lists tools, detects mode (`start_process` present → FULL), then in FULL mode runs a short probe script (OS, user, host, admin, home, temp) and disables Desktop Commander telemetry. In FILES mode it calls `list_allowed_directories`. Result → `/tmp/mcpa/session.json` (0600).
* **run** – wraps the script: Windows → `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand <UTF-16LE base64>` (with UTF-8 output and no progress bars); Linux → `bash -c "$(printf %s <b64> | base64 -d)"`. Very long scripts are written to a temp file first. It calls Desktop Commander `start_process` (20 s wait), then `read_process_output` until `Process completed with exit code N`; the exit code becomes `mcpa`'s exit code. Every HTTP request stays well below Cloudflare's ~100 s limit.
* **upload** – base64 → `write_file` in 60 000-char chunks (`rewrite` then `append`; the proxy's JSON body limit is 100 kB) → decoded on the PC by a script (PowerShell `[Convert]::FromBase64String` / `base64 -d`), folders as `.tar.gz` (Windows 10+ ships `tar.exe`), SHA-256 compared.
* **download** – the PC encodes the file (or tars the folder) to base64 in a temp file, prints the SHA-256; `mcpa` reads it back with `read_file` paging and verifies.
* **FILES mode** – no shell, so `write`/`upload`/`download` move UTF-8 text directly through the filesystem server (`write_file`, `read_text_file`), with read-back verification.
* **Network resilience** – IPv4 is forced (many sandboxes have no IPv6 route). DNS lookups are retried and the last good IPv4 per host is cached in `/tmp/mcpa/dns-cache.json`, because freshly created trycloudflare names often fail to resolve for a while on some resolvers. Opening a session is retried on transient errors; tool calls are never retried automatically (they may not be idempotent).
* **Safety guard** – regex rules for risky actions (delete, uninstall, registry, services/system settings, power, disks, users/elevation, killing processes, git push/publish, outbound uploads, writes to system paths). A match → exit 3 + explanation; `--approved` after the user agrees. Reads of system locations are allowed.

## Limits

* Cloudflare quick tunnels (not own tunnels): no uptime guarantee, ~100 s per request, occasional HTTP 429 when creating many tunnels.
* Transfers ≤ 50 MB per call (≈ 1–2 MB/s).
* Desktop Commander runs commands as the user who started the bridge — no elevation.
