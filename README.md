# MCP-A

**Let an AI agent (Arena.ai Agent Mode, WorkBuddy AI, or any Streamable HTTP MCP client) work on your own computer — Windows PC or Linux / Feiniu OS (fnOS) NAS — safely, and only while you allow it.**

You start a small bridge on your computer. It prints a secret link. You paste the link into the chat. The AI can then read and edit files and run commands for you. Close the bridge and the access is gone.

```
AI chat sandbox ──HTTPS──▶ Cloudflare tunnel ──▶ bridge on your PC (127.0.0.1 only) ──▶ your files / terminal
```

> 🤖 **AI agents:** read [`AGENTS.md`](AGENTS.md) first.

---

## Contents

- [What you need](#what-you-need)
- [Windows](#windows)
- [Docker](#docker)
- [Linux with a terminal](#linux-with-a-terminal)
- [Using it in a new Arena chat](#using-it-in-a-new-arena-chat)
- [Using it in WorkBuddy AI](#using-it-in-workbuddy-ai)
- [Two modes](#two-modes)
- [What the AI will and won't do on its own](#what-the-ai-will-and-wont-do-on-its-own)
- [Stopping](#stopping)

## What you need

- **Windows 10/11** (with *winget*, built in on current Windows), or **Linux** on x86-64 / ARM64 (Debian, Ubuntu, Feiniu OS / fnOS, …).
- An internet connection. **No account, no port forwarding, no admin rights** needed.
- The launcher installs what is missing on first start, in your user folder only:
  Node.js (≥ 22.12), `cloudflared` and the MCP packages (pinned versions).

## Windows

**Option A — download the release (easiest, no git needed)**

1. Download **[MCP-A-Windows.zip](https://github.com/Hau04/MCP-A/releases/latest/download/MCP-A-Windows.zip)** (always the newest version — all versions are on the [Releases page](https://github.com/Hau04/MCP-A/releases)).
2. Right-click the zip → **Extract All** (e.g. to `Documents\MCP-A-Windows`). Don't run the files from inside the zip.

**Option B — clone the repo**

```powershell
gh repo clone Hau04/MCP-A      # or: git clone https://github.com/Hau04/MCP-A.git
```
The launchers are in the `windows` folder.

**Then (both options)**

1. **Double-click**:
   - `START-MCP-FULL.bat` — the AI can use all your files and run commands, **or**
   - `START-MCP-FILES.bat` — the AI can only read/write files in folders you choose.
2. Full mode asks you to type **`YES`**. The first start takes a few minutes (installs Node.js / cloudflared with winget — click *Yes* if Windows asks).
3. A green box shows the link — it is **already copied to your clipboard**:
   `https://some-random-words.trycloudflare.com/mcp-3f9c…`
4. Paste it into the Arena chat. Keep the window open while the AI works.
5. Press **Q** (or close the window) to cut access.

**Chrome control (Windows):** both modes also let the AI use **your own Chrome** (your tabs and logins, in a normal window) when a task needs a browser. The AI **asks you in the chat first** (once each time you start the bridge) and can't use Chrome until you say yes. One-time setup: open `chrome://inspect/#remote-debugging` in Chrome, turn it on, and click **Allow** when Chrome asks. Once allowed, the AI can see every site you are logged in to — start with `-NoChrome` if you never want that.

**Edge control (Windows):** the same applies to **your Microsoft Edge** via Microsoft's Playwright MCP (`-browser=msedge`, no extra download). It is on by default — start with `-NoEdge` to disable it, or `-EdgeCdp http://localhost:9222` to drive an Edge you started with `--remote-debugging-port=9222`. The AI still asks you first, once per session.

**PowerPoint, Excel and Gemini tools (Windows, FULL mode):** nothing is installed up front. The first time the AI calls one of these tools, MCP-A downloads just that package from this repo's [`extras-v1` release](https://github.com/Hau04/MCP-A/releases/tag/extras-v1) and checks it against a pinned SHA-256. Before the first download the AI asks you **which folder to store them in**. A copy you installed yourself (via `-ExtraServers`) is used instead. Use `-NoExtras` to turn them off. See [`docs/extras.md`](docs/extras.md).

If Windows SmartScreen warns about the `.bat`, choose *More info → Run anyway* (it only starts `Start-MCP.ps1` next to it — read it if you like). To avoid the warning for a downloaded zip: right-click it → *Properties* → tick *Unblock* before extracting.

Advanced (PowerShell):
```powershell
powershell -ExecutionPolicy Bypass -File windows\Start-MCP.ps1 -Mode Files -Folders "C:\Users\me\Documents","D:\Projects"
#   -Port 3006   -Update (reinstall packages)   -Yes (skip questions)   -NoChrome (no Chrome control)
#   -NoEdge (no Edge control)   -EdgeCdp http://localhost:9222 (drive a running Edge)
#   -NoExtras (no on-demand PowerPoint/Excel/Gemini)   -ExtraServers C:\path\servers.json
#   -LocalOnly (skip Cloudflare tunnel; 127.0.0.1 only for WorkBuddy / local MCP clients)
```
Everything (packages, logs, settings) is kept **in the same folder as the `.bat` files**: `runtime\`, `logs\` and `mcp-config.json`. To use another folder, open the `.bat` file in Notepad and set `set "DATA_DIR=D:\MCP-A-data"`, or pass `-DataDir`. To remove everything, delete the folder.

**Own domain:** to get `https://mcp.your-domain.com/mcp-…` instead of a random trycloudflare link, see [`docs/custom-domain.md`](docs/custom-domain.md). The same applies to Docker.

**Keep the same link:** set `set "KEEP_LINK=1"` in the `.bat` (or `-KeepLink`) and every start reuses the same `/mcp-…` secret. It is saved encrypted for your Windows user in `link-secret.dat`. Start once with `-NewLink` (or delete that file) for a fresh one, and set `KEEP_LINK=0` again to forget it. With your own domain the **whole link** then stays the same. A trycloudflare address still changes on every start.

**Restart without a new link:** `Restart-MCP.ps1` (next to the `.bat` files) stops the running bridge and starts it again with the **same link**, e.g. after changing settings. Run `powershell -ExecutionPolicy Bypass -File Restart-MCP.ps1 -Check` to see what it would do. An AI agent can do this for you with `mcpa restart`, but only after you say yes. Everything the bridge started (tools, MCP-owned browser windows, running commands) restarts too.

**Updating:** download the newest zip and replace the folder (or `git pull` / `gh repo sync` in a clone). The next start reinstalls the packages once.

## Docker

This mode needs no SSH and no terminal. It is a password-protected control page on your NAS (port **3700**), with a **Start** and a **Stop** button, just like the Windows window.

1. In fnOS go to **Docker → Compose → 新增项目 / Add project**. Choose **创建 docker-compose.yml / Create docker-compose.yml** and paste [`nas/docker-compose.yml`](nas/docker-compose.yml). Change `PANEL_PASSWORD`, tick **Start after creating**, then click OK.
2. Open `http://<NAS-IP>:3700`, log in, and press **Start**. A temporary `https://….trycloudflare.com/mcp-…` link appears. Paste it into a new chat.
3. Press **Stop** when the AI is done. The link dies, and the next Start creates a new one.

By default the AI gets **full control of the NAS (root)**. The compose file's `privileged: true` + `pid: host` let the panel start the AI's tools on the NAS itself, so you don't need to set anything else. Set `RUN_AS: "<fnOS user>"` to limit it to one user. You can also open the page through your own domain or reverse proxy.

Full guide, troubleshooting and removal: **[`nas/README.md`](nas/README.md)**.

## Linux with a terminal

This is the alternative for any Linux machine you can log in to, including fnOS with SSH switched on (*System settings → SSH*, 系统设置 → SSH). On fnOS your files are under `/vol1/1000/…` (`1000` = the first admin; other users have their own number).

```bash
git clone https://github.com/Hau04/MCP-A.git && cd MCP-A
#   (no git? curl -L https://github.com/Hau04/MCP-A/archive/refs/heads/main.tar.gz | tar xz && cd MCP-A-main)

bash linux/start-mcp.sh                          # FULL mode — type YES
bash linux/start-mcp.sh files /vol1/1000/Docs    # FILES mode — only these folders
```

- The link is printed in a green box — paste it into the chat.
- **Ctrl+C** stops it.
- Want it to keep running after you close SSH? Add `--detach`, then later:
  `bash linux/start-mcp.sh status` (shows the link again) and `bash linux/start-mcp.sh stop`.
- **Run it as your normal user, not with sudo** — the AI gets exactly the rights of the user who starts it.
- Everything goes to `~/.local/share/mcp-a` (Node.js, cloudflared, packages, logs). Delete that folder to remove it.
- Options: `--port N`, `--update`, `--yes`.

## Using it in a new Arena chat

A new chat knows nothing about MCP-A. Paste this as your first message (fill in your task):

```text
Clone https://github.com/Hau04/MCP-A into your workspace, run `bash agent/bootstrap.sh`
and follow AGENTS.md. Here is my bridge URL: <paste the link>
Task: <what you want done on my PC>
```

The AI installs its small client, connects, tells you which computer it reached (user, PC name, OS, mode) and starts working. It explains each command on your PC in one line before running it.

## Using it in WorkBuddy AI

WorkBuddy AI connects natively to MCP-A's Streamable HTTP endpoint — no Linux sandbox or `mcpa.py` needed:

1. Start MCP-A on your PC (use `-KeepLink -LocalOnly` if you only need local WorkBuddy access, or copy the `Local URL (WorkBuddy)` printed in the green box when running alongside Arena.ai).
2. Add the URL to `~/.workbuddy-ai/mcp.json` under `mcpServers`:
   ```json
   {
     "mcpServers": {
       "mcp-a": { "url": "http://127.0.0.1:3006/mcp-<your-secret>" }
     }
   }
   ```
3. Open **Custom Connectors** in WorkBuddy and click **Trust** on `mcp-a`.

Full guide (including remote NAS / PC setup): **[`docs/workbuddy.md`](docs/workbuddy.md)**.

## Two modes

| | **FULL** | **FILES** |
|---|---|---|
| Read / write files | anywhere your user can | only inside the folders you chose |
| Run commands / install software | ✅ (PowerShell / bash) | ❌ |
| Use your Chrome (Windows) | ✅ | ✅ (but no `file://` pages) |
| Use your Edge (Windows) | ✅ | ✅ |
| Uses | [Desktop Commander](https://github.com/wonderwhy-er/DesktopCommanderMCP) | [MCP filesystem server](https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem) |
| Good for | coding, setting things up, fixing problems | “organise / edit these documents” |

## What the AI will and won't do on its own

The rules are in [`AGENTS.md`](AGENTS.md) and enforced by a check built into the AI's client:

- ✅ **Just does it:** reading, searching, normal commands (build, test, git commit, installing what the task needs), creating and editing your normal files.
- ✋ **Asks you first:** using your Chrome (once per session), deleting anything, uninstalling, registry or system settings, touching system files (`C:\Windows`, `Program Files`, `/etc` …), `git push` / force-push / publishing, sending data off your computer, closing programs it didn't start.

If you ask for something risky directly (“uninstall X”), that counts as your OK for that one thing.

## Stopping

- Windows: press **Q** in the bridge window, or just close it.
- fnOS / NAS: press **Stop** on the control page (or let auto-stop end it).
- Linux: **Ctrl+C**, or `bash linux/start-mcp.sh stop` when detached.

Every start makes a **new random link** (with [your own domain](docs/custom-domain.md), a new random `/mcp-…` path) unless you turned on `KEEP_LINK` (Windows). Old links stop working forever. Sleep/shutdown also ends access.

## License

[MIT](LICENSE) © 2026 Hau04. Uses [MCP SuperAssistant proxy](https://github.com/srbhptl39/MCP-SuperAssistant), [Desktop Commander](https://github.com/wonderwhy-er/DesktopCommanderMCP), the [MCP filesystem server](https://github.com/modelcontextprotocol/servers) and [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) (each under its own license).

### Lower-RAM Windows servers

Chrome and Edge MCPs use on-demand adapters with a 120-second idle shutdown.
Other restart-safe stdio servers can opt in. Existing user browsers and the core
connection are not stopped. See [idle-server behavior and configuration](docs/idle-servers.md).
