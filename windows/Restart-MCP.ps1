<#
  Restart-MCP.ps1 - restart the running MCP-A bridge and keep the SAME link.
  ---------------------------------------------------------------------------
  For an agent (mcpa restart, only after the user agreed) or for you. It finds the bridge that
  was started from this folder, schedules a restart in a separate hidden process, stops the
  bridge window (and everything it started: tools, MCP-owned browser windows, running commands)
  and starts the same .bat again. The new bridge reuses the current secret, so the link stays
  the same. Your own Chrome/Edge/PowerPoint are not part of the bridge and are not closed.

    powershell -ExecutionPolicy Bypass -File Restart-MCP.ps1            restart in 15 seconds
    powershell -ExecutionPolicy Bypass -File Restart-MCP.ps1 -Check     only show what it would do
  Log: %TEMP%\mcpa-restart.log (never contains the link).
#>
param(
    [ValidateRange(3, 600)]
    [int]$DelaySeconds = 15,
    [string]$SecretSha256,
    [switch]$Check,
    [switch]$Detached,
    [string]$LogFile   # internal: the helper writes to the same log as the caller
)
$ErrorActionPreference = 'Stop'
$Log = if ($LogFile) { $LogFile } else { Join-Path $env:TEMP 'mcpa-restart.log' }
function Log([string]$s) {
    $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $s
    Add-Content -LiteralPath $Log -Value $line
    if (-not $Detached) { Write-Output $s }
}
function Sha256([string]$s) {
    $h = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::ASCII.GetBytes($s))
    -join ($h | ForEach-Object { $_.ToString('x2') })
}
# One spelling per file: 8.3 short names (C:\Users\RUNNER~1\...) and long names compare equal.
$Fso = New-Object -ComObject Scripting.FileSystemObject
function Canonical([string]$path) {
    try { $Fso.GetFile($path).ShortPath.ToLower() } catch { $path.ToLower() }
}
function Find-Bridge {
    $launcherPath = Canonical (Join-Path $PSScriptRoot 'Start-MCP.ps1')
    $all = @(Get-CimInstance Win32_Process)
    $found = @()
    foreach ($p in $all | Where-Object { $_.CommandLine -like '*mcp-superassistant-proxy*' -and $_.CommandLine -like '*--streamableHttpPath*' }) {
        $m = [regex]::Match($p.CommandLine, '/mcp-([0-9a-f]{48})')
        if (-not $m.Success) { continue }
        $launcher = $all | Where-Object ProcessId -eq $p.ParentProcessId
        if (-not $launcher -or -not $launcher.CommandLine) { continue }
        $lp = [regex]::Match($launcher.CommandLine, '(?i)([A-Za-z]:\\[^"]*?Start-MCP\.ps1)')
        if (-not $lp.Success -or -not (Test-Path -LiteralPath $lp.Groups[1].Value)) { continue }
        if ((Canonical $lp.Groups[1].Value) -ne $launcherPath) { continue }
        if ($SecretSha256 -and (Sha256 $m.Groups[1].Value) -ne $SecretSha256.ToLower()) { continue }
        $window = $all | Where-Object ProcessId -eq $launcher.ParentProcessId
        $bat = ''
        if ($window -and $window.Name -eq 'cmd.exe' -and $window.CommandLine) {
            $b = [regex]::Match($window.CommandLine, '([A-Za-z]:\\[^"]*?\.bat)')
            if ($b.Success -and (Test-Path -LiteralPath $b.Groups[1].Value)) { $bat = $b.Groups[1].Value }
        }
        $port = [regex]::Match($p.CommandLine, '--port\s+"?(\d+)').Groups[1].Value
        $mode = [regex]::Match($launcher.CommandLine, '-Mode\s+(\w+)').Groups[1].Value
        $cf = @($all | Where-Object { $_.ParentProcessId -eq $launcher.ProcessId -and $_.Name -like 'cloudflared*' })
        $quick = [bool]($cf | Where-Object { $_.CommandLine -like '*--url*' })
        $found += [pscustomobject]@{
            Secret = $m.Groups[1].Value; Launcher = $launcher; Window = $window; Bat = $bat
            Port = [int]$(if ($port) { $port } else { 3006 }); Mode = $(if ($mode) { $mode } else { 'Full' })
            QuickTunnel = $quick
        }
    }
    if ($found.Count -eq 0) { throw 'no running bridge was started from this folder' }
    if ($found.Count -gt 1) { throw 'more than one bridge runs from this folder; restart it by hand' }
    $found[0]
}
function Listening([int]$port) {
    [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
}

if (-not $Detached) {
    $b = Find-Bridge
    $how = if ($b.Bat) { 'start ' + (Split-Path -Leaf $b.Bat) + ' again' } else { 'start Start-MCP.ps1 again with the same arguments' }
    if ($Check) {
        Write-Output ("Bridge found: mode $($b.Mode), port $($b.Port), launcher pid $($b.Launcher.ProcessId).")
        if ($b.QuickTunnel) {
            Write-Output ("A restart would stop it and $how. Quick tunnel: the /mcp- secret is kept, but the trycloudflare address WILL change.")
        } else {
            Write-Output ("A restart would stop it and $how, keeping the same link.")
        }
        exit 0
    }
    $self = $MyInvocation.MyCommand.Path
    $cmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $self +
           '" -Detached -DelaySeconds ' + $DelaySeconds + ' -LogFile "' + $Log + '"'
    if ($SecretSha256) { $cmd += ' -SecretSha256 ' + $SecretSha256 }
    # Created by WMI, so it is not a child of the bridge and survives stopping it.
    $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = $PSScriptRoot }
    if ($r.ReturnValue -ne 0) { throw "could not start the restart helper (WMI code $($r.ReturnValue))" }
    Log "Restart scheduled in $DelaySeconds s: will stop the bridge and $how, keeping the same link."
    Write-Output "Log: $Log"
    exit 0
}

try {
    Log "restart helper started; waiting $DelaySeconds s"
    Start-Sleep -Seconds $DelaySeconds
    $b = Find-Bridge
    $target = if ($b.Bat) { $b.Window } else { $b.Launcher }
    $relaunch = $null
    if (-not $b.Bat) {
        $m = [regex]::Match($b.Launcher.CommandLine, '^\s*("[^"]+"|\S+)\s*(.*)$')
        $relaunch = $m.Groups[2].Value
    }
    & taskkill.exe /PID $target.ProcessId /T /F | Out-Null
    Log "bridge stopped (taskkill exit $LASTEXITCODE)"
    for ($i = 0; $i -lt 30 -and (Listening $b.Port); $i++) { Start-Sleep -Seconds 1 }
    $env:MCPA_REUSE_SECRET = $b.Secret
    try {
        if ($b.Bat) {
            Start-Process -FilePath $env:ComSpec -ArgumentList '/c', ('"' + $b.Bat + '"') -WorkingDirectory (Split-Path -Parent $b.Bat)
        } else {
            Start-Process -FilePath 'powershell.exe' -ArgumentList $relaunch -WorkingDirectory $PSScriptRoot
        }
    } finally { Remove-Item Env:MCPA_REUSE_SECRET -ErrorAction SilentlyContinue }
    Log 'new bridge window started'
    for ($i = 0; $i -lt 300 -and -not (Listening $b.Port); $i++) { Start-Sleep -Seconds 1 }
    if (-not (Listening $b.Port)) { throw 'the new bridge did not start; see its window' }
    $same = $false
    for ($i = 0; $i -lt 20 -and -not $same; $i++) {
        $same = [bool](Get-CimInstance Win32_Process | Where-Object {
            $_.CommandLine -like '*--streamableHttpPath*' -and $_.CommandLine.Contains('/mcp-' + $b.Secret) })
        if (-not $same) { Start-Sleep -Seconds 1 }
    }
    Log ('new bridge listening; same link kept: ' + $same)
    Log 'DONE'
} catch {
    Log ('ERROR: ' + $_.Exception.Message)
    exit 1
}
