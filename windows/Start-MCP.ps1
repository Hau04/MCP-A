<#
  MCP-A bridge for Windows   (https://github.com/Hau04/MCP-A)
  ------------------------
  Lets an AI agent (Arena chat) work on this PC through MCP:
    PC tools (MCP servers) -> MCP SuperAssistant proxy (127.0.0.1 only) -> Cloudflare quick tunnel -> agent

  Modes
    Full  : Desktop Commander = read/write ANY file + run terminal commands (PowerShell/cmd)
    Files : Filesystem server = read/write files ONLY inside the folders you pass (no commands)
    Both  : Chrome DevTools MCP = control YOUR everyday Chrome (all your logins), only when the
            agent uses a browser tool. One-time setup in Chrome: chrome://inspect/#remote-debugging
            (Files mode blocks file:// pages there, so Chrome cannot open files outside the folders)
    Both  : Edge control (Microsoft Playwright MCP) = drive YOUR installed Microsoft Edge the same way,
            via -browser=msedge (or attach to a running Edge with -EdgeCdp http://localhost:9222).

  Usage (normally just double-click START-MCP-FULL.bat or START-MCP-FILES.bat)
    powershell -ExecutionPolicy Bypass -File Start-MCP.ps1 -Mode Full
    powershell -ExecutionPolicy Bypass -File Start-MCP.ps1 -Mode Files -Folders "C:\Users\me\Documents","D:\Projects"
    add -Update to reinstall/upgrade the Node packages
    add -DataDir "D:\MCP-A-data" to keep packages, logs and settings somewhere else
      (default: this folder - the one with the .bat files; or set DATA_DIR in the .bat files)
    add -NoChrome to leave out Chrome control
    add -IdleSeconds 120 to set the idle shutdown delay (0 = always resident)
    add -ExtraServers "C:\path\servers.json" for additional FULL-mode servers
    add -NoExtras to leave out the on-demand extras (PowerPoint, Excel, Gemini - FULL mode; each is
      downloaded from the MCP-A GitHub release only when the agent first uses it; see docs\extras.md)
    add -NoEdge to leave out Edge control
    add -EdgeCdp http://localhost:9222 to drive an Edge you started with --remote-debugging-port=9222
    add -TunnelToken <token> (or TUNNEL_TOKEN in the .bat files) to use YOUR Cloudflare domain instead
      of a random trycloudflare link - guide: https://github.com/Hau04/MCP-A/blob/main/docs/custom-domain.md

    add -KeepLink (or KEEP_LINK=1 in the .bat files) to keep the SAME link every start; the link
      is saved encrypted for this Windows user (link-secret.dat). -NewLink makes a fresh one.
    add -LocalOnly (or MCPA_LOCAL_ONLY=1) to skip Cloudflare and listen on 127.0.0.1 only
      (ideal for local MCP clients such as WorkBuddy AI on the same PC).

  Without -KeepLink every run creates a NEW random secret (and, without a tunnel token, a NEW
  tunnel URL). Restart-MCP.ps1 restarts a running bridge and keeps its link.
  Press Q (or close the window) to cut access.
#>
[CmdletBinding()]
param(
    [ValidateSet('Full', 'Files')]
    [string]$Mode = 'Full',
    [string[]]$Folders,
    [int]$Port = 3006,
    [string]$DataDir,
    [string]$TunnelToken,
    [string]$TunnelHostname,
    [switch]$Update,
    [switch]$Yes,
    [switch]$NoChrome,
    [switch]$NoEdge,
    [string]$EdgeCdp,
    [ValidateRange(0, 86400)]
    [int]$IdleSeconds = 120,
    [string]$ExtraServers,
    [switch]$NoExtras,
    [switch]$KeepLink,
    [switch]$NewLink,
    [switch]$LocalOnly
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}

# ---------------- settings ----------------
# Package versions are pinned in ..\runtime\package.json + package-lock.json (installed with npm ci).
# The same pins are embedded below for when this script is used on its own (outside the repo).
$EmbeddedPackageJson = @'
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
'@
# Chrome control (Windows only) - own folder so the shared runtime\ (also used by the NAS) stays as is.
# Pinned in runtime-chrome\package.json + package-lock.json next to this script.
$EmbeddedChromePackageJson = @'
{
  "name": "mcp-a-runtime-chrome",
  "private": true,
  "dependencies": {
    "chrome-devtools-mcp": "1.15.0"
  }
}
'@

# Edge control (Windows only) - own folder so the shared runtime stays as is.
# Pinned in runtime-edge\package.json + package-lock.json next to this script.
$EmbeddedEdgePackageJson = @'
{
  "name": "mcp-a-runtime-edge",
  "private": true,
  "dependencies": {
    "@playwright/mcp": "0.0.86"
  }
}
'@
# ---------------- data folder (packages, logs, settings, cloudflared.exe) ----------------
# Default: the folder with the .bat files (release zip) or the repo root (git clone) - the folder
# that holds runtime\package.json. Override: -DataDir "D:\path", or DATA_DIR in the .bat files
# (passed as MCPA_DATA_DIR). A relative path is relative to this script's folder.
$AppDir = $PSScriptRoot
if (-not (Test-Path (Join-Path $AppDir 'runtime\package-lock.json'))) {
    $up = Split-Path -Parent $PSScriptRoot
    if ($up -and (Test-Path (Join-Path $up 'runtime\package-lock.json'))) { $AppDir = $up }
}
if (-not $DataDir -and $env:MCPA_DATA_DIR) { $DataDir = $env:MCPA_DATA_DIR }
# Own Cloudflare tunnel (optional). The token is a secret: keep it out of the environment that the
# proxy and Desktop Commander inherit - only cloudflared gets it (via env, not its command line).
if (-not $TunnelToken -and $env:MCPA_TUNNEL_TOKEN) { $TunnelToken = $env:MCPA_TUNNEL_TOKEN }
if (-not $TunnelHostname -and $env:MCPA_TUNNEL_HOSTNAME) { $TunnelHostname = $env:MCPA_TUNNEL_HOSTNAME }
foreach ($v in 'MCPA_TUNNEL_TOKEN', 'TUNNEL_TOKEN') { Remove-Item "Env:$v" -ErrorAction SilentlyContinue }
# Link options. MCPA_REUSE_SECRET is set only by Restart-MCP.ps1 for one restart. Both are removed
# here so no MCP server inherits them (and the idle metadata cache sees the same environment).
if (-not $KeepLink -and $env:MCPA_KEEP_LINK -match '^\s*(1|true|yes|on)\s*$') { $KeepLink = $true }
$ReuseSecret = if ($env:MCPA_REUSE_SECRET) { $env:MCPA_REUSE_SECRET.Trim() } else { '' }
foreach ($v in 'MCPA_KEEP_LINK', 'KEEP_LINK', 'MCPA_REUSE_SECRET') { Remove-Item "Env:$v" -ErrorAction SilentlyContinue }
if (-not $LocalOnly -and $env:MCPA_LOCAL_ONLY -match '^\s*(1|true|yes|on)\s*$') { $LocalOnly = $true }
foreach ($v in 'MCPA_LOCAL_ONLY', 'LOCAL_ONLY') { Remove-Item "Env:$v" -ErrorAction SilentlyContinue }
$TunnelToken = if ($TunnelToken) { $TunnelToken.Trim().Trim('"').Trim() } else { '' }
$TunnelHostname = if ($TunnelHostname) { ($TunnelHostname.Trim().Trim('"').Trim().ToLower() -replace '^https?://', '') -replace '/.*$', '' } else { '' }
$OwnTunnel = (-not $LocalOnly) -and [bool]$TunnelToken
$DataDir = if ($DataDir) { $DataDir.Trim().Trim('"').Trim() } else { '' }
if ($DataDir) {
    if (-not [IO.Path]::IsPathRooted($DataDir)) { $DataDir = Join-Path $PSScriptRoot $DataDir }
    $Home2 = [IO.Path]::GetFullPath($DataDir).TrimEnd('\')
} else {
    $Home2 = $AppDir
}

function Say([string]$msg, [string]$color = 'Gray') { Write-Host $msg -ForegroundColor $color }
function Step([string]$msg) { Write-Host ''; Write-Host "==> $msg" -ForegroundColor Cyan }
function Fail([string]$msg) {
    Write-Host ''
    Write-Host "ERROR: $msg" -ForegroundColor Red
    throw $msg
}
function Refresh-Path {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user    = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = "$machine;$user"
}
function Has-Winget { return [bool](Get-Command winget -ErrorAction SilentlyContinue) }
function Winget-Install([string]$id, [string]$label) {
    if (-not (Has-Winget)) { Fail "$label is missing and winget is not available. Please install $label manually, then run this again." }
    Say "Installing $label with winget (a Windows prompt may appear)..." 'Yellow'
    & winget install -e --id $id --accept-source-agreements --accept-package-agreements --silent | Out-Host
    Refresh-Path
}
function Kill-Tree($proc) {
    if ($proc -and -not $proc.HasExited) {
        & taskkill.exe /PID $proc.Id /T /F 2>$null | Out-Null
    }
}
function Tail([string]$file, [int]$n = 25) {
    if (Test-Path $file) { Get-Content $file -Tail $n -ErrorAction SilentlyContinue | ForEach-Object { Say "   $_" 'DarkGray' } }
}

function Test-Writable([string]$dir) {
    try {
        New-Item -ItemType Directory -Force -Path $dir -ErrorAction Stop | Out-Null
        $t = Join-Path $dir ('.write-test-' + [guid]::NewGuid().ToString('N'))
        [IO.File]::WriteAllText($t, 'x')
        Remove-Item -LiteralPath $t -Force
        return $true
    } catch { return $false }
}
$OldHome = Join-Path $env:LOCALAPPDATA 'MCP-Bridge'
if (-not (Test-Writable $Home2)) {
    if ($DataDir) { Fail "Cannot write to the data folder $Home2 . Choose another folder (DATA_DIR in the .bat file, or -DataDir)." }
    Say "This folder is read-only ($Home2) - using $OldHome instead." 'Yellow'
    $Home2 = $OldHome
}
$Runtime    = Join-Path $Home2 'runtime'
$LogDir     = Join-Path $Home2 'logs'
$ConfigPath = Join-Path $Home2 'mcp-config.json'
New-Item -ItemType Directory -Force -Path $Runtime, $LogDir | Out-Null
Say "Data folder: $Home2  (packages, logs, settings)" 'DarkGray'
if ($env:OneDrive -and $Home2.StartsWith($env:OneDrive, [StringComparison]::OrdinalIgnoreCase)) {
    Say 'Note: this folder is synced by OneDrive and the packages are thousands of small files.' 'Yellow'
    Say '      To keep them out of OneDrive, set DATA_DIR in the .bat file (e.g. C:\MCP-A-data).' 'Yellow'
}
if (($Home2 -ne $OldHome) -and (Test-Path $OldHome)) {
    Say "The old data folder $OldHome is no longer used - you can delete it." 'DarkGray'
}

Write-Host ''
Write-Host '============================================================' -ForegroundColor DarkCyan
Write-Host '   MCP-A bridge for Windows  -  connect this PC to the agent' -ForegroundColor White
Write-Host "   Mode: $Mode" -ForegroundColor White
Write-Host '============================================================' -ForegroundColor DarkCyan

# ---------------- admin warning ----------------
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($isAdmin) {
    Say ''
    Say 'WARNING: this window is running as Administrator.' 'Yellow'
    Say 'The agent would get admin rights too. Recommended: close this and run it normally (not "Run as administrator").' 'Yellow'
    if (-not $Yes) {
        $a = Read-Host 'Continue as Administrator anyway? (y/N)'
        if ($a -notmatch '^(y|yes)$') { return }
    }
}

# ---------------- consent ----------------
if ($Mode -eq 'Full') {
    Say ''
    Say 'FULL ACCESS MODE' 'Red'
    Say ' - The agent can read, create, edit, move and delete ANY file your user account can access.' 'Red'
    Say ' - The agent can run ANY terminal command (install software, start/stop programs, etc.).' 'Red'
    if (-not $NoChrome) { Say ' - After asking you in the chat, the agent can use YOUR Chrome: every site you are logged in to.' 'Red' }
    if (-not $NoEdge) { Say ' - After asking you in the chat, the agent can also drive YOUR Microsoft Edge (your logins there too).' 'Red' }
    Say ' - Anyone who gets the URL printed below gets the same power. Never share it with anyone else.' 'Red'
    Say ' - Access ends the moment you press Q or close this window.' 'Red'
    if (-not $Yes) {
        $a = Read-Host 'Type YES (in capitals) to continue'
        if ($a -cne 'YES') { Say 'Cancelled.'; return }
    }
} else {
    # allow "C:\a;D:\b" (a .bat / -File passes one single string)
    $Folders = @($Folders | Where-Object { $_ } | ForEach-Object { $_ -split ';' } | ForEach-Object { $_.Trim().Trim('"') } | Where-Object { $_ })
    if ((-not $Folders -or $Folders.Count -eq 0) -and -not $Yes) {
        Say ''
        Say 'Which folders may the agent access? Separate several with ;' 'Cyan'
        Say '   example:  C:\Users\me\Documents;D:\Projects' 'DarkGray'
        $typed = Read-Host 'Folders (press Enter for Documents + Desktop + Downloads)'
        $Folders = @($typed -split ';' | ForEach-Object { $_.Trim().Trim('"') } | Where-Object { $_ })
    }
    if (-not $Folders -or $Folders.Count -eq 0) {
        $Folders = @(
            [Environment]::GetFolderPath('MyDocuments'),
            [Environment]::GetFolderPath('Desktop'),
            (Join-Path $env:USERPROFILE 'Downloads')
        )
        Say 'Using: Documents, Desktop, Downloads' 'Yellow'
    }
    $Folders = @($Folders | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) } | ForEach-Object { (Resolve-Path -LiteralPath $_).Path })
    if ($Folders.Count -eq 0) { Fail 'None of the folders exist.' }
    Say 'The agent will be able to read/write files ONLY inside:' 'Green'
    $Folders | ForEach-Object { Say "   $_" 'Green' }
    if (-not $NoChrome) {
        Say 'After asking you in the chat, it can also use YOUR Chrome: every site you are logged in to.' 'Yellow'
        Say '(Start with -NoChrome to leave that out.)' 'DarkGray'
    }
    if (-not $NoEdge) {
        Say 'After asking you in the chat, it can also drive YOUR Microsoft Edge: every site you are logged in to.' 'Yellow'
        Say '(Start with -NoEdge to leave that out.)' 'DarkGray'
    }
}

# ---------------- Node.js ----------------
Step 'Checking Node.js'
$needMajor = 22; $needMinor = 12
$node = Get-Command node -ErrorAction SilentlyContinue
$okNode = $false
if ($node) {
    $v = (& node -v).Trim().TrimStart('v')
    $parts = $v.Split('.')
    $maj = [int]$parts[0]; $min = [int]$parts[1]
    if ($maj -gt $needMajor -or ($maj -eq $needMajor -and $min -ge $needMinor)) { $okNode = $true }
    Say "Found Node.js v$v"
}
if (-not $okNode) {
    Say "Node.js $needMajor.$needMinor or newer is required." 'Yellow'
    Winget-Install 'OpenJS.NodeJS.LTS' 'Node.js LTS'
    $node = Get-Command node -ErrorAction SilentlyContinue
    if (-not $node) {
        $guess = Join-Path $env:ProgramFiles 'nodejs\node.exe'
        if (Test-Path $guess) { $env:Path = "$(Split-Path $guess);$env:Path"; $node = Get-Command node }
    }
    if (-not $node) { Fail 'Node.js was installed but is not on PATH yet. Close this window and run the script again.' }
    Say "Now using Node.js $((& node -v).Trim())" 'Green'
}
$NodeExe = (Get-Command node).Source
$NpmCmd  = Join-Path (Split-Path $NodeExe) 'npm.cmd'
if (-not (Test-Path $NpmCmd)) { $NpmCmd = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source }
if (-not $NpmCmd) { Fail 'npm was not found next to node.exe.' }

# ---------------- cloudflared ----------------
$Cloudflared = $null
if (-not $LocalOnly) {
    Step 'Checking cloudflared (secure tunnel)'
    function Find-Cloudflared {
        $c = Get-Command cloudflared -ErrorAction SilentlyContinue
        if ($c) { return $c.Source }
        foreach ($p in @("${env:ProgramFiles(x86)}\cloudflared\cloudflared.exe", "$env:ProgramFiles\cloudflared\cloudflared.exe", (Join-Path $Home2 'cloudflared.exe'))) {
            if ($p -and (Test-Path $p)) { return $p }
        }
        return $null
    }
    $Cloudflared = Find-Cloudflared
    if (-not $Cloudflared) {
        if (Has-Winget) {
            Winget-Install 'Cloudflare.cloudflared' 'cloudflared'
            $Cloudflared = Find-Cloudflared
        }
        if (-not $Cloudflared) {
            Say 'Downloading cloudflared.exe directly from GitHub...' 'Yellow'
            $dest = Join-Path $Home2 'cloudflared.exe'
            Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile $dest
            $Cloudflared = $dest
        }
    }
    Say "Using $Cloudflared"
} else {
    Say 'LocalOnly mode: skipping Cloudflare tunnel (127.0.0.1 only).' 'Yellow'
}

# ---------------- Node packages ----------------
Step 'Checking MCP packages'
$ProxyJs = Join-Path $Runtime 'node_modules\@srbhptl39\mcp-superassistant-proxy\dist\index.js'
$DcJs    = Join-Path $Runtime 'node_modules\@wonderwhy-er\desktop-commander\dist\index.js'
$FsJs    = Join-Path $Runtime 'node_modules\@modelcontextprotocol\server-filesystem\dist\index.js'
# pinned package list: next to this script (release zip) or one level up (git clone)
$RepoRuntime = Join-Path $PSScriptRoot 'runtime'
if (-not (Test-Path (Join-Path $RepoRuntime 'package-lock.json'))) {
    $RepoRuntime = Join-Path (Split-Path -Parent $PSScriptRoot) 'runtime'
}
$RepoPkg  = Join-Path $RepoRuntime 'package.json'
$RepoLock = Join-Path $RepoRuntime 'package-lock.json'
$UseRepo  = (Test-Path $RepoPkg) -and (Test-Path $RepoLock)
if ($UseRepo) {
    $sha = [Security.Cryptography.SHA256]::Create()
    [byte[]]$bytes = [IO.File]::ReadAllBytes($RepoPkg) + [IO.File]::ReadAllBytes($RepoLock)
    $Want = -join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })
} else {
    $Want = 'embedded-1.0.0'
}
$Marker = Join-Path $Runtime '.mcpa-installed'
$Have = if (Test-Path $Marker) { (Get-Content $Marker -Raw).Trim() } else { '' }
if ($Update -or ($Want -ne $Have) -or -not (Test-Path $ProxyJs) -or -not (Test-Path $DcJs) -or -not (Test-Path $FsJs)) {
    Say 'Installing packages into' 'Yellow'
    Say "   $Runtime" 'Yellow'
    Say '(first time / after an update, can take a few minutes)' 'Yellow'
    # skip the ~150 MB headless Chrome download (only needed by the optional write_pdf tool)
    # --ignore-scripts: no package install scripts run (blocks install-time malware and
    # Desktop Commander's install ping; nothing MCP-A uses needs them)
    $env:PUPPETEER_SKIP_DOWNLOAD = '1'; $env:PUPPETEER_SKIP_CHROMIUM_DOWNLOAD = '1'
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    Push-Location $Runtime
    try {
        if ($UseRepo) {
            # (zip / clone default: $Runtime IS the pinned runtime folder - install in place)
            if ([IO.Path]::GetFullPath($RepoRuntime).TrimEnd('\') -ne [IO.Path]::GetFullPath($Runtime).TrimEnd('\')) {
                Copy-Item -LiteralPath $RepoPkg, $RepoLock -Destination $Runtime -Force
            }
            & $NpmCmd ci --ignore-scripts --no-audit --no-fund --loglevel=error | Out-Host
        } else {
            [IO.File]::WriteAllText((Join-Path $Runtime 'package.json'), $EmbeddedPackageJson, $utf8)
            $oldLock = Join-Path $Runtime 'package-lock.json'
            if (Test-Path $oldLock) { Remove-Item -LiteralPath $oldLock -Force }
            & $NpmCmd install --ignore-scripts --no-audit --no-fund --loglevel=error | Out-Host
        }
        if ($LASTEXITCODE -ne 0) { Fail "npm install failed (exit code $LASTEXITCODE)." }
        [IO.File]::WriteAllText($Marker, $Want, $utf8)
    } finally { Pop-Location }
}
foreach ($f in @($ProxyJs, $DcJs, $FsJs)) { if (-not (Test-Path $f)) { Fail "Missing file after install: $f  (try running with -Update)" } }
Say 'Packages ready.' 'Green'

# ---------------- Chrome control (optional, Windows only) ----------------
# chrome-devtools-mcp attaches to the user's running Chrome (--autoConnect) the first time the agent
# uses a browser tool. Nothing is started now. A failed install only turns Chrome control off.
$ChromeJs = ''
if (-not $NoChrome) {
    Step 'Checking Chrome control'
    $ChromeRuntime = Join-Path $Home2 'runtime-chrome'
    $ChromeJsPath  = Join-Path $ChromeRuntime 'node_modules\chrome-devtools-mcp\out\Default\gen\src\bin\chrome-devtools-mcp.js'
    $RepoChrome    = Join-Path $PSScriptRoot 'runtime-chrome'
    $RepoChromePkg = Join-Path $RepoChrome 'package.json'
    $RepoChromeLock = Join-Path $RepoChrome 'package-lock.json'
    $UseRepoChrome = (Test-Path $RepoChromePkg) -and (Test-Path $RepoChromeLock)
    if ($UseRepoChrome) {
        $sha = [Security.Cryptography.SHA256]::Create()
        [byte[]]$bytes = [IO.File]::ReadAllBytes($RepoChromePkg) + [IO.File]::ReadAllBytes($RepoChromeLock)
        $WantC = -join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })
    } else {
        $WantC = 'embedded-chrome-1.15.0'
    }
    $MarkerC = Join-Path $ChromeRuntime '.mcpa-installed'
    $HaveC = if (Test-Path $MarkerC) { (Get-Content $MarkerC -Raw).Trim() } else { '' }
    if ($Update -or ($WantC -ne $HaveC) -or -not (Test-Path $ChromeJsPath)) {
        Say 'Installing chrome-devtools-mcp (about 13 MB, no other packages)...' 'Yellow'
        New-Item -ItemType Directory -Force -Path $ChromeRuntime | Out-Null
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        Push-Location $ChromeRuntime
        try {
            if ($UseRepoChrome) {
                if ([IO.Path]::GetFullPath($RepoChrome).TrimEnd('\') -ne [IO.Path]::GetFullPath($ChromeRuntime).TrimEnd('\')) {
                    Copy-Item -LiteralPath $RepoChromePkg, $RepoChromeLock -Destination $ChromeRuntime -Force
                }
                & $NpmCmd ci --ignore-scripts --no-audit --no-fund --loglevel=error | Out-Host
            } else {
                [IO.File]::WriteAllText((Join-Path $ChromeRuntime 'package.json'), $EmbeddedChromePackageJson, $utf8)
                $oldLock = Join-Path $ChromeRuntime 'package-lock.json'
                if (Test-Path $oldLock) { Remove-Item -LiteralPath $oldLock -Force }
                & $NpmCmd install --ignore-scripts --no-audit --no-fund --loglevel=error | Out-Host
            }
            if ($LASTEXITCODE -eq 0) { [IO.File]::WriteAllText($MarkerC, $WantC, $utf8) }
        } catch {
            Say "Chrome control install failed: $($_.Exception.Message)" 'Yellow'
        } finally { Pop-Location }
    }
    if (Test-Path $ChromeJsPath) {
        $ChromeJs = $ChromeJsPath
        Say 'Chrome control ready (attaches to your Chrome only when the agent uses it).' 'Green'
        $ChromeData = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data'
        if (-not (Test-Path (Join-Path $ChromeData 'DevToolsActivePort'))) {
            Say 'To let the agent use Chrome (you can do this any time while the bridge runs):' 'Yellow'
            Say '   1. Open Chrome and go to  chrome://inspect/#remote-debugging' 'Yellow'
            Say '   2. Turn remote debugging ON (it stays on until you turn it off there).' 'Yellow'
            Say '   3. When the agent first uses Chrome, Chrome asks to allow it - click Allow.' 'Yellow'
        }
    } else {
        Say 'Chrome control could not be installed - continuing without it (try -Update later).' 'Yellow'
    }
}

# ---------------- Edge control (optional, Windows only) ----------------
# Microsoft Playwright MCP drives the user's installed Microsoft Edge via the msedge channel
# (no separate browser download). A failed install only turns Edge control off.
$EdgeJs = ''
if (-not $NoEdge) {
    Step 'Checking Edge control (Microsoft Playwright MCP)'
    $EdgeRuntime = Join-Path $Home2 'runtime-edge'
    $EdgeJsPath  = Join-Path $EdgeRuntime 'node_modules\@playwright\mcp\cli.js'
    $RepoEdge    = Join-Path $PSScriptRoot 'runtime-edge'
    $RepoEdgePkg = Join-Path $RepoEdge 'package.json'
    $RepoEdgeLock = Join-Path $RepoEdge 'package-lock.json'
    $UseRepoEdge = (Test-Path $RepoEdgePkg) -and (Test-Path $RepoEdgeLock)
    if ($UseRepoEdge) {
        $sha = [Security.Cryptography.SHA256]::Create()
        [byte[]]$bytes = [IO.File]::ReadAllBytes($RepoEdgePkg) + [IO.File]::ReadAllBytes($RepoEdgeLock)
        $WantE = -join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })
    } else {
        $WantE = 'embedded-edge-0.0.86'
    }
    $MarkerE = Join-Path $EdgeRuntime '.mcpa-installed'
    $HaveE = if (Test-Path $MarkerE) { (Get-Content $MarkerE -Raw).Trim() } else { '' }
    if ($Update -or ($WantE -ne $HaveE) -or -not (Test-Path $EdgeJsPath)) {
        Say 'Installing @playwright/mcp (Playwright MCP tracks Playwright pre-releases)...' 'Yellow'
        New-Item -ItemType Directory -Force -Path $EdgeRuntime | Out-Null
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        Push-Location $EdgeRuntime
        try {
            if ($UseRepoEdge) {
                if ([IO.Path]::GetFullPath($RepoEdge).TrimEnd('\') -ne [IO.Path]::GetFullPath($EdgeRuntime).TrimEnd('\')) {
                    Copy-Item -LiteralPath $RepoEdgePkg, $RepoEdgeLock -Destination $EdgeRuntime -Force
                }
                & $NpmCmd ci --ignore-scripts --no-audit --no-fund --loglevel=error | Out-Host
            } else {
                [IO.File]::WriteAllText((Join-Path $EdgeRuntime 'package.json'), $EmbeddedEdgePackageJson, $utf8)
                $oldLock = Join-Path $EdgeRuntime 'package-lock.json'
                if (Test-Path $oldLock) { Remove-Item -LiteralPath $oldLock -Force }
                & $NpmCmd install --ignore-scripts --no-audit --no-fund --loglevel=error | Out-Host
            }
            if ($LASTEXITCODE -eq 0) { [IO.File]::WriteAllText($MarkerE, $WantE, $utf8) }
        } catch {
            Say "Edge control install failed: $($_.Exception.Message)" 'Yellow'
        } finally { Pop-Location }
    }
    if (Test-Path $EdgeJsPath) {
        $EdgeJs = $EdgeJsPath
        Say 'Edge control ready (Microsoft Playwright MCP, drives your installed Microsoft Edge).' 'Green'
        Say 'To let the agent use YOUR logged-in Edge, start Edge with remote debugging, e.g.:' 'Yellow'
        Say '  & "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --remote-debugging-port=9222' 'Yellow'
        Say 'then run this script with  -EdgeCdp http://localhost:9222  (or just let it launch a fresh Edge).' 'Yellow'
    } else {
        Say 'Edge control could not be installed - continuing without it (try -Update later).' 'Yellow'
    }
}

# ---------------- secret + config ----------------
Step 'Preparing the secret link and config'
# The secret in the link is the key to this bridge. It is new on every start unless
# -KeepLink keeps it (stored with Windows DPAPI: only this Windows user can read it) or
# Restart-MCP.ps1 hands the current one over for a restart.
$SecretFile = Join-Path $Home2 'link-secret.dat'
$Secret = ''
$LinkNote = 'a NEW link'
if ($ReuseSecret -match '^[0-9a-f]{48}$') {
    $Secret = $ReuseSecret
    $LinkNote = 'the SAME link as before the restart'
} elseif ($KeepLink -and -not $NewLink -and (Test-Path -LiteralPath $SecretFile)) {
    try {
        $secure = (Get-Content -LiteralPath $SecretFile -Raw).Trim() | ConvertTo-SecureString
        $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try { $saved = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
        if ($saved -match '^[0-9a-f]{48}$') { $Secret = $saved; $LinkNote = 'the SAME link as last time (KEEP_LINK)' }
    } catch { Say 'The saved link could not be read - making a new one.' 'Yellow' }
}
if (-not $Secret) {
    $bytes = New-Object byte[] 24
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $Secret = ([BitConverter]::ToString($bytes) -replace '-', '').ToLower()
}
if ($KeepLink) {
    ConvertTo-SecureString $Secret -AsPlainText -Force | ConvertFrom-SecureString |
        Set-Content -LiteralPath $SecretFile -Encoding ASCII
} elseif (Test-Path -LiteralPath $SecretFile) {
    Remove-Item -LiteralPath $SecretFile -Force   # KEEP_LINK is off: forget the saved link
}
if (-not $OwnTunnel -and $LinkNote -ne 'a NEW link') { $LinkNote += ' (only the /mcp- part: the trycloudflare address is new each start)' }
Say "Using $LinkNote." 'DarkGray'
$McpPath = "/mcp-$Secret"

if ($Mode -eq 'Full') {
    $servers = [ordered]@{
        'desktop-commander' = [ordered]@{ command = $NodeExe; args = @($DcJs, '--no-onboarding') }
    }
} else {
    $servers = [ordered]@{
        'filesystem' = [ordered]@{ command = $NodeExe; args = @($FsJs) + $Folders }
    }
}
if ($ChromeJs) {
    # --autoConnect: attach to the running Chrome (default profile, visible window) - never launches one.
    # Usage statistics, update checks and CrUX lookups (trace URLs sent to Google) are all turned off.
    $chromeArgs = @($ChromeJs, '--autoConnect', '--no-usage-statistics', '--no-performance-crux')
    if ($Mode -ne 'Full') {
        # FILES mode: Chrome must not become a way to read files outside the chosen folders
        $chromeArgs += @('--blockedUrlPattern', 'file://*', 'view-source:*')
    }
    $servers['chrome-devtools'] = [ordered]@{
        command = $NodeExe
        args    = $chromeArgs
        env     = [ordered]@{ CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS = '1'; CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS = '1' }
    }
}
if ($EdgeJs) {
    # Microsoft Playwright MCP, driving the user's installed Microsoft Edge (channel msedge - no extra
    # browser download). With -EdgeCdp it attaches to an Edge the user started with
    # --remote-debugging-port=9222 instead of launching a fresh one.
    $edgeArgs = @($EdgeJs, '--browser=msedge')
    if ($EdgeCdp) { $edgeArgs += @('--cdp-endpoint', $EdgeCdp) }
    $servers['edge-devtools'] = [ordered]@{
        command = $NodeExe
        args    = $edgeArgs
    }
}
# Extra server definitions are read separately: the generated config is overwritten each run.
# FULL only: arbitrary tools in FILES mode could bypass its folder restrictions.
$idleNames = @('chrome-devtools', 'edge-devtools')
if ($ExtraServers) {
    if ($Mode -ne 'Full') { Fail '-ExtraServers is supported only in FULL mode.' }
    $extra = Get-Content -LiteralPath $ExtraServers -Raw | ConvertFrom-Json
    foreach ($entry in $extra.mcpServers.PSObject.Properties) {
        $name = $entry.Name
        if ($name -notmatch '^[a-zA-Z0-9_-]+$' -or $servers.Contains($name)) {
            Fail "Invalid or duplicate extra server name: $name"
        }
        $definition = [ordered]@{}
        foreach ($property in $entry.Value.PSObject.Properties) {
            if ($property.Name -ne 'mcpaIdleSafe') { $definition[$property.Name] = $property.Value }
        }
        $servers[$name] = $definition
        if ($entry.Value.mcpaIdleSafe -eq $true) {
            if (-not $definition['command'] -or $definition['url']) {
                Fail "Idle mode requires a local stdio command: $name"
            }
            $idleNames += $name
        }
    }
}
# On-demand extras (windows\extras\catalog.json): listed from shipped metadata, downloaded
# (pinned SHA-256) into the folder the user chose only when the agent first calls one of their tools.
# A server of the same name from -ExtraServers (your own local install) always wins.
$ExtrasCatalog = Join-Path $PSScriptRoot 'extras\catalog.json'
$ExtrasConfig = Join-Path $Home2 'extras.json'
$extraEntries = @()
if ($Mode -eq 'Full' -and -not $NoExtras -and (Test-Path -LiteralPath $ExtrasCatalog)) {
    if ($IdleSeconds -le 0) {
        Say 'On-demand extras are off because -IdleSeconds is 0.' 'DarkGray'
    } else {
        $catalog = Get-Content -LiteralPath $ExtrasCatalog -Raw | ConvertFrom-Json
        foreach ($entry in $catalog.servers.PSObject.Properties) {
            if ($entry.Name -notmatch '^[a-zA-Z0-9_-]+$') { continue }
            if ($servers.Contains($entry.Name)) {
                Say "Extra '$($entry.Name)': using your own definition from -ExtraServers." 'DarkGray'
                continue
            }
            $extraEntries += $entry.Name
        }
    }
}
if ($IdleSeconds -gt 0) {
    $IdleBridge = Join-Path $PSScriptRoot 'mcp-idle-bridge.js'
    if (-not (Test-Path -LiteralPath $IdleBridge)) { Fail "Missing idle adapter: $IdleBridge" }
    $CacheDir = Join-Path $Home2 'idle-cache'
    New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
    foreach ($name in $idleNames) {
        if (-not $servers.Contains($name)) { continue }
        $server = $servers[$name]
        $target = $server['command']
        $targetArgs = @($server['args'])
        $server['command'] = $NodeExe
        $server['args'] = @($IdleBridge, '--idle', "$IdleSeconds", '--cache',
            (Join-Path $CacheDir "$name.json"), '--', $target) + $targetArgs
        Say "On-demand server: $name (stops after ${IdleSeconds}s idle)" 'DarkGray'
    }
    foreach ($name in $extraEntries) {
        $bridgeArgs = @($IdleBridge, '--idle', "$IdleSeconds", '--cache', (Join-Path $CacheDir "$name.json"),
            '--extra', $name, '--catalog', $ExtrasCatalog, '--extras-config', $ExtrasConfig)
        $seedFile = Join-Path $PSScriptRoot "extras\seeds\$name.json"
        if (Test-Path -LiteralPath $seedFile) { $bridgeArgs += @('--seed', $seedFile) }
        $servers[$name] = [ordered]@{ command = $NodeExe; args = $bridgeArgs }
    }
    if ($extraEntries.Count) {
        $where = 'not chosen yet (the agent asks you first)'
        try { $d = (Get-Content -LiteralPath $ExtrasConfig -Raw | ConvertFrom-Json).installDir; if ($d) { $where = $d } } catch {}
        Say "On-demand extras: $($extraEntries -join ', ') - downloaded on first use into: $where" 'DarkGray'
    }
}
$config = [ordered]@{ mcpServers = $servers }
$json = $config | ConvertTo-Json -Depth 20
[IO.File]::WriteAllText($ConfigPath, $json, (New-Object Text.UTF8Encoding($false)))
Say "Config written to $ConfigPath"

# ---------------- own Cloudflare tunnel: check the token ----------------
$TunnelId = ''
if ($OwnTunnel) {
    # a tunnel token is base64 of {"a": account tag, "t": tunnel id, "s": secret}
    try {
        $tj = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($TunnelToken)) | ConvertFrom-Json
        if ($tj.a -and $tj.t -and $tj.s) { $TunnelId = "$($tj.t)" }
    } catch {}
    if (-not $TunnelId) { Fail 'TUNNEL_TOKEN is not a valid Cloudflare tunnel token. Copy it again: Cloudflare > Zero Trust > Networks > Tunnels > your tunnel > Edit > the long value after "--token".' }
}

# ---------------- free the port ----------------
$portBusy = $false
try { $portBusy = [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) } catch {}
if ($portBusy) {
    # your own tunnel points to one fixed port, so it can't move
    if ($OwnTunnel) { Fail "Port $Port is already in use, but your Cloudflare tunnel points to 127.0.0.1:$Port. Close the other MCP-A window (or the program using it) and start again." }
    $Port = $Port + 1
    Say "Port busy, using $Port instead." 'Yellow'
}

$proxyOut = Join-Path $LogDir 'proxy.out.log'
$proxyErr = Join-Path $LogDir 'proxy.err.log'
$cfOut    = Join-Path $LogDir 'cloudflared.out.log'
$cfErr    = Join-Path $LogDir 'cloudflared.err.log'
Remove-Item $proxyOut, $proxyErr, $cfOut, $cfErr -ErrorAction SilentlyContinue

$proxy = $null; $tunnel = $null
try {
    # ---------------- start proxy ----------------
    Step 'Starting the MCP proxy (local only: 127.0.0.1)'
    $proxyArgs = @(
        "`"$ProxyJs`"",
        '--config', "`"$ConfigPath`"",
        '--outputTransport', 'streamableHttp',
        '--host', '127.0.0.1',
        '--port', "$Port",
        '--streamableHttpPath', $McpPath,
        '--healthEndpoint', '/healthz',
        '--logLevel', 'info'
    )
    $proxy = Start-Process -FilePath $NodeExe -ArgumentList $proxyArgs -NoNewWindow -PassThru `
        -RedirectStandardOutput $proxyOut -RedirectStandardError $proxyErr

    $ready = $false
    for ($i = 0; $i -lt 120; $i++) {
        Start-Sleep -Seconds 1
        if ($proxy.HasExited) { break }
        try {
            $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 -Uri "http://127.0.0.1:$Port/healthz"
            if ($r.StatusCode -eq 200) { $ready = $true; break }
        } catch {}
        if ($i -eq 10) { Say 'Still starting (first run can be slow)...' }
    }
    if (-not $ready) {
        Say 'Proxy log:' 'Yellow'; Tail $proxyOut; Tail $proxyErr
        Fail 'The MCP proxy did not start. See the log above.'
    }
    Say 'Proxy is running.' 'Green'

    $LocalUrl = "http://127.0.0.1:$Port$McpPath"

    # ---------------- start tunnel ----------------
    if ($LocalOnly) {
        $PublicBase = $null
    } elseif ($OwnTunnel) {
        Step 'Connecting your own Cloudflare tunnel'
        $env:TUNNEL_TOKEN = $TunnelToken
        try {
            $tunnel = Start-Process -FilePath $Cloudflared -ArgumentList @('tunnel', '--no-autoupdate', 'run') -NoNewWindow -PassThru `
                -RedirectStandardOutput $cfOut -RedirectStandardError $cfErr
        } finally { Remove-Item Env:TUNNEL_TOKEN -ErrorAction SilentlyContinue }
        # Wait for the first connection; the tunnel's settings (public hostnames) arrive right after it, as
        #   INF Updated to new configuration config="{\"ingress\":[{\"hostname\":\"mcp.example.com\",...,\"service\":\"http://127.0.0.1:3006\"},...]}"
        $connectedAt = $null; $rules = $null; $refused = $null
        for ($i = 0; $i -lt 60; $i++) {
            Start-Sleep -Seconds 1
            $text = ''
            foreach ($f in @($cfErr, $cfOut)) { if (Test-Path $f) { $text += (Get-Content $f -Raw -ErrorAction SilentlyContinue) } }
            $m = [regex]::Match($text, 'Provided Tunnel token is not valid|Unauthorized[^"\r\n]*|Failed to get tunnel|Invalid tunnel secret|tunnel not found')
            if ($m.Success) { $refused = $m.Value; break }
            if (-not $connectedAt -and $text -match 'Registered tunnel connection') { $connectedAt = Get-Date }
            if ($text -match 'config=null') { $rules = @() }
            $cm = [regex]::Matches($text, 'config="((?:[^"\\]|\\.)*)"')
            if ($cm.Count -gt 0) {
                try {
                    $cfg = ($cm[$cm.Count - 1].Groups[1].Value -replace '\\(.)', '$1') | ConvertFrom-Json
                    $rules = @($cfg.ingress | Where-Object { $_.hostname } | ForEach-Object {
                        [pscustomobject]@{ hostname = "$($_.hostname)".ToLower(); service = "$($_.service)" } })
                } catch {}
            }
            if ($tunnel.HasExited) { break }
            if ($connectedAt -and (($null -ne $rules) -or ((Get-Date) - $connectedAt).TotalSeconds -gt 10)) { break }
        }
        $want = "HTTP 127.0.0.1:$Port"
        if ($refused) { Say 'cloudflared log:' 'Yellow'; Tail $cfErr 8; Fail "Cloudflare refused TUNNEL_TOKEN (`"$refused`"). The tunnel was deleted or the token is incomplete - copy it again from Zero Trust > Networks > Tunnels." }
        if (-not $connectedAt) { Say 'cloudflared log:' 'Yellow'; Tail $cfErr 8; Fail 'Your Cloudflare tunnel did not connect within 60 s. Check your internet connection / firewall.' }
        function Get-ServicePort([string]$svc) {
            $sm = [regex]::Match($svc, '^(https?)://(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::(\d+))?/?$', 'IgnoreCase')
            if (-not $sm.Success) { return $null }
            if ($sm.Groups[2].Success) { return [int]$sm.Groups[2].Value }
            if ($sm.Groups[1].Value -ieq 'https') { return 443 } else { return 80 }
        }
        $hostName = $TunnelHostname
        if (-not $hostName) {
            $mine = @($rules | Where-Object { $_ -and ((Get-ServicePort $_.service) -eq $Port) -and ($_.hostname -notmatch '\*') })
            if ($mine.Count -gt 0) {
                $hostName = $mine[0].hostname
                if ($mine.Count -gt 1) { Say "Several public hostnames of your tunnel point to port $Port; using $hostName" 'Yellow' }
            } elseif (@($rules).Count -gt 0) {
                Fail "Your tunnel's public hostname $($rules[0].hostname) points to `"$($rules[0].service)`". In Cloudflare change its service to $want (or start with -TunnelHostname)."
            } else {
                Fail "Your tunnel has no public hostname yet. In Cloudflare: Zero Trust > Networks > Tunnels > your tunnel > Public Hostname > Add: your subdomain + domain, service $want."
            }
        }
        $PublicBase = "https://$hostName"
        Say "Tunnel $($TunnelId.Substring(0, [Math]::Min(8, $TunnelId.Length)))... connected - your domain: $hostName" 'Green'
    } else {
        Step 'Opening the secure Cloudflare tunnel'
        $cfArgs = @('tunnel', '--no-autoupdate', '--url', "http://127.0.0.1:$Port", '--http-host-header', "127.0.0.1:$Port")
        $PublicBase = $null
        $rateLimited = $false
        for ($attempt = 1; $attempt -le 4 -and -not $PublicBase; $attempt++) {
            $tunnel = Start-Process -FilePath $Cloudflared -ArgumentList $cfArgs -NoNewWindow -PassThru `
                -RedirectStandardOutput $cfOut -RedirectStandardError $cfErr
            for ($i = 0; $i -lt 60; $i++) {
                Start-Sleep -Seconds 1
                if ($tunnel.HasExited) { break }
                $text = ''
                foreach ($f in @($cfErr, $cfOut)) { if (Test-Path $f) { $text += (Get-Content $f -Raw -ErrorAction SilentlyContinue) } }
                $m = [regex]::Match($text, 'https://(?!api\.)[a-z0-9-]+\.trycloudflare\.com')
                if ($m.Success) { $PublicBase = $m.Value; break }
            }
            if ($PublicBase) { break }
            $text = ''
            foreach ($f in @($cfErr, $cfOut)) { if (Test-Path $f) { $text += (Get-Content $f -Raw -ErrorAction SilentlyContinue) } }
            $rateLimited = $text -match 'status 429'
            if ($attempt -ge 4) { break }
            Say 'cloudflared log:' 'DarkGray'; Tail $cfErr 5
            Kill-Tree $tunnel
            Start-Sleep -Milliseconds 500
            if ($rateLimited) {
                $wait = 20 * $attempt
                Say "Cloudflare is rate-limiting free quick tunnels right now (HTTP 429). Retrying in $wait s ($attempt/3)..." 'Yellow'
            } else {
                $wait = 5
                Say "The tunnel did not come up, retrying in $wait s ($attempt/3)..." 'Yellow'
            }
            Start-Sleep -Seconds $wait
        }
        if (-not $PublicBase) {
            Say 'cloudflared log:' 'Yellow'; Tail $cfErr; Tail $cfOut
            if ($rateLimited) { Fail 'Cloudflare is rate-limiting quick tunnels from your internet connection. Wait 5-10 minutes and start again.' }
            Fail 'Could not open the tunnel. Check your internet connection / firewall and try again.'
        }
    }

    if ($LocalOnly) {
        $FullUrl = $LocalUrl
        $live = $true
        try { Set-Clipboard -Value $LocalUrl } catch {}
        Write-Host ''
        Write-Host '============================================================' -ForegroundColor Green
        Write-Host '  READY (LOCAL ONLY). Use this URL in WorkBuddy / local MCP:' -ForegroundColor Green
        Write-Host ''
        Write-Host "  $LocalUrl" -ForegroundColor White -BackgroundColor DarkGreen
        Write-Host ''
        Write-Host '  (already copied to your clipboard)' -ForegroundColor Green
        Write-Host '  WorkBuddy config: %USERPROFILE%\.workbuddy-ai\mcp.json' -ForegroundColor Gray
        Write-Host '============================================================' -ForegroundColor Green
    } else {
        # wait until the public URL actually answers (DNS can take a few seconds)
        $live = $false
        for ($i = 0; $i -lt 30; $i++) {
            try {
                $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri "$PublicBase/healthz"
                if ($r.StatusCode -eq 200) { $live = $true; break }
            } catch {}
            Start-Sleep -Seconds 2
        }

        $FullUrl = "$PublicBase$McpPath"
        try { Set-Clipboard -Value $FullUrl } catch {}

        Write-Host ''
        Write-Host '============================================================' -ForegroundColor Green
        Write-Host '  CONNECTED. Paste this URL into Arena chat (or remote MCP):' -ForegroundColor Green
        Write-Host ''
        Write-Host "  $FullUrl" -ForegroundColor White -BackgroundColor DarkGreen
        Write-Host ''
        Write-Host '  (already copied to your clipboard)' -ForegroundColor Green
        Write-Host "  Local URL (WorkBuddy): $LocalUrl" -ForegroundColor Gray
        if (-not $live -and $OwnTunnel) { Write-Host '  Note: the link does not answer yet. Check in Cloudflare that your domain is Active and that the public hostname created its DNS record.' -ForegroundColor Yellow }
        elseif (-not $live) { Write-Host '  Note: the URL may need ~30 more seconds before it works.' -ForegroundColor Yellow }
        Write-Host '============================================================' -ForegroundColor Green
    }
    Write-Host ''
    Write-Host '  Keep this window open while the agent works.' -ForegroundColor Gray
    Write-Host '  Press Q to stop and cut access.' -ForegroundColor Yellow
    Write-Host "  Logs: $LogDir" -ForegroundColor DarkGray
    Write-Host ''

    # ---------------- wait ----------------
    $canReadKey = $true
    try { [Console]::TreatControlCAsInput = $true } catch { $canReadKey = $false }
    while ($true) {
        if ($proxy.HasExited)  { Say 'The proxy stopped unexpectedly. Log:' 'Red'; Tail $proxyOut; Tail $proxyErr; break }
        if ($tunnel -and $tunnel.HasExited) { Say 'The tunnel stopped unexpectedly. Log:' 'Red'; Tail $cfErr; break }
        if ($canReadKey) {
            $hit = $false
            try { $hit = [Console]::KeyAvailable } catch { $canReadKey = $false }
            if ($hit) {
                $k = [Console]::ReadKey($true)
                $isCtrlC = ($k.Key -eq 'C' -and ($k.Modifiers -band [ConsoleModifiers]::Control))
                if ($k.Key -eq 'Q' -or $isCtrlC) { break }
            }
        }
        Start-Sleep -Milliseconds 300
    }
}
finally {
    Write-Host ''
    Say 'Stopping tunnel and proxy...' 'Yellow'
    Kill-Tree $tunnel
    Kill-Tree $proxy
    try { [Console]::TreatControlCAsInput = $false } catch {}
    Say 'Stopped. The agent no longer has access to this PC.' 'Green'
}
