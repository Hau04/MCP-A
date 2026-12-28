<#
  Build the MCP-A "extras" packages (on-demand MCP servers for Windows):
    dist\extras\mcp-powerpoint-win-x64.zip   ppt-mcp + embedded Python 3.12 (no Python needed on the PC)
    dist\extras\mcp-excel-win-x64.zip        sbroenne mcp-server-excel (upstream zip, unchanged)
    dist\extras\mcp-gemini.zip               extras\gemini-mcp (needs only the Node.js MCP-A already has)
  and dist\extras\hashes.json (size + sha256 for windows\extras\catalog.json).

  Run on Windows x64 from the repo root:
    powershell -ExecutionPolicy Bypass -File scripts\build-extras.ps1 [-Python C:\path\python.exe] [-Only powerpoint,excel,gemini]
  -Python: any CPython 3.12 x64 with pip (only used to run pip; nothing is installed into it).

  Publish (maintainers): gh release create extras-vN dist\extras\*.zip --prerelease --latest=false
  then update baseUrl/sha256/size in windows\extras\catalog.json.
  Every download below is pinned by SHA-256.
#>
[CmdletBinding()]
param(
    [string]$Python = 'python',
    [string[]]$Only = @('powerpoint', 'excel', 'gemini'),
    [string]$OutDir = 'dist\extras'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root
$Out = Join-Path $Root $OutDir
$Work = Join-Path $Root 'dist\extras-build'
New-Item -ItemType Directory -Force -Path $Out, $Work | Out-Null
$Tar = Join-Path $env:SystemRoot 'System32\tar.exe'
if (-not (Test-Path $Tar)) { throw 'tar.exe (Windows 10 1803+) is required.' }

# ---- pinned inputs ----
$PyEmbedUrl = 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip'
$PyEmbedSha = '4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3'
$ExcelUrl = 'https://github.com/sbroenne/mcp-server-excel/releases/download/v2.6.13/ExcelMcp-MCP-Server-2.6.13-windows.zip'
$ExcelSha = '809f92e2cbe8e114a123c5beaa8cd454d06aa064f028ee3c953298afeeb2874c'

function Get-Pinned([string]$url, [string]$sha, [string]$file) {
    if (-not (Test-Path $file) -or (Get-FileHash $file -Algorithm SHA256).Hash -ne $sha.ToUpper()) {
        Write-Host "Downloading $url"
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $file
    }
    $got = (Get-FileHash $file -Algorithm SHA256).Hash
    if ($got -ne $sha.ToUpper()) { Remove-Item $file -Force; throw "Checksum mismatch for $url (got $got)" }
}
function New-Zip([string]$stage, [string]$zip) {
    if (Test-Path $zip) { Remove-Item $zip -Force }
    & $Tar -a -c -f $zip -C $stage .
    if ($LASTEXITCODE -ne 0) { throw "tar failed for $zip" }
}
function Reset-Dir([string]$dir) {
    if (Test-Path $dir) { Remove-Item $dir -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
}

if ($Only -contains 'powerpoint') {
    $stage = Join-Path $Work 'powerpoint'
    Reset-Dir $stage
    $embed = Join-Path $Work 'python-embed.zip'
    Get-Pinned $PyEmbedUrl $PyEmbedSha $embed
    $py = Join-Path $stage 'python'
    New-Item -ItemType Directory -Force -Path $py | Out-Null
    & $Tar -x -f $embed -C $py
    if ($LASTEXITCODE -ne 0) { throw 'cannot unpack the embedded Python' }
    # embedded Python ignores site-packages unless the ._pth file enables it
    $pth = Get-ChildItem $py -Filter 'python3*._pth' | Select-Object -First 1
    [IO.File]::WriteAllText($pth.FullName, "python312.zip`r`n.`r`nLib\site-packages`r`nimport site`r`n")
    $site = Join-Path $py 'Lib\site-packages'
    New-Item -ItemType Directory -Force -Path $site | Out-Null
    & $Python -m pip install --disable-pip-version-check --no-compile --no-deps --require-hashes `
        --only-binary=:all: --platform win_amd64 --python-version 3.12 --implementation cp `
        --target $site -r (Join-Path $Root 'extras\powerpoint\requirements.txt')
    if ($LASTEXITCODE -ne 0) { throw 'pip install failed' }
    $bin = Join-Path $site 'bin'
    if (Test-Path $bin) { Remove-Item $bin -Recurse -Force }
    Copy-Item (Join-Path $Root 'extras\powerpoint\README.txt') $stage
    # smoke test: the server module must import inside the embedded Python
    & (Join-Path $py 'python.exe') -c 'import win32com.client, src.server'
    if ($LASTEXITCODE -ne 0) { throw 'embedded Python cannot import ppt-mcp' }
    New-Zip $stage (Join-Path $Out 'mcp-powerpoint-win-x64.zip')
}

if ($Only -contains 'excel') {
    # upstream asset, byte-for-byte (MIT; LICENSE inside), so its published checksum still applies
    Get-Pinned $ExcelUrl $ExcelSha (Join-Path $Out 'mcp-excel-win-x64.zip')
}

if ($Only -contains 'gemini') {
    $stage = Join-Path $Work 'gemini'
    Reset-Dir $stage
    Copy-Item (Join-Path $Root 'extras\gemini-mcp\server.mjs'), (Join-Path $Root 'extras\gemini-mcp\README.md') $stage
    Copy-Item (Join-Path $Root 'LICENSE') (Join-Path $stage 'LICENSE.txt')
    New-Zip $stage (Join-Path $Out 'mcp-gemini.zip')
}

$hashes = [ordered]@{}
foreach ($z in Get-ChildItem $Out -Filter '*.zip' | Sort-Object Name) {
    $hashes[$z.Name] = [ordered]@{ size = $z.Length; sha256 = (Get-FileHash $z.FullName -Algorithm SHA256).Hash.ToLower() }
    '{0,-30} {1,12}  {2}' -f $z.Name, $z.Length, $hashes[$z.Name].sha256
}
$hashes | ConvertTo-Json | Set-Content (Join-Path $Out 'hashes.json') -Encoding ASCII
