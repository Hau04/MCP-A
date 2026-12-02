# MCP-A

**Let an AI agent (an Arena.ai Agent Mode chat) work on your own computer — Windows PC or Linux / Feiniu OS (fnOS) NAS — safely, and only while you allow it.**

You start a small bridge on your computer. It prints a secret link. You paste the link into the chat. The AI can then read and edit files and run commands for you. Close the bridge and the access is gone.

```
AI chat sandbox ──HTTPS──▶ Cloudflare tunnel ──▶ bridge on your PC (127.0.0.1 only) ──▶ your files / terminal
```

> 🤖 **AI agents:** read [`AGENTS.md`](AGENTS.md) first.

---

## Contents

- [What you need](#what-you-need)
- [Windows](#windows)
- [Linux / Feiniu OS (fnOS)](#linux--feiniu-os-fnos)
- [Using it in a new Arena chat](#using-it-in-a-new-arena-chat)
- [Two modes](#two-modes)
- [What the AI will and won't do on its own](#what-the-ai-will-and-wont-do-on-its-own)
- [Stopping](#stopping)
- [FAQ](#faq)
- [Repository layout](#repository-layout)

## What you need

- **Windows 10/11** (with *winget*, built in on current Windows), or **Linux** on x86-64 / ARM64 (Debian, Ubuntu, Feiniu OS / fnOS, …).
- An internet connection. **No account, no port forwarding, no admin rights** needed.
- The launcher installs what is missing on first start, in your user folder only:
  Node.js (≥ 22.12), `cloudflared` and three MCP packages (pinned versions).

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

If Windows SmartScreen warns about the `.bat`, choose *More info → Run anyway* (it only starts `Start-MCP.ps1` next to it — read it if you like). To avoid the warning for a downloaded zip: right-click it → *Properties* → tick *Unblock* before extracting.

Advanced (PowerShell):
```powershell
powershell -ExecutionPolicy Bypass -File windows\Start-MCP.ps1 -Mode Files -Folders "C:\Users\me\Documents","D:\Projects"
#   -Port 3006   -Update (reinstall packages)   -Yes (skip questions)
```
Files live in `%LOCALAPPDATA%\MCP-Bridge` (runtime, logs). Delete that folder to remove everything.

**Updating:** download the newest zip and replace the folder (or `git pull` / `gh repo sync` in a clone). The next start reinstalls the packages once.

## Linux / Feiniu OS (fnOS)

On fnOS: open the web UI, go to *System settings → SSH* (系统设置 → SSH), switch SSH on, then log in with your normal fnOS user (`ssh you@nas-ip`). Your files are under `/vol1/1000/…` (`1000` = the first admin; other users have their own number). On a desktop Linux just open a terminal.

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

## Two modes

| | **FULL** | **FILES** |
|---|---|---|
| Read / write files | anywhere your user can | only inside the folders you chose |
| Run commands / install software | ✅ (PowerShell / bash) | ❌ |
| Uses | [Desktop Commander](https://github.com/wonderwhy-er/DesktopCommanderMCP) | [MCP filesystem server](https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem) |
| Good for | coding, setting things up, fixing problems | “organise / edit these documents” |

## What the AI will and won't do on its own

The rules are in [`AGENTS.md`](AGENTS.md) and enforced by a check built into the AI's client:

- ✅ **Just does it:** reading, searching, normal commands (build, test, git commit, installing what the task needs), creating and editing your normal files.
- ✋ **Asks you first:** deleting anything, uninstalling, registry or system settings, touching system files (`C:\Windows`, `Program Files`, `/etc` …), `git push` / force-push / publishing, sending data off your computer, closing programs it didn't start.

If you ask for something risky directly (“uninstall X”), that counts as your OK for that one thing.

## Stopping

- Windows: press **Q** in the bridge window, or just close it.
- Linux: **Ctrl+C**, or `bash linux/start-mcp.sh stop` when detached.

Every start makes a **new random link**; old links stop working forever. Sleep/shutdown also ends access.

## FAQ

**Is it safe?** The bridge only listens on `127.0.0.1`; the only way in is the Cloudflare link, whose secret part (48 random hex chars) is the key. Treat the link like a password: don't post it anywhere except the chat, and close the bridge when the AI is done. Use FILES mode when the AI only needs some folders. Details: [`docs/security.md`](docs/security.md).

**Admin rights?** Not needed, and the AI runs as your normal user. Installing some software may show a Windows UAC prompt — you decide.

**The link doesn't work.** Wait ~30 s after it appears (new links need a moment), make sure the window is still open, and copy the *current* link. Cloudflare sometimes rate-limits free tunnels (HTTP 429) — the launcher retries; otherwise wait 5–10 minutes. More: [`docs/troubleshooting.md`](docs/troubleshooting.md).

**Can I use another AI / MCP client?** Yes — the link is a standard MCP *Streamable HTTP* endpoint, so any MCP client that supports remote servers can connect.

## Repository layout

```
AGENTS.md              instructions for AI agents (read first)
agent/mcpa.py          the AI's client (connect, run, read, write, upload, download …)
agent/bootstrap.sh     installs the client's Python packages in the AI sandbox
windows/               START-MCP-FULL.bat, START-MCP-FILES.bat, Start-MCP.ps1, README.txt (zip readme)
linux/start-mcp.sh     launcher for Linux / Feiniu OS (fnOS)
runtime/               pinned Node.js packages used by both launchers (npm ci)
docs/                  architecture, security, troubleshooting
scripts/               build-windows-zip.sh (release asset)
```

## Making a release

```powershell
gh release create v1.1.0 --target main --title "MCP-A v1.1.0" --generate-notes
```
The *Release assets* workflow then builds `MCP-A-Windows.zip` from that tag and attaches it to the release (about a minute). The download link above always points to the newest release.

## License

[MIT](LICENSE) © 2026 Hau04. Uses [MCP SuperAssistant proxy](https://github.com/srbhptl39/MCP-SuperAssistant), [Desktop Commander](https://github.com/wonderwhy-er/DesktopCommanderMCP), the [MCP filesystem server](https://github.com/modelcontextprotocol/servers) and [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) (each under its own license).
