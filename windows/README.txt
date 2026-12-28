MCP-A FOR WINDOWS  -  let an AI chat work on your PC, only while you allow it
=============================================================================
Project page: https://github.com/Hau04/MCP-A

WHAT'S IN THIS FOLDER
  START-MCP-FULL.bat    Full access: every file + terminal commands (PowerShell)
  START-MCP-FILES.bat   Safer: read/write files only in folders you choose, no commands
  Start-MCP.ps1         The script both .bat files run (keep everything together)
  runtime\              Pinned versions of the packages it installs (do not delete)
  runtime-chrome\       Pinned version of the Chrome control package (do not delete)

HOW IT WORKS
  AI chat --HTTPS--> Cloudflare tunnel --> bridge on your PC (127.0.0.1 only) --> files / terminal
  - Every start creates a NEW random secret URL. Old URLs stop working forever.
  - Access ends as soon as you press Q or close the window.


FIRST START (about 5 minutes)
-----------------------------
1. Extract the whole zip to a normal folder, for example  Documents\MCP-A-Windows
   (Right-click the zip > Extract All. Do not run the files from inside the zip.)

2. Double-click  START-MCP-FULL.bat   (or START-MCP-FILES.bat)
   - Do NOT use "Run as administrator".
   - If Windows asks "Do you want to run this file?" or SmartScreen appears:
     "More info" > "Run anyway". (Or first: right-click the zip > Properties >
     tick "Unblock" > OK, then extract again.)
   - The first start installs what is missing, in your user account only:
       * Node.js LTS  (winget, if missing or older than v22.12)
       * cloudflared  (winget)
       * MCP packages (into the runtime folder here)
     Click "Yes" if Windows asks for permission during the winget install.
   - If it says Node.js was installed but is not found: close the window and
     double-click the .bat again.

3. FULL mode asks you to type  YES  (capitals). FILES mode asks which folders
   to allow (separate several with ; ).

4. When you see CONNECTED, the URL is already on your clipboard. It looks like
       https://some-random-words.trycloudflare.com/mcp-3f9a...
   Paste it into the AI chat. For a NEW Arena chat, send this first:

       Clone https://github.com/Hau04/MCP-A into your workspace, run
       `bash agent/bootstrap.sh` and follow AGENTS.md.
       Here is my bridge URL: <paste>
       Task: <what you want done on my PC>

5. Using WorkBuddy AI on this same PC? Copy the "Local URL (WorkBuddy)" line
   from the green box into %USERPROFILE%\.workbuddy-ai\mcp.json, then click
   Trust in WorkBuddy's Custom Connectors. Add -LocalOnly to Start-MCP.ps1 if
   you do not need a Cloudflare tunnel. Guide: docs/workbuddy.md

6. Keep the window open while the AI works. Press Q to stop.


SAFETY
------
- The URL is the key to your PC. Paste it only into the chat, never anywhere else.
- Start the bridge only when you need it, and press Q when the AI is done.
- The AI asks you before deleting, uninstalling, changing system settings or
  system files, pushing code, or sending data off your PC.
- Use START-MCP-FILES.bat when the AI only needs some folders.


CHROME CONTROL
--------------
Both .bat files also let the AI use YOUR OWN Chrome (your tabs and logins, in a
normal window) when a task needs a browser. The AI asks you in the chat first
(once each time you start the bridge) and cannot use Chrome until you say yes.
One-time setup:
  1. In Chrome, open  chrome://inspect/#remote-debugging  and turn it ON.
  2. The first time the AI uses Chrome, Chrome asks to allow it - click Allow.
The AI can then see every site you are logged in to (mail, bank, shops...).
It asks you before it sends, buys, posts or changes account settings.
FILES mode blocks file:// pages, so Chrome cannot open files outside your folders.
Don't want it? Turn remote debugging off again in chrome://inspect, or add
-NoChrome at the end of the powershell line in the .bat file.



EDGE CONTROL
-------------
Both .bat files can also let the AI drive YOUR installed Microsoft Edge, using Microsoft's
Playwright MCP (no extra browser download - it uses the Edge you already have). The AI asks you
in the chat first (once each time you start the bridge) and cannot use Edge until you say yes.
One-time setup to control your real, logged-in Edge:
  1. Close Edge, then start it with remote debugging enabled, e.g. in PowerShell:
       & "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --remote-debugging-port=9222
  2. Run the .bat with  -EdgeCdp http://localhost:9222  added to the powershell line
     (or just double-click and let it open a fresh Edge for the AI).
Don't want it? Add  -NoEdge  at the end of the powershell line in the .bat file.
EXTRA TOOLS: POWERPOINT, EXCEL, GEMINI (FULL mode)
--------------------------------------------------
START-MCP-FULL.bat also offers PowerPoint, Excel and Gemini tools. They are NOT
installed up front. The first time the AI needs one, MCP-A downloads that package
from the MCP-A GitHub release (checked against a fixed SHA-256 checksum):
  PowerPoint ~33 MB, Excel ~68 MB (experimental), Gemini a few KB.
- Before the first download the AI asks you which folder to keep them in
  (for example D:\MCP-A extras). Your answer is saved in extras.json here.
- PowerPoint and Excel control YOUR installed Office apps. Gemini needs the address
  and API key of your own gemini-web2api server (the AI asks you).
- Remove one: delete its folder (powerpoint-mcp, excel-mcp, gemini-mcp) there.
- Don't want them at all? Add  -NoExtras  at the end of the powershell line in the .bat file.
Details: https://github.com/Hau04/MCP-A/blob/main/docs/extras.md


UPDATING / REMOVING
-------------------
- Update: download the newest MCP-A-Windows.zip from
  https://github.com/Hau04/MCP-A/releases/latest  and replace this folder.
  The next start reinstalls the packages once.
- Remove: delete this folder.
  (Node.js / cloudflared can be removed in Settings > Apps if you don't need them.)

WHERE FILES GO
--------------
Everything stays in THIS folder: packages (runtime), logs (logs) and settings
(mcp-config.json). To use another folder, right-click START-MCP-FULL.bat (and
START-MCP-FILES.bat) > Edit, and change the line
    set "DATA_DIR="
to for example
    set "DATA_DIR=D:\MCP-A-data"
Tip: if this folder is in OneDrive (Desktop/Documents often are), pick a folder
outside OneDrive - the packages are thousands of small files.

OWN DOMAIN (optional)
---------------------
If your domain is on Cloudflare, you can get  https://mcp.your-domain.com/mcp-...
instead of a random trycloudflare link: create a Cloudflare tunnel with a
public hostname -> HTTP 127.0.0.1:3006, and put its token in the .bat files:
    set "TUNNEL_TOKEN=eyJhIjoi..."
Step-by-step: https://github.com/Hau04/MCP-A/blob/main/docs/custom-domain.md

SAME LINK EVERY START (optional)
--------------------------------
In the .bat files change  set "KEEP_LINK=0"  to  set "KEEP_LINK=1".
The secret part of the link (/mcp-...) is then kept, saved encrypted for your
Windows user in link-secret.dat. With your own domain the whole link stays the
same; a random trycloudflare address still changes on each start.
New link once: start with -NewLink, or delete link-secret.dat.
Forget it: set KEEP_LINK=0 again.

RESTART WITH THE SAME LINK
--------------------------
Restart-MCP.ps1 stops the running bridge and starts it again with the same link:
    powershell -ExecutionPolicy Bypass -File Restart-MCP.ps1 -Check   (only shows)
    powershell -ExecutionPolicy Bypass -File Restart-MCP.ps1
Everything the bridge started (tools, MCP browser windows, commands) restarts.
An AI agent may do this only after you say yes. Log: %TEMP%\mcpa-restart.log

Logs (for troubleshooting): the logs folder here (or in your DATA_DIR)
License: MIT (see LICENSE.txt)

LOWER RAM: Chrome/Edge MCP servers stop after 120 seconds idle.
The first discovery warms a metadata cache; later tool calls wake them.
This restarts servers, not true hibernation: MCP-owned Edge tabs may be lost.
Your existing Chrome / externally attached Edge is not closed.
Use -IdleSeconds 0 to disable, or -ExtraServers for opt-in restart-safe tools.
Core bridge tools remain resident. See docs/idle-servers.md in the repository.
