# On-demand extras (Windows, FULL mode)

MCP-A for Windows can give the agent more tools than the core bridge: PowerPoint, Excel and Gemini.
They are **not** installed with the bridge. A tool package is downloaded only when the agent first
calls one of its tools.

| Server key | What it is | Package (asset) | Size |
|---|---|---|---|
| `powerpoint` | [ppt-mcp](https://github.com/ykuwai/ppt-mcp) 3.2.0 with an embedded Python 3.12. Drives your installed PowerPoint | `mcp-powerpoint-win-x64.zip` | ~33 MB |
| `excel` | [sbroenne/mcp-server-excel](https://github.com/sbroenne/mcp-server-excel) 2.6.13 (experimental). Drives your installed Excel | `mcp-excel-win-x64.zip` | ~68 MB |
| `gemini` | `extras/gemini-mcp`: Gemini Enterprise chat and Gemini web images through [gemini-web2api](https://github.com/Hau04/gemini-web2api) | `mcp-gemini.zip` | ~6 KB |

## How it works

1. At bridge start the launcher reads `extras\catalog.json` (inside the release zip) and adds every
   entry as an on-demand server behind `mcp-idle-bridge.js`. **Nothing starts and nothing is downloaded.**
   The agent sees the tool list from `extras\seeds\<name>.json`.
2. The first real tool call checks `<installDir>\<folder>\<detect file>`. If that file is there,
   the local copy is used. If it is missing, the package is downloaded from the
   [`extras-v1` release](https://github.com/Hau04/MCP-A/releases/tag/extras-v1).
   The download is checked against the **SHA-256 pinned in the catalog** and unpacked with Windows'
   `tar.exe`. A file with the wrong checksum is deleted and never unpacked.
3. A large download takes longer than about 45 seconds. When that happens, the call returns a
   progress message and the download carries on in the background, so the agent can simply call
   again a minute later.
4. After that the server behaves like any other idle-safe server. It starts on a call and stops
   after `-IdleSeconds` (120 s by default) with no calls.

### Storage folder (`installDir`)

The folder is kept in `extras.json` in the MCP-A data folder (next to `mcp-config.json`):

```json
{ "installDir": "D:\\MCP-A extras" }
```

If it is not set, the first call answers with instructions for the agent: **ask the user** where to
store the packages, then write this file. The environment variable `MCPA_EXTRAS_DIR` is a fallback.
Each extra gets its own sub-folder (`powerpoint-mcp`, `excel-mcp`, `gemini-mcp`) with a
`.mcpa-extra.json` marker. To remove an extra, delete its sub-folder; it is downloaded again the next
time it is needed.

### Your own installs win

If `-ExtraServers` defines a server with the same name (for example your own `powerpoint`), that
definition is used and the catalog entry is skipped. `-NoExtras` leaves all extras out.
Extras need the idle adapter, so they are also off with `-IdleSeconds 0`. They are not available in
FILES mode.

### Gemini settings

`gemini` needs the address of your gemini-web2api server and one of its API keys. These go in
`<installDir>\gemini-mcp\config.json` as `{"apiBase": "...", "apiKey": "..."}`. Environment
variables (`GEMINI_API_BASE`, `GEMINI_API_KEY`, ...) win over the file. The file is read on every
call. It is never part of the package and must stay private.

## Maintainers: building and publishing

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build-extras.ps1 -Python C:\path\to\python312.exe
```

The script builds `dist\extras\*.zip` and prints `hashes.json`. All of its inputs are pinned:
- the embedded Python zip (by SHA-256)
- the PowerPoint packages (by `extras\powerpoint\requirements.txt` with hashes)
- the Excel upstream asset (its published SHA-256; it is re-published byte for byte)

To publish a new set:
1. Create a new release with `gh release create extras-vN dist\extras\*.zip --prerelease --latest=false --target main`.
   It must never be marked "latest": the NAS image follows `releases/latest`.
   `release.yml` skips `extras-*` tags.
2. Update `baseUrl`, `size` and `sha256` in `windows/extras/catalog.json`.
3. If the tools changed, refresh `windows/extras/seeds/`.

Never re-upload different bytes under an existing asset name.
