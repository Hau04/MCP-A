$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)
$source = Get-Content windows\Start-MCP.ps1 -Raw
$begin = $source.IndexOf("if (`$Mode -eq 'Full') {", $source.IndexOf('# ---------------- secret + config'))
$end = $source.IndexOf('# ---------------- own Cloudflare tunnel: check', $begin)
$section = $source.Substring($begin, $end - $begin).Replace('$PSScriptRoot', '$TestScriptRoot')
$TestScriptRoot = Join-Path $PWD 'windows'
$Home2 = Join-Path $env:TEMP ('mcpa-config-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $Home2 | Out-Null
$ConfigPath = Join-Path $Home2 'config.json'
$NodeExe = (Get-Command node.exe).Source
$DcJs = 'test-dc.js'; $FsJs = 'test-fs.js'
$ChromeJs = 'test-chrome.js'; $EdgeJs = 'test-edge.js'
$EdgeCdp = ''; $IdleSeconds = 120; $Mode = 'Full'
function Say($s, $color) {}
function Fail($s) { throw $s }
$ExtraServers = Join-Path $Home2 'extra.json'
[IO.File]::WriteAllText($ExtraServers, '{"mcpServers":{"safe":{"command":"node.exe","args":["tool.js"],"env":{"TEST":"yes"},"mcpaIdleSafe":true},"stateful":{"command":"node.exe","args":["jobs.js"]}}}')
& ([scriptblock]::Create($section))
$c = Get-Content $ConfigPath -Raw | ConvertFrom-Json
if ($c.mcpServers.'desktop-commander'.args[0] -ne 'test-dc.js') { throw 'core was wrapped' }
foreach ($name in 'chrome-devtools','edge-devtools','safe') {
    if ($c.mcpServers.$name.args[0] -notlike '*mcp-idle-bridge.js') { throw "not wrapped: $name" }
}
if ($c.mcpServers.safe.env.TEST -ne 'yes') { throw 'environment lost' }
if ($c.mcpServers.safe.PSObject.Properties.Name -contains 'mcpaIdleSafe') { throw 'adapter field leaked' }
if ($c.mcpServers.stateful.args[0] -ne 'jobs.js') { throw 'stateful extra was wrapped' }
'Config: browsers and opted-in extra wrapped; core/stateful extra resident; environment retained'
foreach ($name in 'powerpoint','excel','gemini') {
    $x = $c.mcpServers.$name
    if (-not $x -or $x.args[0] -notlike '*mcp-idle-bridge.js') { throw "extra not wrapped: $name" }
    if (($x.args -join ' ') -notlike "*--extra $name --catalog *catalog.json --extras-config *extras.json*--seed *$name.json") { throw "extra args wrong: $name" }
}
'Config: on-demand extras listed with catalog, folder setting and shipped metadata'
[IO.File]::WriteAllText($ExtraServers, '{"mcpServers":{"gemini":{"command":"node.exe","args":["my-gemini.mjs"],"mcpaIdleSafe":true}}}')
& ([scriptblock]::Create($section))
$c = Get-Content $ConfigPath -Raw | ConvertFrom-Json
if (($c.mcpServers.gemini.args -join ' ') -notlike '*-- node.exe my-gemini.mjs') { throw 'own definition did not win over the catalog' }
if (-not $c.mcpServers.powerpoint) { throw 'other extras lost' }
$NoExtras = $true
& ([scriptblock]::Create($section))
$c = Get-Content $ConfigPath -Raw | ConvertFrom-Json
if ($c.mcpServers.powerpoint) { throw '-NoExtras ignored' }
$NoExtras = $false
[IO.File]::WriteAllText($ExtraServers, '{"mcpServers":{"safe":{"command":"node.exe","args":["tool.js"],"env":{"TEST":"yes"},"mcpaIdleSafe":true},"stateful":{"command":"node.exe","args":["jobs.js"]}}}')
'Config: your own -ExtraServers entry wins; -NoExtras leaves them out'
$IdleSeconds = 0
& ([scriptblock]::Create($section))
$c = Get-Content $ConfigPath -Raw | ConvertFrom-Json
if ($c.mcpServers.'chrome-devtools'.args[0] -ne 'test-chrome.js') { throw 'disable failed' }
'Config: idle disable OK'
$Mode = 'Files'
try { & ([scriptblock]::Create($section)); throw 'expected FILES rejection' }
catch { if ($_.Exception.Message -notlike '*FULL mode*') { throw }; 'Config: FILES rejects arbitrary extras' }
