# gemini-mcp (MCP-A extra)

A small, dependency-free MCP server (Node.js, stdio) in front of
[gemini-web2api](https://github.com/Hau04/gemini-web2api):

| Tool | What it does |
|---|---|
| `gemini_enterprise_chat` | ask Gemini Enterprise (the default gemini-web2api account) |
| `gemini_generate_image` | generate images with consumer Gemini web (account `img` by default) and save PNGs |
| `gemini_status` | check that both accounts are reachable |

## Settings

Environment variables win over `config.json` next to `server.mjs`:

```json
{ "apiBase": "http://192.168.1.50:8081", "apiKey": "<one of gemini-web2api's api_keys>",
  "chatAccount": "", "imageAccount": "img", "chatModel": "gemini-4-neon" }
```

`config.json` contains an API key: it is never part of the package and must not be committed.
When it is missing, every tool answers with instructions for the agent to ask the user.
MCP-A downloads this package on first use (see `docs/extras.md` in the MCP-A repo).
