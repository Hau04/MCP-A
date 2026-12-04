# Tests the KEEP_LINK / -NewLink / restart-handover logic of Start-MCP.ps1 (Windows PowerShell 5.1).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$source = [IO.File]::ReadAllText((Join-Path $root 'windows\Start-MCP.ps1'))
function Section([string]$from, [string]$to) {
    $a = $source.IndexOf($from); $b = $source.IndexOf($to, $a)
    if ($a -lt 0 -or $b -lt 0) { throw "section not found: $from" }
    $source.Substring($a, $b - $a + $to.Length)
}
$envPart = Section '# Link options.' "foreach (`$v in 'MCPA_KEEP_LINK', 'KEEP_LINK', 'MCPA_REUSE_SECRET') { Remove-Item `"Env:`$v`" -ErrorAction SilentlyContinue }"
$secretPart = Section "Step 'Preparing the secret link and config'" '$McpPath = "/mcp-$Secret"'
function Say($s, $c) {}
function Step($s) {}
$Home2 = Join-Path $env:TEMP ('mcpa-keeplink-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $Home2 | Out-Null
$file = Join-Path $Home2 'link-secret.dat'
function Run([bool]$keep, [bool]$new, [string]$reuse = '', [string]$keepEnv = '') {
    $script:KeepLink = $keep; $script:NewLink = $new
    if ($reuse) { $env:MCPA_REUSE_SECRET = $reuse } else { Remove-Item Env:MCPA_REUSE_SECRET -ErrorAction SilentlyContinue }
    if ($keepEnv) { $env:MCPA_KEEP_LINK = $keepEnv }
    . ([scriptblock]::Create($envPart))
    . ([scriptblock]::Create($secretPart))
    if ($env:MCPA_REUSE_SECRET -or $env:MCPA_KEEP_LINK) { throw 'link variables leaked into the environment' }
    if ($Secret -notmatch '^[0-9a-f]{48}$') { throw 'bad secret' }
    $Secret
}
function Check($ok, $what) { if (-not $ok) { throw "FAILED: $what" }; "ok - $what" }

$a = Run $false $false;            $b = Run $false $false
Check ($a -ne $b -and -not (Test-Path $file)) 'default: a new link every start, nothing saved'
$k1 = Run $true $false;            $k2 = Run $true $false
Check ($k1 -eq $k2 -and (Test-Path $file)) 'KeepLink: same link on the next start'
Check (-not (Get-Content $file -Raw).Contains($k1)) 'saved link is encrypted, not plain text'
$e = Run $false $false '' '1'
Check ($e -eq $k1) 'KEEP_LINK=1 from the .bat works like -KeepLink'
$n = Run $true $true;              $n2 = Run $true $false
Check ($n -ne $k1 -and $n2 -eq $n) '-NewLink makes a fresh link that is then kept'
$given = ('ab' * 24)
$r = Run $false $false $given
Check ($r -eq $given -and -not (Test-Path $file)) 'restart handover reuses the link; KEEP_LINK off forgets the saved one'
$r2 = Run $true $false 'not-a-secret'
Check ($r2 -ne 'not-a-secret') 'an invalid handover value is ignored'
Set-Content -LiteralPath $file -Value 'garbage'
$g = Run $true $false
Check ($g -match '^[0-9a-f]{48}$' -and $g -ne $r2) 'an unreadable saved link is replaced by a new one'
'ALL KEEP-LINK CHECKS PASSED'
