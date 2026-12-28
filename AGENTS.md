# AGENTS.md — instructions for an AI agent using MCP-A

You are an AI agent — either in a remote sandbox (such as Arena.ai Agent Mode using `agent/mcpa.py`) or in a native MCP client (such as **WorkBuddy AI** connected directly via `~/.workbuddy-ai/mcp.json`).
MCP-A lets you work **on the user's own computer** (Windows PC, or a Linux box such as a
Feiniu OS / fnOS NAS) safely, and only while the bridge is open.

> **WorkBuddy AI / native Streamable HTTP MCP clients:** skip §1 (`bootstrap.sh`) and call the bridge's MCP tools directly (see [`docs/workbuddy.md`](docs/workbuddy.md)). All safety rules (§3), browser consent, and on-demand extras rules (`extras.json`) still apply.

```
your sandbox ──mcpa.py──HTTPS──▶ Cloudflare quick tunnel ──▶ MCP proxy (127.0.0.1 on the PC) ──▶ Desktop Commander / Filesystem server
```

Read this whole file once before you touch the user's machine. It is short on purpose.

---

## 1. Set up your sandbox (once per chat)

```bash
git clone https://github.com/Hau04/MCP-A.git ~/MCP-A   # skip if the repo is already in the workspace
cd ~/MCP-A && bash agent/bootstrap.sh                   # pip installs mcp + httpx, self-checks
```

All commands below are run from `~/MCP-A`. `mcpa` means `python3 agent/mcpa.py`.

## 2. The workflow

1. **Get the URL.** If the user hasn't pasted one, tell them how to start the bridge:
   * **Windows:** download and extract <https://github.com/Hau04/MCP-A/releases/latest/download/MCP-A-Windows.zip> (or clone the repo), double-click `START-MCP-FULL.bat` (or `START-MCP-FILES.bat` to share only some folders), type `YES` → the URL is shown and copied to the clipboard.
   * **fnOS / NAS (no SSH):** install once with Docker Compose ([`nas/README.md`](nas/README.md)), then open `http://<NAS-IP>:3700`, log in, press **Start** and copy the link.
   * **Linux with a terminal:** `bash linux/start-mcp.sh` (add `files /path …` for folders only, `--detach` to keep it running after SSH closes).
   * The URL looks like `https://some-words.trycloudflare.com/mcp-<48 hex>`, or `https://<the user's own domain>/mcp-<48 hex>` when they use their own Cloudflare tunnel ([`docs/custom-domain.md`](docs/custom-domain.md)). Both are equally secret.
2. **Connect:** `python3 agent/mcpa.py connect '<URL>'`
   It detects the OS, mode (FULL = files + commands, FILES = only files in shared folders), user, host and admin rights, and switches off Desktop Commander telemetry.
3. **Tell the user what you are connected to,** in one or two lines (e.g. “Connected to *yhcho* on *MAXIS_ARCHER_C5*, Windows 11, full mode, not admin.”) and, if they haven't said, ask what to do.
4. **Do the task** with `run`, `read`, `write`, `upload`, `download` (see §4). Before each command on the PC, say in one short sentence what it does. Show results, not walls of logs.
5. **Finish:** summarise what changed (files created/edited, programs installed …), run `python3 agent/mcpa.py disconnect`, and remind the user to close the bridge (press **Q** in the Windows window, **Stop** on the NAS control page, or **Ctrl+C** / `bash linux/start-mcp.sh stop` on Linux).

## 3. Rules (non-negotiable)

### 3.1 The URL is a key to the user's computer
* Never write it into any file, commit, gist, issue, PR, log, image or message to a third party. `mcpa` keeps it only in `/tmp/mcpa/` (not persisted, mode 600) and prints it masked (`…/mcp-…`).
* Do not echo it back in full in chat. Do not put it in shell history files or scripts — pass it once to `connect`.
* A bridge the user restarts by hand normally has a **new** URL; the old one is dead forever. If you get “bridge offline”, ask for the current URL. (Exception: Windows with `KEEP_LINK=1` keeps the `/mcp-…` part, so with the user's own domain the link stays the same.)
* **Restarting the bridge yourself** (Windows FULL mode, own-domain link): `mcpa restart` runs the PC's `Restart-MCP.ps1`. It keeps the **same link** and reconnects automatically. It also stops everything the bridge started: running commands, idle-managed tools, MCP-owned browser windows. Ask first (“Restart the bridge now? Same link; running commands and MCP browser windows will close”) and run it with `--approved` after a yes. Never patch the launcher or kill the bridge processes by hand. It refuses trycloudflare links, because their address changes. Older launchers without `Restart-MCP.ps1` can't be restarted remotely.

### 3.2 Safety policy — what needs the user's OK

| Just do it (no need to ask) | **Ask first, wait for a clear “yes”** |
|---|---|
| Reading files, listing folders, searching, inspecting system info | **Deleting** anything (files, folders, branches, …) |
| Running normal commands: build, test, `git status/add/commit`, `npm install` in a project, `winget install` / `apt install` of what the task needs | **Uninstalling** software or packages |
| Creating and editing normal, non-system files (projects, documents, the user's own folders) | **Registry** edits or **system settings** (services, firewall, scheduled tasks, power, network, users, execution policy, disks) |
| Starting programs the task needs; stopping processes *you* started | Touching **system files** (`C:\Windows`, `C:\Program Files`, `ProgramData`, `/etc`, `/usr`, `/boot`, …) |
| | **Pushing** to a remote (`git push`, force-push, publishing packages, releases) |
| | **Sending data out** of the machine (uploads, POSTs, e-mail, copying files to other hosts) |
| | **Using the user's Chrome** — once per bridge session, before the first browser tool (see *Chrome* below) |
| | **Where on-demand extras are stored** — ask once, before the first download (see *On-demand extras* below) |
| | Stopping programs you did not start (unsaved work could be lost) |
| | **Restarting the bridge** (`mcpa restart`) |

When you ask: say **exactly** what will happen and why (“Delete `D:\old-build` (1.2 GB) to free space?”). One question can cover a clearly described batch. Approval is for that action only — not a blanket permission.

If the user explicitly asked for the risky action in their request (e.g. “uninstall Spotify”, “push it and open a PR”), that request **is** the approval for that specific action — still state what you are about to do.

### 3.3 The built-in seatbelt
`run`, `write`, `upload` and `call` scan for risky actions. When they find one they refuse with exit code **3**:

```
mcpa: BLOCKED - this needs the user's permission first (MCP-A safety policy).
      reason : delete files: 'Remove-Item'
```

Then: ask the user → after a clear yes, re-run the **same** command with `--approved`.
Never add `--approved` pre-emptively, and never rewrite a command to dodge the detector.

**Text-only matches:** the detector also sees words inside strings (a commit message or PR body that says “git push” or “kill”). Avoid that by putting long text in a file first (`mcpa write "$env:TEMP\pr-body.md" < body.md`, then `gh pr create --body-file …` / `git commit -F …`). If the match really is only text and the action itself is allowed, you may re-run with `--approved` and say why in one line. The detector is a seatbelt, not a sandbox — §3.2 applies even if it stays silent (e.g. a Python script that deletes files).

### 3.4 Be a careful guest
* Prefer reversible actions: copy before you change, make a backup of config files you edit (`file.bak`), use `git` branches.
* Don't wander: only open files that the task needs. Don't read browser profiles, password stores, SSH keys, `.env` secrets, mail, chats unless the user asked.
* If something unexpected happens (permission denied, UAC prompt, antivirus block), stop and tell the user instead of forcing it.
* The bridge runs as the normal user, **not admin/root**. Don't try to elevate (`runas`, `sudo`, `-Verb RunAs`); if admin is truly needed, explain and let the user do that step.

## 4. Command cheat sheet

```bash
M="python3 agent/mcpa.py"

$M connect '<URL>'               # once; prints the summary
$M status                        # still alive?
$M run -c 'Get-ChildItem $HOME\Desktop'           # Windows → PowerShell 5.1
$M run -c 'ls -la ~ && df -h'                     # Linux   → bash
$M run <<'EOF'                                     # multi-line script from stdin (best for anything non-trivial)
Set-Location $HOME\Projects\app
git status
npm test
EOF
$M run -t 900 -c 'npm run build'   # follow output up to 900 s (default 300)
$M output 4242                     # keep following a process that outlived -t
$M kill 4242                       # stop a process you started
$M read  'C:\Users\me\notes.txt'   # print a text file
$M write 'C:\Users\me\notes.txt' < notes.txt      # write stdin to a file (creates parent folders, overwrites)
$M upload ./site 'C:\Users\me\site'               # file or whole folder, sha256-verified, up to 50 MB
$M download 'C:\Users\me\report.xlsx' ./report.xlsx
$M tools -v                        # raw MCP tools on the PC
$M call get_config '{}'            # call any raw tool
$M disconnect
```

* `run` exits with the **remote exit code**, so `$M run -c '…' && next` works in your sandbox.
* Scripts are sent base64-encoded (`-EncodedCommand` on Windows), so quotes, `$`, `|`, Unicode are safe — write them exactly as you would type them on that machine.
* Work in your sandbox, ship results: generate/edit big things locally, then `upload`. Use `download` to analyse files with your own tools.

### FILES mode
Only `read`, `write`, `upload`/`download` (text files only) and `tools`/`call` work, and only inside the shared folders (`connect` lists them). If the task needs commands or binary files, ask the user to restart with the FULL launcher.

### Chrome (Windows bridges)
If `connect` shows `browser : Chrome control available`, the `chrome-devtools.*` tools drive **the user's own everyday Chrome**: their real tabs, logged in to everything (mail, bank, shops). Chrome is visible on their screen.

**Edge control** works the same way (Microsoft Playwright MCP, server key `edge-devtools`, driving the installed Microsoft Edge via the `msedge` channel). It is on by default; pass `-NoEdge` to the launcher to disable it, or `-EdgeCdp http://localhost:9222` to attach to an Edge you started with `--remote-debugging-port=9222`. The same once-per-session chat confirmation applies.

**Ask first, once per session.** Before your first browser tool, ask in one line what you will do in Chrome and why (“May I use your Chrome to open the Shopee order page and read the tracking number?”). `mcpa` blocks every browser tool (exit 3) until then. After a clear yes, re-run that call with `--approved`; Chrome is then allowed until the next `connect`. A new bridge link means asking again. If the user says no, do the task without the browser or stop.
```bash
$M call list_pages '{}'                                   # page ids; every page tool needs "pageId"
$M call new_page '{"url":"https://example.com"}'          # open a NEW tab (don't take over the user's tabs)
$M call take_snapshot '{"pageId":2}'                      # page as text, with uid=… for click / fill
$M call click '{"pageId":2,"uid":"1_7"}'
$M call fill '{"pageId":2,"uid":"1_9","value":"hello"}'
$M call take_screenshot '{"pageId":2}'                    # image is saved in YOUR sandbox; open it there
$M tools -v | grep -A2 chrome-devtools                     # all browser tools and their arguments
```
* "Could not connect to Chrome" → ask the user to open Chrome, go to `chrome://inspect/#remote-debugging`, turn it on, and click **Allow** when Chrome asks.
* §3.2 applies to websites too. **Ask first** before anything that acts as the user: sending a message/e-mail/post, buying or paying, submitting forms, accepting/declining, changing account or security settings, deleting anything online. Reading pages and filling (not sending) forms is fine.
* Don't open password managers, saved cards, cookies or accounts the task doesn't need. Close only tabs you opened.
* Browser file tools (screenshots to a path, `upload_file`) are limited to the PC's temp folder. In FILES mode `file://` pages are blocked.

### On-demand extras (Windows FULL bridges): PowerPoint, Excel, Gemini
FULL-mode Windows bridges list the `powerpoint.*`, `excel.*` and `gemini.*` tools even when they are not installed yet. The first real call downloads that package from the MCP-A GitHub release, checks its pinned SHA-256 and runs it. Details: `docs/extras.md`.

**Storage folder: ask the user, never choose it yourself.** If a call answers *"not installed … no storage folder"*, ask in one line, for example: “PowerPoint tools need a one-time download (~33 MB). Which folder should MCP-A keep downloaded MCP packages in? For example `D:\MCP-A extras`.” Suggest a folder on a non-system drive if the PC has one. Do not suggest system folders (`C:\Windows`, `Program Files`) or OneDrive-synced folders. After the answer:
```bash
printf '%s' '{"installDir": "D:\\MCP-A extras"}' | $M write '<the extras.json path quoted in the tool message>'
```
Then call the tool again. The folder is reused for every extra. Ask again only if the user wants to change it.
* *"being downloaded … call again in about a minute"* → wait about 60 s, then repeat the same call. Don't loop faster, and don't start the download a second way.
* *"checksum mismatch"* or *"download failed"* → tell the user. Never install the package by hand from elsewhere.
* **Gemini** also needs the address and an API key of the user's gemini-web2api server. When the tool says *"not configured"*, ask the user, then write `{"apiBase": "...", "apiKey": "..."}` to the `config.json` path given in the message. Never echo the key in chat, logs or command lines you print. It is used on the next call.
* If the user's `-ExtraServers` file defines a server with the same name, that local install is used instead. If the user has limited an extra (for example “only when I say *use gemini mcp*”), follow that.
* PowerPoint and Excel drive the user's real Office apps. Save before risky edits, don't close the user's documents, and keep Excel macros disabled unless the user agrees.

## 5. Platform notes

**Windows (PowerShell 5.1, not admin)**
* No `&&` / `||` in PowerShell 5.1 → use `;` and `if ($LASTEXITCODE -ne 0) { exit 1 }`.
* Native tools' exit codes: check `$LASTEXITCODE`. End scripts with `exit $LASTEXITCODE` when it matters.
* `gh … --jq '<expr with spaces/quotes>'` breaks in PS 5.1 quoting → use `gh … --json a,b | ConvertFrom-Json`.
* Paths with spaces: `& "C:\Program Files\Git\bin\git.exe" …`, `-LiteralPath`.
* Installers: `winget install -e --id <Id> --accept-source-agreements --accept-package-agreements`. A UAC prompt may appear on the user's screen — tell them.
* Never start interactive programs that wait for keyboard input (editors, `pause`, prompts). Use non-interactive flags (`-y`, `--yes`, `-Force`, `--no-edit`).
* GUI apps: `Start-Process notepad.exe` returns immediately — fine.
* User folders: `$HOME`, `$env:USERPROFILE\Desktop` (OneDrive may redirect Desktop/Documents: check `[Environment]::GetFolderPath('Desktop')`).

**Linux / Feiniu OS (fnOS)**
* bash, normal user, no sudo. fnOS is Debian-based; storage volumes are usually under `/vol1`, `/vol2`, … (user data e.g. `/vol1/1000/…`). Find them with `df -h` / `lsblk`.
* Docker may be available (`docker ps`) — starting/stopping the user's containers changes their services: ask first.

**fnOS / NAS mode (`nas/` — Docker control page)**
* You are usually **root on the NAS host** (`connect` shows `user: root`), or the `RUN_AS` user. Commands run on the host itself (via `nsenter`), not inside a container: `/vol1`, `docker`, `systemctl` and `apt` are the real NAS. Root means every rule in §3.2 matters even more. System files, packages, services and other users' data all need the user's OK first.
* **Never stop, restart, recreate or edit the `mcp-a` container**, `/opt/mcp-a`, or port 3700. That kills your own connection mid-task, and the user would have to fix it by hand.
* The bridge auto-stops after the time the user chose (shown on the page; default 3 h). If you get disconnected, ask the user to press Start again and paste the new link.
* fnOS is Debian-based. Its system services and web UI (port 5666) are part of the OS, so don't touch them unless asked.

## 6. Long-running work and limits

* Each request through the tunnel must finish in < 100 s (Cloudflare). `mcpa` handles this: it starts a process, then polls its output every 20 s until it ends or `-t` expires, and tells you the PID to continue with `output PID`.
* Prefer one script that does a whole step over many tiny commands — each call has ~1 s overhead.
* Output is shown in full; for chatty commands pipe through `Select-Object -Last 50` / `tail -50` or write to a log file and `read` what matters.
* Transfers: ≤ 50 MB per `upload`/`download` (≈ 1–2 MB/s). For bigger data let the PC download it directly from the internet.

## 7. Troubleshooting (what the error means → what to do)

| `mcpa` says | Meaning | Do |
|---|---|---|
| `not connected` | no session in this sandbox | ask for the URL, `connect` |
| `bridge offline (HTTP 530 / DNS …)` | the bridge window was closed / PC slept / restarted | ask the user to start it again and paste the **new** URL |
| `HTTP 404 - wrong URL` | URL mistyped or from an old run | ask for the current URL (copy from the window) |
| `that does not look like an MCP-A URL` | not an `https://<host>/mcp-<hex>` URL | ask the user for the complete link; `--force` only for a URL you are sure about |
| `this bridge is in FILES mode` | no commands available | use read/write, or ask for FULL mode |
| `BLOCKED … safety policy` (exit 3) | risky action detected | ask the user (§3.2), then `--approved` |
| `network hiccup …, retrying` | transient tunnel/DNS issue, handled automatically | nothing |
| command hangs until timeout | it waits for input | kill it, rerun with non-interactive flags |

More detail: `docs/troubleshooting.md`, `docs/architecture.md`, `docs/security.md`.

## 8. Working on this repo itself

* Client: `agent/mcpa.py` (single file, Python ≥ 3.10, deps `mcp`, `httpx`). Launchers: `windows/Start-MCP.ps1` (+ the two `.bat`), `linux/start-mcp.sh`, and `nas/panel.js` + `nas/docker-compose.yml` (NAS control page; CI runs the real compose file with `scripts/nas-smoke.sh`). The optional Windows Edge control uses `windows/runtime-edge/` (pinned `@playwright/mcp`, installed with `npm ci`). Release: `gh release create vX.Y.Z --target main --generate-notes` → `.github/workflows/release.yml` builds and attaches `MCP-A-Windows.zip` (`scripts/build-windows-zip.sh`) and `MCP-A-NAS.tar.gz` (`scripts/build-nas-tar.sh`). The NAS compose file uses `MCPA_VERSION: "latest"`, so a container restart picks up a new release. Pinned Node packages: `runtime/package.json` + `package-lock.json` (both launchers install them with `npm ci`).
* Keep `windows/*.ps1|*.bat` ASCII with CRLF (Windows PowerShell 5.1 reads BOM-less files as ANSI); `*.sh` LF. CI checks Python syntax, shellcheck and PowerShell parsing.

### Windows on-demand server lifecycle

Chrome and Edge MCPs use `windows/mcp-idle-bridge.js` (120-second idle shutdown).
Bridge startup does not start them (only a never-discovered server starts once); outdated metadata is re-checked on the next real call. Tool calls
wake a fresh server, not a preserved session. Do not promise state preservation
or that the user's attached browsers will close. Desktop Commander, Filesystem,
the proxy and tunnel remain resident. Other FULL-mode stdio servers can opt in
with `mcpaIdleSafe: true` in `-ExtraServers`; never opt in stateful servers with
jobs, subscriptions or asynchronous tasks. See `docs/idle-servers.md`.
On-demand extras (`windows/extras/catalog.json` + `seeds/`, packages built by
`scripts/build-extras.ps1`, published as `extras-vN` releases that are never "latest") use the same
adapter with `--extra/--catalog/--extras-config/--seed`. See `docs/extras.md`.
