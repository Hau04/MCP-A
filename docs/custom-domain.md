# Your own domain instead of a random trycloudflare link

By default every Start makes a new `https://<random-words>.trycloudflare.com/mcp-<secret>` link. If your domain is on Cloudflare, MCP-A can use **your own Cloudflare tunnel** instead:

```
https://mcp.example.com/mcp-<secret>
```

- The hostname stays the same. The `/mcp-<secret>` part is still **new and random on every Start**, so an old link never works again.
- **Start** brings the tunnel online. **Stop** (NAS) or **Q** (Windows) takes it offline. While the bridge is off, the hostname answers with a Cloudflare error.
- There are no trycloudflare rate limits (HTTP 429) and no DNS delay for a new name.
- This works with the **Docker / fnOS panel** and the **Windows** launcher. `linux/start-mcp.sh` always uses trycloudflare links.

You need a free Cloudflare account, and your domain must use Cloudflare's nameservers (status **Active**).

## 1. Create a tunnel just for MCP-A (once)

1. Go to <https://one.dash.cloudflare.com> → **Networks → Tunnels** → **Create a tunnel** → **Cloudflared**.
2. Name it, for example `mcp-a-nas` or `mcp-a-pc`. Make **one tunnel per computer**. If two computers run the same token, Cloudflare sends requests to either one at random.
3. On the "Install and run a connector" page, **don't install anything**. MCP-A runs the connector itself. Copy the **token**: it is the long value after `--token` in any of the commands shown (it starts with `eyJ`).
4. Click **Next** and add a **public hostname**:

   | Field | Value |
   |---|---|
   | Subdomain | `mcp` (anything you like) |
   | Domain | your domain |
   | Path | *(leave empty)* |
   | Service type | **HTTP** |
   | URL | `127.0.0.1:3006` |

5. Save. Cloudflare creates the DNS record for `mcp.example.com` automatically.

> ⚠️ Use a **new** tunnel. Don't reuse a tunnel that already serves other sites. MCP-A starts and stops this tunnel, so your other sites would go offline with it. Also don't run `cloudflared service install` with this token, because then the tunnel would stay up while MCP-A is stopped.

## 2a. Docker / fnOS panel

In **Docker → Compose → mcp-a → edit the compose file**, paste the token:

```yaml
      TUNNEL_TOKEN: "eyJhIjoi..."      # your token
      TUNNEL_HOSTNAME: ""              # only if the tunnel has several hostnames
```

Save and **restart the project**. Then open the panel and press **Start**. The link shows your hostname.

## 2b. Windows

Right-click `START-MCP-FULL.bat` (and `START-MCP-FILES.bat`) → **Edit**. Put the token between the quotes:

```bat
set "TUNNEL_TOKEN=eyJhIjoi..."
```

Save and double-click the `.bat` as usual. Or run it from PowerShell: `.\Start-MCP.ps1 -TunnelToken eyJhIjoi... [-TunnelHostname mcp.example.com]`.

With a token, the port is fixed at 3006 (the port in your public hostname). If something else is using 3006, the launcher stops with an error instead of picking another port. Use `-Port N` only together with a public hostname that points to `127.0.0.1:N`.

## Keep the token secret

The token lets anyone run your tunnel, i.e. receive the traffic for `mcp.example.com`. MCP-A only hands it to `cloudflared`: it doesn't log it, doesn't put it on a command line, and keeps it out of the environment of the AI's tools, so it doesn't leak by accident (for example in a printed `env`). But in FULL mode the AI can do anything you can, so it *could* still read the `.bat` file or the container settings. That is the same trust you already give it with the link. Don't share the edited `.bat` or compose file. If the token leaks, open the tunnel in Cloudflare → **Refresh token** (or delete the tunnel and make a new one).

The link itself is protected the same way as before, by the random `/mcp-<secret>` path. Anyone with the full link can control the computer until you stop the bridge.

### The same link every time (Windows)

By default every start makes a new `/mcp-<secret>`. Set `set "KEEP_LINK=1"` in the `.bat` files (or start with `-KeepLink`) to keep it. Together with your own domain the **whole link** then stays the same, so you paste it once and keep using it. The secret is saved encrypted with Windows DPAPI in `link-secret.dat`: only your Windows user on this PC can read it. Start once with `-NewLink` (or delete the file) to change it, for example if you shared the link by mistake.

A kept link is a long-lived key: anyone who has it can control the PC whenever the bridge runs. Stop the bridge when you don't need it.

`Restart-MCP.ps1` restarts a running bridge with the same link (even without `KEEP_LINK`). Run it yourself, or let an AI agent run it with `mcpa restart` after it asks you.

## Problems

| Message | Fix |
|---|---|
| `TUNNEL_TOKEN is not a valid Cloudflare tunnel token` | Part of the token is missing. Copy the whole value after `--token` again. |
| `Cloudflare refused TUNNEL_TOKEN ("Failed to get tunnel" / "Unauthorized…")` | The tunnel was deleted, or the token was refreshed. Copy the current token. |
| `Your tunnel has no public hostname yet` | Add a public hostname (step 1.4). |
| `…points to "http://localhost:8080"` | Edit the public hostname. Service **HTTP**, URL `127.0.0.1:3006`. |
| Connected, but the link gives a Cloudflare error 1033 / 530 or doesn't resolve | Check that the domain is **Active** in Cloudflare and that the hostname's DNS record (a `CNAME` to `<id>.cfargotunnel.com`) exists. New domains can take a while. |
| `Port 3006 is already in use` | Another MCP-A window or program is using it. Close it and start again. |

To go back to trycloudflare links, empty `TUNNEL_TOKEN` again.
