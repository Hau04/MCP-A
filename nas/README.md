# MCP-A on Feiniu OS (fnOS) — no SSH

This is a small control page that runs in Docker on your NAS.

- Press **Start** to get a temporary `https://….trycloudflare.com` link.
- Paste that link into a new AI chat. The AI can then work **on the NAS itself**: all files, commands, Docker, packages and services.
- Press **Stop**, or let the auto-stop timer run out, and the link stops working for good. The next Start creates a new link.

```
your browser ──► http://NAS-IP:3700  (control page, password-protected)
                        │ Start
                        ▼
AI chat ──► https://random.trycloudflare.com/mcp-<secret> ──► container ──► NAS (as root, or RUN_AS user)
```

You don't need SSH, a terminal, a router port-forward or a Cloudflare account. The link goes out through Cloudflare, so it also works when the NAS is behind CGNAT.

**Own domain:** if your domain is on Cloudflare, put a tunnel token in `TUNNEL_TOKEN` and the link becomes `https://mcp.your-domain.com/mcp-<secret>`. See [`docs/custom-domain.md`](../docs/custom-domain.md).

---

## 1. Install (once, about 5 minutes)

fnOS menus may be in Chinese. Both names are shown below.

1. Open the fnOS web page. Open **Docker** and pick **Compose** on the left.
2. Click **新增项目 / Add project**.
   - **项目名称 / Project name**: `mcp-a`
   - **路径 / Path**: any folder, e.g. `/vol1/1000/docker/mcp-a`. It only stores the compose file.
   - **来源 / Source**: **创建 docker-compose.yml / Create docker-compose.yml**
3. Paste the whole content of [`docker-compose.yml`](docker-compose.yml) into the box. Before you continue, change this line:
   ```yaml
   PANEL_PASSWORD: "change-me"
   ```
   Use a long password of your own. If you leave `change-me`, a random password is created and shown in the log (step 5).
4. Tick **创建项目后立即启动 / Start after creating** and click **确定 / OK**.
   The `node:22-bookworm-slim` image is downloaded (about 80 MB) and the container `mcp-a` starts.
5. Open `http://<NAS-IP>:3700` (example: `http://192.168.1.20:3700`) and log in with your password.
   - Random password: **Docker → 容器 / Containers → mcp-a → 日志 / Logs**, look for the line under `PANEL_PASSWORD not set - using this generated password`.
   - It is also saved on the NAS in `/opt/mcp-a/panel-password`.

### "How do I give the container root access?"

**You don't need to do anything extra.** The compose file already contains the two lines that matter:

```yaml
privileged: true   # the container may use the NAS kernel's full rights
pid: host          # the container can see the NAS's processes, so it can "step into" the NAS
```

fnOS's Docker runs as root. With these two lines, the panel uses `nsenter` to start the AI's tools directly on the NAS instead of inside the container. You don't need SSH or `sudo`, and you don't have to change any setting in the Docker app. If fnOS shows a warning about privileged mode, accept it. That warning is exactly the full access you asked for.

**Limit what the AI can do:** set `RUN_AS: "your-fnos-username"`. The AI's commands then run as that NAS user instead of root, so it can only reach what that user can.

---

## 2. Every time you want the AI to work on the NAS

1. Open `http://<NAS-IP>:3700`, or your own domain if you route the page through your Cloudflare Worker.
2. Choose **Auto-stop**: 30 min, 1 h, 3 h, 8 h, 24 h or never. Then press **Start**.
   - The **first** Start takes 1–3 minutes. It installs the tools into `/opt/mcp-a`, about 500 MB on the system disk.
   - Later Starts take about 10 seconds.
3. When the status shows **CONNECTED**, press **Copy**. Open a **new** AI chat and paste this message (the page shows it ready to copy):
   ```
   Clone https://github.com/Hau04/MCP-A into your workspace, run `bash agent/bootstrap.sh`
   and follow AGENTS.md. Here is my bridge URL: <paste link>  Task: <what you want>
   ```
4. When the AI is done, press **Stop**. The link stops working immediately.

**Treat the link like a root password:** anyone who has it can control your NAS until you press Stop.

---

## 3. Updating, removing, troubleshooting

| What | How |
|---|---|
| Update to a newer MCP-A | With `MCPA_VERSION: "latest"` (default), restart the container (**Docker → 容器 / Containers → mcp-a → 重启 / Restart**) and it downloads the newest release. To stay on one version, set e.g. `MCPA_VERSION: "v1.1.2"`. |
| "x509: certificate signed by unknown authority" | Fixed in v1.1.2. Restart the container so it updates (if your compose file still says `MCPA_VERSION: "v1.1.0"`, change it to `"latest"`). If it still appears, something on your network is intercepting HTTPS. |
| Change the password | Edit `PANEL_PASSWORD`, then restart the project. |
| Port 3700 already used | Change the **left** number only: `"3800:3700"`, then open `:3800`. |
| Remove completely | Stop and delete the compose project. Then delete the folder `/opt/mcp-a` with the fnOS file manager (enable showing system folders) or with any file tool. |
| Start fails | The error and the last log lines are shown on the page. Full logs are in `/opt/mcp-a/logs/` (`panel.log`, `proxy.log`, `cloudflared.log`). |
| "Cloudflare is rate-limiting quick tunnels (HTTP 429)" | trycloudflare limits how often new links can be made. Wait a minute and press Start again, or use [your own domain](../docs/custom-domain.md). |
| Own domain: "Cloudflare refused TUNNEL_TOKEN", "no public hostname", "points to …" | See [`docs/custom-domain.md` → Problems](../docs/custom-domain.md#problems). |
| Chrome / PDFs | Desktop Commander would download Chrome (~300 MB) on every Start just for its PDF tool, so MCP-A blocks that. To let the AI make PDFs, set `ALLOW_CHROME_DOWNLOAD: "1"` and restart. Chrome then goes to `~/.claude-server-commander/puppeteer-cache` (delete that folder to free the space). |
| "Cannot run commands on the NAS" | `privileged: true` or `pid: host` is missing, or the volume isn't exactly `/opt/mcp-a:/opt/mcp-a`. |

### Safety notes

- The control page is protected by your password. After 5 wrong tries it locks for 10 minutes. Don't expose port 3700 to the internet without the password set. Your Cloudflare Worker route is fine.
- The AI chats follow the safety rules in [AGENTS.md](../AGENTS.md). They ask you before they delete anything, uninstall, change system settings or send data out. Those rules are instructions to the AI, not a technical lock. The real lock is pressing **Stop**.
- Nothing runs until you press Start. While the panel is stopped, no tunnel is open and no tool processes run.

The older SSH-based launcher, [`linux/start-mcp.sh`](../linux/start-mcp.sh), still works on any Linux machine where you have a terminal.
