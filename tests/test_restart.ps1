# End-to-end test of windows\Restart-MCP.ps1 against a FAKE bridge in a temp folder (own port).
# The helper only acts on a bridge started from its own folder, so a real bridge is never touched.
param([int]$Port = 3999)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dir = Join-Path $env:TEMP ('mcpa-restart-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $dir | Out-Null
Copy-Item (Join-Path $root 'windows\Restart-MCP.ps1') $dir
[IO.File]::WriteAllText("$dir\fake-mcp-superassistant-proxy.js",
    "const p=process.argv[process.argv.indexOf('--port')+1];require('http').createServer((q,r)=>r.end('ok')).listen(Number(p),'127.0.0.1');")
[IO.File]::WriteAllText("$dir\Start-MCP.ps1", @'
param([string]$Mode = 'Full', [switch]$Yes)
$secret = if ($env:MCPA_REUSE_SECRET -match '^[0-9a-f]{48}$') { $env:MCPA_REUSE_SECRET } else { -join (1..48 | ForEach-Object { '{0:x}' -f (Get-Random -Maximum 16) }) }
Remove-Item Env:MCPA_REUSE_SECRET -ErrorAction SilentlyContinue
$p = Start-Process -FilePath node -ArgumentList @("`"$PSScriptRoot\fake-mcp-superassistant-proxy.js`"", '--port', $env:MCPA_TEST_PORT, '--streamableHttpPath', "/mcp-$secret") -NoNewWindow -PassThru
Wait-Process -Id $p.Id
'@)
[IO.File]::WriteAllText("$dir\START-TEST.bat", "@echo off`r`nset `"MCPA_TEST_PORT=$Port`"`r`npowershell -NoProfile -ExecutionPolicy Bypass -File `"%~dp0Start-MCP.ps1`" -Mode Full -Yes`r`n")
function Listening { [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) }
# Match on the unique folder name: Windows may spell the parent path long or 8.3-short (C:\Users\RUNNER~1).
$leaf = Split-Path -Leaf $dir
function Proxy { @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*$leaf*fake-mcp-superassistant-proxy*" }) }
function Check($ok, $what) { if (-not $ok) { throw "FAILED: $what" }; "ok - $what" }
function Sha([string]$s) { -join ([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::ASCII.GetBytes($s)) | ForEach-Object { $_.ToString('x2') }) }
if (Listening) { throw "port $Port is busy" }
$window = $null
try {
    Start-Process -FilePath $env:ComSpec -ArgumentList '/c', "`"$dir\START-TEST.bat`"" -WorkingDirectory $dir -WindowStyle Minimized
    for ($i = 0; $i -lt 30 -and -not (Listening); $i++) { Start-Sleep 1 }
    Check (Listening) 'fake bridge started'
    $old = @(Proxy)[0]
    Check ([bool]$old) 'fake proxy process found'
    $secret = [regex]::Match($old.CommandLine, '/mcp-([0-9a-f]{48})').Groups[1].Value
    $check = & "$dir\Restart-MCP.ps1" -Check
    Check (($check -join ' ') -like '*Bridge found*START-TEST.bat*same link*') 'Restart-MCP -Check finds the bridge and its .bat'
    $wrong = $null
    try { & "$dir\Restart-MCP.ps1" -Check -SecretSha256 ('0' * 64) } catch { $wrong = $_.Exception.Message }
    Check ($wrong -like '*no running bridge*') 'a different link (hash) is not touched'
    & "$dir\Restart-MCP.ps1" -DelaySeconds 3 -SecretSha256 (Sha $secret) | Out-Null
    $new = $null
    for ($i = 0; $i -lt 90; $i++) {
        Start-Sleep 1
        $cur = @(Proxy)   # @() - a one-item result would be unwrapped
        if ($cur.Count -eq 1 -and $cur[0].ProcessId -ne $old.ProcessId -and (Listening)) { $new = $cur[0]; break }
    }
    if (-not $new) {
        'DIAG listening=' + (Listening) + ' old=' + $old.ProcessId
        Get-CimInstance Win32_Process | Where-Object { $_.Name -in 'node.exe', 'cmd.exe', 'powershell.exe' -and
            (-not $_.CommandLine -or $_.CommandLine -like "*$dir*") } | ForEach-Object {
            'DIAG {0} {1} parent {2} session {3} cmd {4}' -f $_.Name, $_.ProcessId, $_.ParentProcessId, $_.SessionId, ($_.CommandLine -replace '[0-9a-f]{48}', '<s>') }
        Get-NetTCPConnection -LocalPort $Port -ErrorAction SilentlyContinue | ForEach-Object { 'DIAG port owner ' + $_.OwningProcess + ' ' + $_.State }
    }
    Check ([bool]$new) 'bridge was restarted (new proxy process)'
    Check ($new.CommandLine.Contains("/mcp-$secret")) 'the restarted bridge kept the SAME link'
    Check (-not (Get-Process -Id $old.ProcessId -ErrorAction SilentlyContinue)) 'the old bridge is gone'
    $launcher = Get-CimInstance Win32_Process -Filter "ProcessId=$($new.ParentProcessId)"
    $window = Get-CimInstance Win32_Process -Filter "ProcessId=$($launcher.ParentProcessId)"
    Start-Sleep 3
    $log = Get-Content (Join-Path $env:TEMP 'mcpa-restart.log') -Tail 8
    Check (($log -join "`n") -like '*same link kept: True*DONE*') 'restart log reports success'
    Check (-not (($log -join "`n").Contains($secret))) 'the log never contains the link'
    'ALL RESTART CHECKS PASSED'
} finally {
    $w = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'cmd.exe' -and $_.CommandLine -like "*$leaf*START-TEST.bat*" })
    foreach ($p in $w) { & taskkill.exe /PID $p.ProcessId /T /F | Out-Null }
}
