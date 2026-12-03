# Troubleshooting

Logs: Windows `logs\` next to the `.bat` files (or in your `DATA_DIR`) · Linux `~/.local/share/mcp-a/logs/` · NAS `/opt/mcp-a/logs/` (+ `panel.log`, and the last lines on the control page) (`proxy.log`, `cloudflared.log`).

fnOS / NAS mode problems (password, port 3700 taken, "Cannot run commands on the NAS", updating, removal): see [`nas/README.md` §3](../nas/README.md#3-updating-removing-troubleshooting).

## Starting the bridge

| Symptom | Fix |
|---|---|
| Windows: “running scripts is disabled” | Start it with the `.bat` files (they pass `-ExecutionPolicy Bypass` for this one run). |
| Windows: SmartScreen “protected your PC” | *More info → Run anyway* — or right-click the zip before extracting → *Properties → Unblock*. |
| Windows: winget not found | Install *App Installer* from the Microsoft Store, or install Node.js LTS (≥ 22.12) and cloudflared manually, then start again. |
| `npm install failed` / `npm ci failed` | Check internet/proxy; run again with `-Update` (Windows) / `--update` (Linux). Corporate proxies need `npm config set proxy …`. |
| Linux: process `Killed` during install | Out of memory (small NAS/VM). Close other apps / containers and retry; the install needs ~500 MB RAM once. |
| `Cloudflare is rate-limiting quick tunnels (HTTP 429)` | The launcher already retried 3×. Wait 5–10 minutes and start again. |
| Own domain (`TUNNEL_TOKEN`) errors | See [custom-domain.md → Problems](custom-domain.md#problems). |
| `could not open the tunnel` | Firewall blocks outbound to Cloudflare (port 7844 UDP/TCP or 443). Try another network. |
| Port busy | The launcher picks the next free port automatically; or pass `-Port` / `--port`. With your own tunnel the port is fixed: close whatever uses it. |
| Linux: `already running` | `bash linux/start-mcp.sh status`, then `stop`. |

## Using the URL

| `mcpa` error | Meaning / fix |
|---|---|
| `bridge offline (HTTP 530)` or DNS error | Bridge closed, PC asleep, or network changed. Start the bridge again → **new URL**. Prevent sleep during long tasks (Windows: *Settings → System → Power*). |
| `HTTP 404 - wrong URL` | Copied an old or incomplete URL. Copy the current one from the window (Windows: it is in the clipboard). |
| `that does not look like an MCP-A URL` | The URL must be `https://<host>/mcp-<hex>`: a `….trycloudflare.com` name or your own domain. Copy the whole link. |
| `network hiccup …, retrying` | Normal right after a new URL is created (DNS propagation). Handled automatically. |
| `this bridge is in FILES mode` | Started with `START-MCP-FILES` / `files`. Restart with FULL if commands are needed. |
| `BLOCKED … safety policy` | The AI must ask you first. Answer yes/no in the chat. |
| Command runs until timeout, no output | It's waiting for input (a prompt). Kill it (`mcpa kill PID`) and use non-interactive flags. |
| Garbled non-English characters | Use `run` (forces UTF-8 output). For files, PowerShell 5.1 `Set-Content` defaults to ANSI — use `-Encoding UTF8` or `mcpa write`. |

## Checking by hand

```bash
curl -s https://<host>/healthz                           # → ok   (bridge + tunnel alive; no secret needed)
python3 agent/mcpa.py status                             # → reachable: yes
```

On the PC itself: `http://127.0.0.1:3006/healthz` should return `ok`.
