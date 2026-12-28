# Using MCP-A with WorkBuddy AI

MCP-A exposes a standard **Streamable HTTP** MCP endpoint (`mcp-superassistant-proxy`), so it works with **WorkBuddy AI** in addition to Arena.ai Agent Mode — including Chrome/Edge DevTools control and on-demand extras (`powerpoint`, `excel`, `gemini`).

## Option A — Same Windows PC (local, no Cloudflare tunnel needed)

When WorkBuddy runs on the same Windows PC as MCP-A, you can connect directly over `127.0.0.1` with zero tunnel latency:

1. Start MCP-A with `-KeepLink` (so the secret path stays stable across restarts). Add `-LocalOnly` if you do not need Arena.ai / remote access at the same time:

   ```powershell
   powershell -ExecutionPolicy Bypass -File Start-MCP.ps1 -Mode Full -KeepLink -LocalOnly
   ```

   *(If you run the normal launcher without `-LocalOnly`, both Arena.ai and WorkBuddy can share the same bridge — copy the `Local URL (WorkBuddy)` line printed in the green box.)*

2. Add the server to your WorkBuddy MCP config at `%USERPROFILE%\.workbuddy-ai\mcp.json` (merge into `mcpServers` without removing other servers):

   ```json
   {
     "mcpServers": {
       "mcp-a": {
         "url": "http://127.0.0.1:3006/mcp-<your-secret>"
       }
     }
   }
   ```

3. In WorkBuddy AI, open the **Custom Connectors** entry at the top-right of the connector management page and click **Trust** on `mcp-a` to activate it.

## Option B — Remote PC or fnOS NAS (via Cloudflare tunnel)

To control a remote Windows PC or Linux/fnOS NAS from WorkBuddy AI:

1. Start MCP-A normally on the target machine (recommended: with your own Cloudflare domain + `-KeepLink` so the URL does not change).
2. Add the public HTTPS bridge URL to `~/.workbuddy-ai/mcp.json`:

   ```json
   {
     "mcpServers": {
       "mcp-a-nas": {
         "url": "https://your-domain.example.com/mcp-<your-secret>"
       }
     }
   }
   ```

3. Open Custom Connectors in WorkBuddy and click **Trust**.

## Notes

- **On-demand extras (`powerpoint`, `excel`, `gemini`)** work the same way in WorkBuddy: nothing is downloaded at startup; the first real tool call downloads the verified package from `extras-v1` after you confirm the storage folder in `extras.json` (see [`docs/extras.md`](extras.md)).
- **Keep the URL secret:** never commit `~/.workbuddy-ai/mcp.json` or share the `/mcp-...` path.
