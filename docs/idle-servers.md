# On-demand Windows MCP servers

Chrome and Edge MCP adapters now stop after **120 seconds without in-flight
requests**. `-IdleSeconds 30` changes this; `-IdleSeconds 0` disables the feature.
The proxy, tunnel, and Desktop Commander (or Filesystem) stay resident. Desktop
Commander manages terminal sessions and background jobs, so restarting it on an
idle timer would be unsafe and could interrupt the agent's connection.

This is **shutdown and restart**, not OS hibernation. A small Node adapter per
opted-in server stays resident; its RAM cost is not zero. No RAM savings figure
is claimed without measuring on the target machine.

## Discovery and browser ownership

* Bridge startup does not start these servers. Only a server that has never
  been discovered (no metadata cache at all) starts once to report its tools,
  then stops after the idle time. Once cached, initialize/list/ping are answered
  without starting it. Cache entries include list pagination parameters and
  client initialization parameters. A list the server never advertised (the
  proxy asks every server for `resources/list` at startup) is answered with
  "method not found" from the cached capabilities, so it does not wake the
  server either.
* The next real tool call starts a fresh server. Requests in progress, including
  long-running calls and server-to-client requests, prevent idle shutdown.
* MCP-owned browser processes in the server's process tree are stopped too.
  Edge tabs/session state may be lost; do not leave unsaved work there.
* Chrome uses `--autoConnect`: your existing everyday Chrome stays open. An
  externally started Edge attached with `-EdgeCdp` also stays open. Their RAM
  cannot safely be reclaimed by this adapter.
* Metadata lives in `idle-cache/` under the data folder. Tool **results are never
  cached**. Treat this folder as private: tool schemas/capabilities may contain
  server-specific information. After a configuration, environment or
  entrypoint change (or a list-changed notification) the old metadata is marked
  outdated: it is still answered while the server sleeps, so startup stays
  quiet, and it is re-checked the next time a real call starts the server. If
  the tools changed, the client receives a list-changed notification. After
  changing dependencies without changing the entrypoint, clear the cache folder
  while the launcher is stopped to force a re-check.
* Process-tree cleanup is best effort. Independently detached browser processes
  are not guaranteed to be descendants. No browser is stopped by image name.

## Other external tools

PowerPoint, Excel and Gemini come ready-made as on-demand extras: they are downloaded on first use. See `docs/extras.md`.
Use the file below for anything else.

Use `-ExtraServers C:\path\extra-servers.json` in FULL mode. Example:

```json
{
  "mcpServers": {
    "my-stateless-tool": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\tools\\my-server\\index.js"],
      "mcpaIdleSafe": true
    }
  }
}
```

`mcpaIdleSafe: true` explicitly opts a local stdio server into the same lifecycle.
Omit it (or use false) for always-on tools. Existing `env`/`cwd` fields are retained
for the proxy. Use a real executable, preferably `node.exe` with an installed,
pinned entrypoint, not a `.cmd` shim or a shell string.

Only opt in restart-safe servers. Do **not** opt in servers with subscriptions,
background jobs, asynchronous MCP tasks, durable handles, watchers, or other
state that must survive between calls. HTTP/SSE services run elsewhere: this
adapter cannot hibernate them. Extra servers are rejected in FILES mode to avoid
silently extending its permissions. Browser access still requires the agent to
ask the user first, as described in AGENTS.md.

## Verification

`node --test tests/test_idle_bridge.js` exercises discovery, actual process exit,
wake-up, cache reuse across bridge restarts, concurrent calls, long-call
protection, spawn errors and rejected initialization. CI runs it on Windows and
Linux. Test an added server separately before marking it idle-safe.
