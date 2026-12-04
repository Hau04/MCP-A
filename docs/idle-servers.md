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

* A cold metadata cache requires one startup to discover real capabilities and
  tools. Once cached, initialize/list/ping do not start the heavy server. Cache
  entries include list pagination parameters and client initialization parameters.
* The next real tool call starts a fresh server. Requests in progress, including
  long-running calls and server-to-client requests, prevent idle shutdown.
* MCP-owned browser processes in the server's process tree are stopped too.
  Edge tabs/session state may be lost; do not leave unsaved work there.
* Chrome uses `--autoConnect`: your existing everyday Chrome stays open. An
  externally started Edge attached with `-EdgeCdp` also stays open. Their RAM
  cannot safely be reclaimed by this adapter.
* Metadata lives in `idle-cache/` under the data folder. Tool **results are never
  cached**. Treat this folder as private: tool schemas/capabilities may contain
  server-specific information. Configuration/environment/entrypoint changes
  invalidate the cache. List-changed notifications invalidate metadata too.
  After changing dependencies without changing the entrypoint, use a new cache
  folder or manually clear the old cache while the launcher is stopped.
* Process-tree cleanup is best effort. Independently detached browser processes
  are not guaranteed to be descendants. No browser is stopped by image name.

## Other external tools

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
