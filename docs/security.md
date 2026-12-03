# Security

MCP-A gives an AI the same power over your computer as you have at your keyboard, for as long as the bridge runs. This page explains what protects you and what doesn't.

## Threat model in one table

| Risk | Protection | What you should do |
|---|---|---|
| Someone else finds the URL | The secret path is 192 bits of randomness (48 hex chars); the hostname is random too. The proxy listens only on `127.0.0.1`, so nothing on your LAN or the internet can reach it except through that URL. | Treat the URL like a password. Paste it only into the chat. Close the bridge when done — the URL then stops working forever. |
| The AI does something harmful by mistake | `AGENTS.md` policy + `mcpa` safety guard: deleting, uninstalling, registry/system settings, system files, pushing, sending data out, killing programs → the AI must ask you first. | Read what the AI says it will do before saying “yes”. Use **FILES** mode when commands aren't needed. |
| The AI or URL leak persists | No service, no autostart, nothing runs after you close the window / Ctrl+C / `stop`. Every start = new secret. | Don't leave the bridge running unattended (especially with `--detach` on Linux). |
| Admin/root takeover | The bridge runs as your normal user. Windows: no admin needed. Linux: the launcher warns if started as root. | Don't run it as Administrator / with `sudo`. |
| NAS mode is root on purpose | `nas/docker-compose.yml` is `privileged` + `pid: host`: the AI's tools run **on the NAS as root** (that's the "full control" mode). The control page needs a password (sha-256 compared in constant time, session cookie `HttpOnly; SameSite=Strict`, `Secure` behind HTTPS, 5 wrong tries → 10 min lock, state-changing calls need a custom header). Nothing runs until **Start**; **Stop** or auto-stop (default 3 h) closes the tunnel. | Use a long `PANEL_PASSWORD`. Don't port-forward 3700 without it. Set `RUN_AS: "<user>"` to limit the AI to one NAS user. Press Stop when done. |
| Own-domain tunnel token (optional `TUNNEL_TOKEN`) | Given only to `cloudflared` (its environment): not logged, not on a command line, not in the environment of the proxy or the AI's tools. Only the hostname is fixed; the `/mcp-<secret>` path is still new on every Start, and Stop takes the tunnel offline. A FULL-mode AI could still read the `.bat` / compose file, like any other file of yours. | Use a tunnel made only for MCP-A ([custom-domain.md](custom-domain.md)). If the token leaks: Cloudflare → the tunnel → Refresh token. |
| Chrome control (Windows) | The AI drives **your own Chrome** via [chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp) `--autoConnect`: it only works after you enable `chrome://inspect/#remote-debugging` and click Allow, and only attaches when a browser tool is used. Its usage statistics, update check and CrUX lookups are off. In FILES mode `file://` and `view-source:` pages are blocked, so Chrome can't read files outside your folders. The AI must ask you in the chat before its first browser use each session (`mcpa` blocks the browser tools until you agree), and again before sending, buying, posting or changing account settings. | Remember the AI sees every site you're logged in to. Turn remote debugging off in `chrome://inspect` when you don't want it, or start with `-NoChrome`. |
| Eavesdropping | HTTPS from the AI sandbox to Cloudflare; cloudflared ↔ Cloudflare is an encrypted outbound tunnel. | — |
| Supply chain | Node packages pinned with a lockfile (`npm ci` verifies integrity hashes) and installed with `--ignore-scripts`, so no package install script ever runs. Node.js download on Linux is SHA-256 checked. cloudflared comes from winget / Cloudflare's GitHub releases. | Run `-Update` / `--update` only when you want new versions. |

## What the safety guard is — and isn't

`agent/mcpa.py` refuses commands that look risky until the user approves (`--approved`). It is a **seatbelt for honest mistakes**, not a security boundary: a determined program could do the same thing in a way no regex can see (for example a Python script that deletes files). The real boundaries are:

1. **You** – the bridge only runs while you let it.
2. **The mode** – FILES mode physically limits access to the folders you chose and cannot run commands.
3. **Your user account** – no admin/root rights.

## What Cloudflare sees

Quick tunnels pass through Cloudflare's network (TLS terminates at Cloudflare). Cloudflare's terms apply to account-less tunnels; they have no uptime guarantee. If you need more control, use your own Cloudflare tunnel and domain ([custom-domain.md](custom-domain.md)); `mcpa` accepts any `https://<host>/mcp-<hex>` link.

## Telemetry

Desktop Commander has optional telemetry; `mcpa connect` switches it off (`telemetryEnabled=false`) on first connect and reports that it did. MCP-A also starts it with `--no-onboarding`, so it never opens its marketing welcome page in your browser. Chrome control runs with `--no-usage-statistics`, `--no-performance-crux` and `CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1`, so it sends nothing to Google or npm.

## Cleaning up

* Windows: delete the MCP-A folder (and your `DATA_DIR`, if you set one; older versions used `%LOCALAPPDATA%\MCP-Bridge`). Node.js / cloudflared installed by winget can be removed with `winget uninstall OpenJS.NodeJS.LTS` / `winget uninstall Cloudflare.cloudflared` if you don't need them.
* Linux: `rm -rf ~/.local/share/mcp-a`.
* fnOS / NAS: delete the `mcp-a` Compose project in the Docker app, then the folder `/opt/mcp-a`.
* Desktop Commander keeps its config in `~/.claude-server-commander` (Windows: `%USERPROFILE%\.claude-server-commander`).

## Reporting a problem

Open an issue at <https://github.com/Hau04/MCP-A/issues> — **never include a bridge URL**.
