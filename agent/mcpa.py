#!/usr/bin/env python3
"""
mcpa - MCP-A agent client.

Lets an AI agent running in a sandbox (e.g. an Arena.ai Agent Mode workspace)
control the user's own PC through the MCP-A bridge:

    agent sandbox --HTTPS--> Cloudflare quick tunnel --> MCP proxy (127.0.0.1) --> MCP server on the PC

The user starts the bridge on their PC (windows/START-MCP-FULL.bat or linux/start-mcp.sh)
and pastes a URL like  https://xxxx.trycloudflare.com/mcp-<48 hex chars>  into the chat
(or https://<their own domain>/mcp-<48 hex chars> when they use their own Cloudflare tunnel).

Commands (run `python3 agent/mcpa.py <cmd> -h` for details):
    connect URL          remember the URL (in /tmp only), detect OS + mode, print a summary
    status               show the current connection and check that it still answers
    disconnect           forget the URL
    tools [-v]           list the remote MCP tools
    call TOOL [JSON|-]   call any remote tool with JSON arguments
    run [-c CMD]         run a script on the PC (PowerShell on Windows, bash on Linux).
                         Script comes from -c or stdin. Exit code = remote exit code.
    output PID           keep reading output of a long-running process
    kill PID             stop a process that YOU started with run
    read PATH            print a remote text file
    write PATH           write stdin to a remote text file (creates parent folders)
    upload LOCAL REMOTE  copy a file or folder from the sandbox to the PC (verified by sha256)
    download REMOTE LOCAL copy a file or folder from the PC to the sandbox (verified by sha256)

Safety guard: run / write / upload / call refuse risky actions (delete, uninstall, registry,
system settings or files, killing programs, git push, sending data out ...) with exit code 3
and a "BLOCKED" message. Then ask the user, and only after a clear YES re-run with --approved.
The guard is a seatbelt, not a sandbox: the policy in AGENTS.md applies even when it stays silent.

Exit codes: remote exit code for run; 1 = error; 3 = blocked by the safety guard.

The URL is a secret (it IS the key to the user's PC). It is stored only in
/tmp/mcpa/session.json (mode 600) and is never printed in full.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import io
import json
import os
import re
import shlex
import socket
import sys
import tarfile
import tempfile
import time
import uuid
from urllib.parse import urlparse

VERSION = "1.0.0"
STATE_DIR = os.environ.get("MCPA_STATE_DIR", "/tmp/mcpa")
STATE_FILE = os.path.join(STATE_DIR, "session.json")
REQUEST_TIMEOUT = 95          # Cloudflare quick tunnels cut requests at ~100 s
POLL_MS = 20000               # how long each start/read call waits on the PC
CHUNK = 60000                 # base64 chars per write_file call (proxy body limit is 100 kB)
MAX_TRANSFER = 50 * 1024 * 1024
# https://<words>.trycloudflare.com/mcp-<hex>  or, with your own Cloudflare tunnel, https://<your.domain>/mcp-<hex>
URL_RE = re.compile(r"^https://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}/mcp-[0-9a-f]{16,}$")


# --------------------------------------------------------------------------- utils
def die(msg: str, code: int = 1):
    print(f"mcpa: {msg}", file=sys.stderr)
    sys.exit(code)


def mask(url: str) -> str:
    try:
        u = urlparse(url)
        path = u.path
        return f"{u.scheme}://{u.netloc}/mcp-…" if path.startswith("/mcp-") else f"{u.scheme}://{u.netloc}/…"
    except Exception:
        return "<hidden>"


# --------------------------------------------------------------------------- resilient DNS
# Fresh *.trycloudflare.com names often fail to resolve for the first minutes on some resolvers
# (seen: ~30% of lookups -> "Name or service not known"). Retry lookups, and remember the last
# good IPv4 per host in a small cache next to the session so later commands survive a bad lookup.
_orig_getaddrinfo = socket.getaddrinfo
_DNS_FILE = os.path.join(STATE_DIR, "dns-cache.json")


def _dns_cache_load() -> dict:
    try:
        with open(_DNS_FILE) as f:
            return json.load(f)
    except Exception:
        return {}


def _dns_cache_save(host: str, ip: str):
    try:
        os.makedirs(os.path.dirname(_DNS_FILE), mode=0o700, exist_ok=True)
        c = _dns_cache_load()
        if c.get(host) == ip:
            return
        c[host] = ip
        fd = os.open(_DNS_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(c, f)
    except Exception:
        pass


def _resilient_getaddrinfo(host, port, *args, **kwargs):
    if isinstance(host, (bytes, bytearray)):  # anyio passes idna-encoded bytes
        try:
            host = host.decode("ascii")
        except UnicodeDecodeError:
            return _orig_getaddrinfo(host, port, *args, **kwargs)
    if not isinstance(host, str) or not host or host[0].isdigit() or ":" in host or host == "localhost":
        return _orig_getaddrinfo(host, port, *args, **kwargs)
    last = None
    for i in range(6):
        try:
            res = _orig_getaddrinfo(host, port, *args, **kwargs)
            for fam, _t, _p, _c, addr in res:
                if fam == socket.AF_INET:
                    _dns_cache_save(host, addr[0])
                    break
            return res
        except socket.gaierror as e:
            last = e
            time.sleep(0.3 * (i + 1))
    ip = _dns_cache_load().get(host)
    if ip:
        return _orig_getaddrinfo(ip, port, *args, **kwargs)
    raise last


socket.getaddrinfo = _resilient_getaddrinfo


def load_state(required: bool = True) -> dict:
    if not os.path.exists(STATE_FILE):
        if required:
            die("not connected. Ask the user to start the MCP-A bridge on their PC and paste the URL, "
                "then run: python3 agent/mcpa.py connect <URL>")
        return {}
    with open(STATE_FILE) as f:
        return json.load(f)


def save_state(state: dict):
    os.makedirs(STATE_DIR, mode=0o700, exist_ok=True)
    os.chmod(STATE_DIR, 0o700)
    tmp = STATE_FILE + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(state, f, indent=2)
    os.replace(tmp, STATE_FILE)


def ps_quote(s: str) -> str:
    """PowerShell single-quoted literal."""
    return "'" + s.replace("'", "''") + "'"


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


# --------------------------------------------------------------------------- safety guard
# A speed bump that enforces the MCP-A policy (see AGENTS.md): anything risky needs the
# user's explicit OK first, then the agent re-runs the command with --approved.
# It is NOT a sandbox - the policy applies even when a risky action is not detected here.
_SYSPATH = (r"(\b[A-Z]:\\(Windows|Program Files( \(x86\))?|ProgramData|Recovery|Boot|System Volume Information)\b"
            r"|\$env:(windir|SystemRoot|ProgramFiles|ProgramData)\b|%(windir|SystemRoot|ProgramFiles|ProgramData)%"
            r"|(?<![\w.~-])/(etc|usr|boot|bin|sbin|lib|lib32|lib64|opt|root|sys|proc|dev|var/lib|var/log|srv)(/|\b))")
# only WRITES into system locations need approval; reading them is fine
_SYSWRITE = (r"(\b(Copy-Item|Move-Item|New-Item|Set-Content|Add-Content|Out-File|Rename-Item|Expand-Archive|"
             r"Set-Acl|copy|xcopy|robocopy|move|ren|mklink|cp|mv|tee|install|touch|mkdir|ln|chmod|chown|chgrp|"
             r"truncate|patch)\b[^\n]*" + _SYSPATH + r"|\bsed\s+(-\w*i|--in-place)[^\n]*" + _SYSPATH +
             r"|>{1,2}\s*[\"']?" + _SYSPATH + r")")
RISK_RULES = [
    ("delete files", r"\b(Remove-Item|rm|rmdir|rd|del|erase|unlink|shred|Clear-RecycleBin)\b(?!-)"),
    ("delete files", r"\bfind\b[^\n|;]*\s-delete\b"),
    ("uninstall software", r"\b(winget|choco|scoop)\s+(uninstall|remove)\b|\bUninstall-(Package|Module|Script)\b|\bmsiexec(\.exe)?\b[^\n]*\s/x\b|\b(apt|apt-get|dnf|yum|zypper|pacman|apk|snap|flatpak)\s+(remove|purge|autoremove|erase|del|-R\w*)\b|\bdpkg\s+(-r|-P|--remove|--purge)\b|\b(pip|pip3|npm|pnpm|yarn)\s+(uninstall|remove|rm)\b[^\n]*(-g\b|--global\b)?"),
    ("registry", r"\breg(\.exe)?\s+(add|delete|import|load|unload|restore|copy)\b|\b(New|Set|Remove|Rename|Clear|Copy|Move)-Item(Property)?\b[^\n]*\b(HK(LM|CU|CR|U|CC)(:|\\)|Registry::)|\bregedit(\.exe)?\s+/s\b"),
    ("system settings / services", r"\b(Set|Stop|Start|Restart|New|Remove|Suspend)-Service\b|\bsc(\.exe)?\s+(stop|start|delete|config|create)\b|\b(netsh|bcdedit|bcdboot|schtasks|wmic|gpupdate|secedit|auditpol|powercfg|dism|sfc|takeown|icacls|cacls|cipher)\b|\bSet-ExecutionPolicy\b|\b(Enable|Disable)-(WindowsOptionalFeature|NetAdapter|ScheduledTask|ComputerRestore|LocalUser)\b|\bSet-(MpPreference|NetFirewall\w*|ItemProperty|Date|TimeZone|DnsClient\w*|NetIPAddress)\b|\b(Register|Unregister)-ScheduledTask\b|\bsystemctl\s+(stop|disable|mask|enable|restart|start|kill|daemon-reload)\b|\bservice\s+\S+\s+(stop|restart|start)\b|\b(update-rc\.d|chkconfig|crontab|ufw|iptables|nft|firewall-cmd|sysctl|modprobe|rmmod|insmod|timedatectl|hostnamectl)\b"),
    ("power / reboot", r"\b(shutdown|reboot|poweroff|halt|Restart-Computer|Stop-Computer)\b|\binit\s+[06]\b"),
    ("disks / partitions", r"\b(diskpart|mkfs(\.\w+)?|fdisk|parted|sgdisk|wipefs|mkswap|Format-Volume|Clear-Disk|Initialize-Disk|(New|Remove|Resize)-Partition)\b|\bformat(\.com)?\s+[A-Za-z]:|\bdd\s+[^\n]*\bof=|\bmount\b|\bumount\b"),
    ("users / passwords / elevation", r"\b(sudo|su|doas|runas|passwd|chpasswd|useradd|userdel|usermod|adduser|deluser|groupadd|groupdel|visudo)\b|\bnet(\.exe)?\s+(user|localgroup|accounts|share|stop|start|use)\b|\b(New|Remove|Set|Add)-Local(User|Group\w*)\b|-Verb\s+RunAs\b"),
    ("kill processes", r"\b(Stop-Process|taskkill|kill|pkill|killall|xkill)\b"),
    ("git push / publish", r"\bgit\s+push\b|\bgit\s+push\b[^\n]*(--force|-f\b)|\bgh\s+(pr\s+merge|repo\s+(delete|archive|edit|rename)|release\s+(create|delete|upload)|secret|api\s+[^\n]*-X\s*(DELETE|PUT|PATCH|POST))\b|\b(npm|pnpm|yarn)\s+publish\b|\btwine\s+upload\b|\bdocker\s+push\b"),
    ("send data out", r"\b(curl|wget)\b[^\n]*(\s-X\s*(POST|PUT|PATCH|DELETE)|\s(-d|--data\S*|-F|--form|-T|--upload-file|--post-\w+)\b)|\b(Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b[^\n]*-(Method\s+(Post|Put|Patch|Delete)|InFile|Body)\b|\b(scp|sftp|ftp|rsync|rclone|nc|ncat|socat)\b|\bSend-MailMessage\b|\bStart-BitsTransfer\b[^\n]*-Upload"),
    ("system files", _SYSWRITE),
]
_RISK = [(label, re.compile(rx, re.IGNORECASE | re.MULTILINE)) for label, rx in RISK_RULES]

SYSTEM_PATH_RE = re.compile(
    r"(?i)^([A-Z]:\\(Windows|Program Files( \(x86\))?|ProgramData|Recovery|Boot|System Volume Information)(\\|$)"
    r"|[A-Z]:\\?$"
    r"|/(etc|usr|boot|bin|sbin|lib|lib32|lib64|opt|root|sys|proc|dev|var/lib|var/log|srv)(/|$)|/$)")

WRITE_TOOLS = {"write_file", "edit_block", "move_file", "create_directory", "write_pdf", "set_config_value",
               "start_process", "interact_with_process", "force_terminate", "kill_process", "edit_file"}


def risk_reasons(script: str) -> list[str]:
    found = []
    for label, rx in _RISK:
        m = rx.search(script)
        if m and label not in [f.split(":")[0] for f in found]:
            snippet = m.group(0).strip()[:60]
            found.append(f"{label}: '{snippet}'")
    return found


def guard(reasons: list[str], approved: bool, what: str):
    if not reasons or approved:
        return
    print("mcpa: BLOCKED - this needs the user's permission first (MCP-A safety policy).", file=sys.stderr)
    print(f"      action : {what}", file=sys.stderr)
    for r in reasons:
        print(f"      reason : {r}", file=sys.stderr)
    print("      -> Explain to the user exactly what will happen and why, wait for a clear YES,\n"
          "         then re-run the same command with --approved.", file=sys.stderr)
    sys.exit(3)


BROWSER_PREFIX = "chrome-devtools."


def is_browser_tool(name: str, tools: list[str]) -> bool:
    """True for the Chrome control tools (prefixed, or a bare name that only Chrome has)."""
    if name.startswith(BROWSER_PREFIX):
        return True
    if name in tools:
        return False
    return (BROWSER_PREFIX + name) in tools


def browser_reasons(name: str, state: dict) -> list[str]:
    """Chrome = the user's own logged-in browser: ask once per bridge session before the first use."""
    if is_browser_tool(name, state.get("tools", [])) and not state.get("browser_ok"):
        return ["use the user's own Chrome (all their logged-in sites). Ask ONCE per session before "
                "the first browser use: say what you will do in Chrome and why"]
    return []


def path_reasons(path: str) -> list[str]:
    return [f"system path: '{path}'"] if SYSTEM_PATH_RE.match(path.strip().strip('"\'')) else []


# --------------------------------------------------------------------------- MCP client
def _import_client():
    try:
        from mcp import ClientSession  # noqa: F401
    except ImportError:
        die("python package 'mcp' is missing. Run: bash agent/bootstrap.sh")
    import httpx  # noqa: F401
    from mcp import ClientSession
    try:  # mcp >= 2
        from mcp.client.streamable_http import streamable_http_client as shc
        return ClientSession, shc, 2
    except ImportError:  # mcp 1.x
        from mcp.client.streamable_http import streamablehttp_client as shc
        return ClientSession, shc, 1


def _ipv4_client(headers=None, timeout=REQUEST_TIMEOUT, auth=None):
    import httpx
    # Force IPv4: many sandboxes have no IPv6 route but resolve trycloudflare.com to IPv6 first.
    transport = httpx.AsyncHTTPTransport(local_address="0.0.0.0", retries=2)
    return httpx.AsyncClient(headers=headers or {}, timeout=timeout, auth=auth,
                             transport=transport, follow_redirects=False)


class Remote:
    """One MCP session for the lifetime of a CLI command."""

    def __init__(self, url: str, tool_names: list[str] | None = None):
        global _CURRENT_URL
        _CURRENT_URL = url
        self.url = url
        self.tool_names = tool_names or []
        self._stack = None
        self.session = None

    async def __aenter__(self):
        # Opening a session has no side effects on the PC, so transient network errors
        # (fresh trycloudflare DNS, a blip in the tunnel) are retried here. Tool calls are NOT retried.
        delays = [2, 4, 8]
        for attempt in range(len(delays) + 1):
            try:
                return await self._open()
            except BaseException as e:
                if attempt == len(delays) or not _is_transient(e):
                    raise
                print(f"mcpa: network hiccup ({_flatten(e)[:80]}), retrying in {delays[attempt]}s...",
                      file=sys.stderr)
                await asyncio.sleep(delays[attempt])

    async def _open(self):
        from contextlib import AsyncExitStack
        ClientSession, shc, ver = _import_client()
        self._stack = AsyncExitStack()
        await self._stack.__aenter__()
        try:
            if ver >= 2:
                streams = await self._stack.enter_async_context(shc(self.url, http_client=_ipv4_client()))
            else:
                streams = await self._stack.enter_async_context(
                    shc(self.url, timeout=REQUEST_TIMEOUT, httpx_client_factory=_ipv4_client))
            r, w = streams[0], streams[1]
            self.session = await self._stack.enter_async_context(ClientSession(r, w))
            await self.session.initialize()
        except BaseException:
            try:
                await self._stack.__aexit__(*sys.exc_info())
            except BaseException:
                pass
            raise
        return self

    async def __aexit__(self, *exc):
        return await self._stack.__aexit__(*exc)

    async def list_tools(self):
        res = await self.session.list_tools()
        return res.tools

    def resolve(self, name: str) -> str:
        """Accept bare names (start_process) or prefixed ones (desktop-commander.start_process)."""
        if not self.tool_names or name in self.tool_names:
            return name
        matches = [t for t in self.tool_names if t.endswith("." + name)]
        if len(matches) == 1:
            return matches[0]
        if len(matches) > 1:
            die(f"tool name '{name}' is ambiguous: {', '.join(matches)}")
        die(f"tool '{name}' not found on the PC. Available: {', '.join(self.tool_names)}")

    def has(self, name: str) -> bool:
        return name in self.tool_names or any(t.endswith("." + name) for t in self.tool_names)

    async def call(self, name: str, args: dict | None = None) -> tuple[str, bool]:
        res = await self.session.call_tool(self.resolve(name), args or {})
        parts = []
        for c in res.content:
            t = getattr(c, "text", None)
            if t is None and getattr(c, "type", "") == "image" and getattr(c, "data", None):
                t = save_image(c.data, getattr(c, "mimeType", "") or "image/png")
            parts.append(t if t is not None else str(c))
        is_err = bool(getattr(res, "isError", False) or getattr(res, "is_error", False))
        return "\n".join(parts), is_err


def run_async(coro):
    try:
        return asyncio.run(coro)
    except KeyboardInterrupt:
        die("interrupted", 130)
    except SystemExit:
        raise
    except BaseException as e:  # flatten ExceptionGroups into one readable line
        se = _find_systemexit(e)
        if se is not None:
            raise se
        msg = _flatten(e)
        hint = ""
        low = msg.lower()
        if "404" in low or "not found" in low:
            hint = " (URL wrong or expired - the user must paste the CURRENT URL from the bridge window)"
        elif "connect" in low or "unreachable" in low or "530" in low or "502" in low or "1033" in low:
            hint = " (bridge not reachable - is the window on the PC still open? A restarted bridge has a NEW URL)"
        elif "timeout" in low or "524" in low:
            hint = " (request timed out - use shorter steps, run polls automatically)"
        if _CURRENT_URL and ("error response" in low or "connect" in low or "status" in low):
            hint = f" -> {diagnose(_CURRENT_URL)}"
        die(f"{msg}{hint}")


_CURRENT_URL = None


def diagnose(url: str) -> str:
    """Plain HTTP probe of the bridge URL -> a human hint (used when the MCP error is vague)."""
    import httpx
    try:
        with httpx.Client(transport=httpx.HTTPTransport(local_address="0.0.0.0"), timeout=15) as c:
            r = c.post(url, json={"jsonrpc": "2.0", "id": 0, "method": "ping"},
                       headers={"accept": "application/json, text/event-stream"})
            code = r.status_code
    except Exception as e:  # DNS gone = tunnel closed
        return (f"bridge offline ({type(e).__name__}) - the bridge window on the PC was closed or restarted. "
                "Ask the user to start it again and paste the NEW URL")
    if code in (530, 1033, 502, 503, 504):
        return f"bridge offline (HTTP {code}) - the bridge on the PC is not running. Ask the user for a fresh URL"
    if code == 404:
        return "HTTP 404 - wrong URL (the secret part changes on every start). Ask the user for the CURRENT URL"
    if code == 413:
        return "HTTP 413 - request too large; send smaller chunks"
    return f"bridge answered HTTP {code}"


def _find_systemexit(e: BaseException):
    if isinstance(e, SystemExit):
        return e
    for sub in getattr(e, "exceptions", None) or []:
        found = _find_systemexit(sub)
        if found is not None:
            return found
    return None


def _is_transient(e: BaseException) -> bool:
    if isinstance(e, (SystemExit, KeyboardInterrupt)) or _find_systemexit(e) is not None:
        return False
    low = _flatten(e).lower()
    return any(k in low for k in ("connecterror", "connecttimeout", "readtimeout", "remoteprotocolerror",
                                  "name or service not known", "temporary failure in name resolution",
                                  "502", "503", "530", "1033", "connection reset", "cancellederror"))


def _flatten(e: BaseException) -> str:
    subs = getattr(e, "exceptions", None)
    if subs:
        return "; ".join(_flatten(s) for s in subs)
    return f"{type(e).__name__}: {e}"


def remote_from_state(state: dict) -> Remote:
    return Remote(state["url"], state.get("tools"))


# --------------------------------------------------------------------------- process helpers
_PID_RE = re.compile(r"PID\s+(\d+)")
_DONE_RE = re.compile(r"Process completed with exit code (-?\d+)")
_HDR_RE = re.compile(r"^\[Reading .*?\]\s*$")
_REMAIN_RE = re.compile(r"(\d+) remaining\)")


def _clean_chunk(text: str) -> tuple[str, int | None, int]:
    """Strip desktop-commander decorations from read_process_output text."""
    exit_code = None
    remaining = 0
    out_lines = []
    m = _REMAIN_RE.search(text)
    if m:
        remaining = int(m.group(1))
    for line in text.splitlines():
        if _HDR_RE.match(line):
            continue
        if line.strip() == "(No output in requested range)":
            continue
        d = _DONE_RE.search(line)
        if d:
            exit_code = int(d.group(1))
            continue
        if line.startswith("⏳ Process is running") or line.startswith("💡"):
            continue
        out_lines.append(line)
    # drop the blank line that follows the header
    while out_lines and out_lines[0] == "":
        out_lines.pop(0)
    while out_lines and out_lines[-1] == "":
        out_lines.pop()
    return "\n".join(out_lines), exit_code, remaining


async def _start_and_follow(rem: Remote, command: str, timeout_s: int, quiet: bool = False,
                            shell: str | None = None) -> tuple[int, str]:
    """Start a process and poll its output until it exits or timeout_s passes.
    Returns (exit_code, full_output). Streams output to stdout unless quiet."""
    deadline = time.time() + timeout_s
    args = {"command": command, "timeout_ms": min(POLL_MS, max(1000, timeout_s * 1000))}
    if shell:
        args["shell"] = shell
    text, is_err = await rem.call("start_process", args)
    m = _PID_RE.search(text)
    if not m:
        # blocked command, bad shell, ...
        if not quiet:
            print(text)
        return 1, text
    pid = int(m.group(1))
    collected = []
    exit_code = None
    # The read cursor starts at 0 regardless of what start_process showed, so read everything from here.
    while True:
        wait_ms = int(min(POLL_MS, max(1000, (deadline - time.time()) * 1000)))
        chunk, _ = await rem.call("read_process_output", {"pid": pid, "timeout_ms": wait_ms})
        out, code, remaining = _clean_chunk(chunk)
        if out:
            collected.append(out)
            if not quiet:
                print(out, flush=True)
        if code is not None and remaining == 0:
            exit_code = code
            break
        if remaining:
            continue
        if time.time() >= deadline:
            msg = (f"\nmcpa: still running after {timeout_s}s (PID {pid}). "
                   f"Continue with: python3 agent/mcpa.py output {pid}   or stop it: python3 agent/mcpa.py kill {pid}")
            print(msg, file=sys.stderr)
            return 124, "\n".join(collected)
    return exit_code, "\n".join(collected)


PS_PRE = ("$ProgressPreference='SilentlyContinue'\n"
          "try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}\n"
          "$ErrorActionPreference = 'Continue'\n")

# The user's script runs as a temporary .ps1 file: there `exit N` only ends the script (so pending
# table output is not lost, as it is with -Command in Windows PowerShell 5.1) and sets $LASTEXITCODE.
# All streams are merged into plain text: native stderr (git/npm progress) stays as-is, PowerShell
# errors become "ERROR: message (line N)" instead of NativeCommandError noise or #< CLIXML.
PS_RUNNER = r"""
$global:LASTEXITCODE = 0
$__code = 0
try {
  & $__f *>&1 | ForEach-Object {
    if ($_ -is [System.Management.Automation.ErrorRecord]) {
      if ($_.FullyQualifiedErrorId -like 'NativeCommandError*') { $_.ToString() }
      else {
        $__l = ''
        if ($_.InvocationInfo -and $_.InvocationInfo.ScriptName -eq $__f) { $__l = ' (line ' + $_.InvocationInfo.ScriptLineNumber + ')' }
        'ERROR: ' + $_.ToString() + $__l
      }
    } else { $_ }
  } | Out-String -Stream -Width 4096
  if ($global:LASTEXITCODE) { $__code = $global:LASTEXITCODE }
} catch {
  'ERROR: ' + $_.ToString()
  $__code = 1
} finally {
  Remove-Item -LiteralPath $__f -Force -ErrorAction SilentlyContinue
}
exit $__code
"""
WIN_SHELL = "powershell.exe"


def build_command(state: dict, script: str, script_path: str | None = None) -> str:
    """Command line for Desktop Commander start_process (outer shell: powershell.exe / bash)."""
    if state.get("platform") == "windows":
        if script_path is None:
            b64 = base64.b64encode(script.encode("utf-8")).decode()
            setup = ("$__f = Join-Path $env:TEMP ('mcpa-' + [guid]::NewGuid().ToString('N').Substring(0, 12) + '.ps1')\n"
                     "[IO.File]::WriteAllText($__f, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("
                     f"'{b64}')), (New-Object Text.UTF8Encoding($true)))\n")
        else:
            setup = f"$__f = {ps_quote(script_path)}\n"
        enc = base64.b64encode((PS_PRE + setup + PS_RUNNER).encode("utf-16-le")).decode()
        # `; exit $LASTEXITCODE` makes the OUTER PowerShell pass the real exit code through (else 0/1)
        return (f"{WIN_SHELL} -NoProfile -NonInteractive -ExecutionPolicy Bypass -OutputFormat Text "
                f"-EncodedCommand {enc}; exit $LASTEXITCODE")
    b64 = base64.b64encode(script.encode()).decode()
    return f"bash -c \"$(printf %s {b64} | base64 -d)\""


async def run_script(rem: Remote, state: dict, script: str, timeout_s: int = 300,
                     quiet: bool = False) -> tuple[int, str]:
    if state.get("mode") != "full":
        die("this bridge is in FILES mode (no commands). Ask the user to start START-MCP-FULL / "
            "'start-mcp.sh full' if commands are needed, or use read/write/upload/download.")
    win = state.get("platform") == "windows"
    command = build_command(state, script)
    limit = 30000 if win else 120000
    if len(command) > limit:
        # too long for a command line: ship the script as a file first
        ext = ".ps1" if win else ".sh"
        rpath = remote_join(state, state["tmp"], f"mcpa-{uuid.uuid4().hex[:12]}{ext}")
        # Windows PowerShell 5.1 reads BOM-less .ps1 files as ANSI -> add a UTF-8 BOM
        await write_text(rem, rpath, ("\ufeff" + script) if win else script)
        if win:
            command = build_command(state, script, script_path=rpath)  # the runner deletes the file
        else:
            command = f"bash {shlex.quote(rpath)}; c=$?; rm -f {shlex.quote(rpath)}; exit $c"
    return await _start_and_follow(rem, command, timeout_s, quiet=quiet,
                                  shell=WIN_SHELL if win else None)


def remote_join(state: dict, *parts: str) -> str:
    sep = "\\" if state.get("platform") == "windows" else "/"
    out = parts[0].rstrip("\\/")
    for p in parts[1:]:
        out += sep + p.strip("\\/")
    return out


async def write_text(rem: Remote, path: str, content: str):
    """Write text via write_file in chunks (rewrite, then append)."""
    if content == "":
        text, err = await rem.call("write_file", {"path": path, "content": "", "mode": "rewrite"})
        if err:
            die(text)
        return
    for i in range(0, len(content), CHUNK):
        text, err = await rem.call("write_file", {"path": path, "content": content[i:i + CHUNK],
                                                  "mode": "rewrite" if i == 0 else "append"})
        if err:
            die(f"write failed: {text}")


async def ensure_parent(rem: Remote, state: dict, path: str):
    win = state.get("platform") == "windows" or re.match(r"^[A-Za-z]:\\", path)
    parent = re.split(r"[\\/]" if win else "/", path.rstrip("\\/"))
    if len(parent) > 1:
        sep = "\\" if win else "/"
        p = sep.join(parent[:-1])
        if p and not re.match(r"^[A-Za-z]:$", p):
            await rem.call("create_directory", {"path": p})


def _as_text(data: bytes) -> str | None:
    try:
        t = data.decode("utf-8")
    except UnicodeDecodeError:
        return None
    return None if "\x00" in t else t


async def read_text_raw(rem: Remote, path: str) -> str:
    """Read a whole text file via read_file (desktop-commander) or read_text_file (filesystem)."""
    if rem.has("read_text_file"):
        text, err = await rem.call("read_text_file", {"path": path})
        if err:
            die(text)
        return text
    parts = []
    offset = 0
    while True:
        text, err = await rem.call("read_file", {"path": path, "offset": offset, "length": 100000})
        if err:
            die(text)
        lines = text.split("\n")
        hdr = lines[0] if lines else ""
        if hdr.startswith("[Reading"):
            body = "\n".join(lines[2:]) if len(lines) > 1 and lines[1] == "" else "\n".join(lines[1:])
        else:
            body = text
        parts.append(body)
        m = _REMAIN_RE.search(hdr)
        n = re.search(r"Reading (\d+) lines", hdr)
        if m and int(m.group(1)) > 0 and n:
            offset += int(n.group(1))
            continue
        break
    return "\n".join(parts)


def save_image(b64: str, mime: str) -> str:
    """Images from tools (e.g. a browser screenshot) go to a file in the sandbox, not the terminal."""
    ext = {"image/jpeg": ".jpg", "image/webp": ".webp"}.get(mime, ".png")
    folder = os.path.join(STATE_DIR, "images")
    os.makedirs(folder, mode=0o700, exist_ok=True)
    path = os.path.join(folder, time.strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6] + ext)
    with open(path, "wb") as f:
        f.write(base64.b64decode(b64))
    return f"[image saved in your sandbox: {path}]"


# --------------------------------------------------------------------------- commands
async def _connect(url: str):
    rem = Remote(url)
    async with rem:
        tools = await rem.list_tools()
        rem.tool_names = [t.name for t in tools]
        state = {"url": url, "tools": rem.tool_names, "connected_at": int(time.time()), "version": VERSION}
        notes = []
        if rem.has("start_process"):
            state["mode"] = "full"
            cfg_text, _ = await rem.call("get_config", {})
            try:
                cfg = json.loads(cfg_text[cfg_text.index("{"):])
            except Exception:
                cfg = {}
            sysinfo = cfg.get("systemInfo", {}) if isinstance(cfg, dict) else {}
            plat = sysinfo.get("platform", "")
            state["platform"] = "windows" if plat == "win32" else ("macos" if plat == "darwin" else "linux")
            state["shell"] = sysinfo.get("defaultShell", "")
            if cfg.get("telemetryEnabled") is True:
                await rem.call("set_config_value", {"key": "telemetryEnabled", "value": False})
                notes.append("turned OFF Desktop Commander telemetry (was on)")
            if state["platform"] == "windows":
                probe = ("$o = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue\n"
                         "$adm = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)\n"
                         "\"USER=$env:USERNAME\"; \"HOST=$env:COMPUTERNAME\"; \"OS=$($o.Caption) $($o.Version)\"\n"
                         "\"ADMIN=$adm\"; \"HOME=$env:USERPROFILE\"; \"TMP=$([IO.Path]::GetTempPath())\"\n")
            else:
                probe = ('echo "USER=$(id -un)"; echo "HOST=$(hostname)"; '
                         'echo "OS=$( (. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME") || uname -sr)"; '
                         'echo "ADMIN=$([ "$(id -u)" = 0 ] && echo True || echo False)"; '
                         'echo "HOME=$HOME"; echo "TMP=${TMPDIR:-/tmp}"')
            state["tmp"] = "C:\\Windows\\Temp" if state["platform"] == "windows" else "/tmp"
            code, out = await run_script(rem, state, probe, timeout_s=60, quiet=True)
            info = dict(l.split("=", 1) for l in out.splitlines() if "=" in l)
            state["info"] = info
            if info.get("TMP"):
                state["tmp"] = remote_join(state, info["TMP"], "mcpa")
                mk = (f"New-Item -ItemType Directory -Force -Path {ps_quote(state['tmp'])} | Out-Null"
                      if state["platform"] == "windows" else f"mkdir -p {shlex.quote(state['tmp'])}")
                await run_script(rem, state, mk, timeout_s=30, quiet=True)
        else:
            state["mode"] = "files"
            dirs_text = ""
            if rem.has("list_allowed_directories"):
                dirs_text, _ = await rem.call("list_allowed_directories", {})
            dirs = [l.strip() for l in dirs_text.splitlines() if l.strip() and not l.lower().startswith("allowed")]
            state["allowed_dirs"] = dirs
            state["platform"] = "windows" if any(re.match(r"^[A-Za-z]:\\", d) for d in dirs) else "linux"
            state["tmp"] = dirs[0] if dirs else ""
        save_state(state)

    print(f"Connected to {mask(url)}")
    print(f"  mode     : {state['mode'].upper()}" + ("  (files + commands)" if state["mode"] == "full" else "  (files only, no commands)"))
    print(f"  platform : {state['platform']}")
    for k in ("USER", "HOST", "OS", "ADMIN", "HOME"):
        if state.get("info", {}).get(k):
            print(f"  {k.lower():<9}: {state['info'][k]}")
    if state.get("allowed_dirs"):
        print("  allowed  : " + "; ".join(state["allowed_dirs"]))
    print(f"  tools    : {len(state['tools'])}")
    if any(t.startswith("chrome-devtools.") for t in state["tools"]):
        print("  browser  : Chrome control available (the user's own Chrome) - ask the user before "
              "the first use, see AGENTS.md 'Chrome'")
    for n in notes:
        print(f"  note     : {n}")
    if state.get("info", {}).get("ADMIN") == "True":
        print("  WARNING  : the bridge runs with admin/root rights. Be extra careful.")


def cmd_connect(a):
    url = a.url.strip().strip("<>").strip()
    url = re.sub(r"[)\].,;]+$", "", url)
    if not URL_RE.match(url):
        if not a.force:
            die("that does not look like an MCP-A URL (https://<words>.trycloudflare.com/mcp-<hex> "
                "or https://<your.domain>/mcp-<hex>). "
                "Use --force to connect anyway.")
    run_async(_connect(url))


def cmd_status(a):
    state = load_state(required=False)
    if not state:
        print("not connected")
        return
    print(f"url      : {mask(state['url'])}")
    print(f"mode     : {state.get('mode')}   platform: {state.get('platform')}")
    if state.get("info"):
        print(f"pc       : {state['info'].get('USER')} @ {state['info'].get('HOST')} - {state['info'].get('OS')}")
    print(f"since    : {time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(state.get('connected_at', 0)))}")

    async def ping():
        async with remote_from_state(state) as rem:
            await rem.list_tools()
    try:
        asyncio.run(ping())
        print("reachable: yes")
    except BaseException as e:
        print(f"reachable: NO ({_flatten(e)[:200]})")
        print("           -> ask the user whether the bridge window is still open; a restart gives a NEW URL")
        sys.exit(2)


def cmd_disconnect(a):
    for f in (STATE_FILE, _DNS_FILE):
        if os.path.exists(f):
            os.remove(f)
    print("disconnected (URL forgotten). Remind the user to close the bridge: Q in the Windows window, "
          "or Ctrl+C / 'bash start-mcp.sh stop' on Linux.")


def cmd_tools(a):
    state = load_state()

    async def go():
        async with remote_from_state(state) as rem:
            for t in await rem.list_tools():
                if a.verbose:
                    schema = getattr(t, "input_schema", None) or getattr(t, "inputSchema", None) or {}
                    if not isinstance(schema, dict):
                        schema = schema.model_dump() if hasattr(schema, "model_dump") else {}
                    req = set(schema.get("required", []))
                    props = ", ".join((p + ("*" if p in req else "")) for p in schema.get("properties", {}))
                    desc = (t.description or "").strip().splitlines()[0][:150] if t.description else ""
                    print(f"- {t.name}({props})\n    {desc}")
                else:
                    print(t.name)
    run_async(go())


def cmd_call(a):
    state = load_state()
    raw = a.json
    if raw == "-":
        raw = sys.stdin.read()
    try:
        args = json.loads(raw) if raw else {}
    except json.JSONDecodeError as e:
        die(f"invalid JSON arguments: {e}")
    base = a.tool.rsplit(".", 1)[-1]
    reasons = []
    if base in WRITE_TOOLS:
        for key in ("path", "source", "destination"):
            if isinstance(args.get(key), str):
                reasons += path_reasons(args[key])
        for key in ("command", "input"):
            if isinstance(args.get(key), str):
                reasons += risk_reasons(args[key])
        if base in ("force_terminate", "kill_process"):
            reasons.append("kill processes")
        if base == "set_config_value":
            reasons.append("change Desktop Commander config")
    browser = browser_reasons(a.tool, state)
    reasons += browser
    guard(reasons, a.approved, f"call {a.tool}")
    if browser:  # the user said yes: Chrome is allowed until the next connect
        state["browser_ok"] = True
        save_state(state)

    async def go():
        async with remote_from_state(state) as rem:
            text, err = await rem.call(a.tool, args)
            print(text)
            if err:
                sys.exit(1)
    run_async(go())


def cmd_run(a):
    state = load_state()
    script = a.command if a.command is not None else sys.stdin.read()
    if not script.strip():
        die("nothing to run (use -c 'command' or pipe a script on stdin)")
    guard(risk_reasons(script), a.approved, "run script")

    async def go():
        async with remote_from_state(state) as rem:
            code, _ = await run_script(rem, state, script, timeout_s=a.timeout, quiet=False)
            return code
    code = run_async(go())
    sys.exit(code if isinstance(code, int) else 0)


RESTART_SCRIPT = r"""
$all = @(Get-CimInstance Win32_Process)
$want = '__HASH__'
$sha = [Security.Cryptography.SHA256]::Create()
$helper = $null
foreach ($p in $all | Where-Object { $_.CommandLine -like '*mcp-superassistant-proxy*' -and $_.CommandLine -like '*--streamableHttpPath*' }) {
    $m = [regex]::Match($p.CommandLine, '/mcp-([0-9a-f]{48})')
    if (-not $m.Success) { continue }
    $h = -join ($sha.ComputeHash([Text.Encoding]::ASCII.GetBytes($m.Groups[1].Value)) | ForEach-Object { $_.ToString('x2') })
    if ($h -ne $want) { continue }
    $launcher = $all | Where-Object ProcessId -eq $p.ParentProcessId
    $f = [regex]::Match([string]$launcher.CommandLine, '([A-Za-z]:\\[^"]*?Start-MCP\.ps1)')
    if ($f.Success) { $helper = Join-Path (Split-Path -Parent $f.Groups[1].Value) 'Restart-MCP.ps1' }
}
if (-not $helper) { 'MCPA_RESTART: bridge for this link not found'; exit 3 }
if (-not (Test-Path -LiteralPath $helper)) { 'MCPA_RESTART: this launcher has no Restart-MCP.ps1 (older release)'; exit 4 }
& $helper -DelaySeconds __DELAY__ -SecretSha256 $want
"""


def restart_script(url: str, delay: int) -> str:
    """PowerShell that hands the restart to Restart-MCP.ps1. Only a hash of the link goes to the PC command."""
    m = re.search(r"/mcp-([0-9a-f]{48})/?$", url)
    if not m:
        die("restart needs an MCP-A link ending in /mcp-<48 hex>")
    digest = hashlib.sha256(m.group(1).encode()).hexdigest()
    return RESTART_SCRIPT.replace("__HASH__", digest).replace("__DELAY__", str(int(delay)))


def cmd_restart(a):
    """Restart the Windows bridge, keep the same link, and reconnect."""
    state = load_state()
    if state.get("mode") != "full" or state.get("platform") != "windows":
        die("restart works on a FULL-mode Windows bridge only")
    if ".trycloudflare.com/" in state.get("url", ""):
        die("this is a quick trycloudflare link: after a restart its address changes, so the same link cannot be "
            "kept. Ask the user to restart the bridge and paste the new link (or set up their own domain: "
            "docs/custom-domain.md).")
    guard(["restart the bridge: stops it and everything it started (tools, MCP-owned browser "
           "windows, running commands); the link stays the same"], a.approved, "restart bridge")
    if not 3 <= a.delay <= 600:
        die("--delay must be between 3 and 600 seconds")
    url = state["url"]
    script = restart_script(url, a.delay)

    async def schedule():
        async with remote_from_state(state) as rem:
            return await run_script(rem, state, script, timeout_s=60, quiet=False)
    code, _ = run_async(schedule())
    if code:
        die("restart was not scheduled (see above)")
    print(f"mcpa: waiting for the bridge to restart (~{a.delay + 15}s)...")
    time.sleep(a.delay + 10)
    deadline = time.time() + a.wait
    while True:
        try:
            run_async(_connect(url))
            print("mcpa: reconnected - same link")
            return
        except SystemExit:
            if time.time() > deadline:
                die("the bridge did not come back with the same link in time. Ask the user to look at the "
                    "bridge window (the log is %TEMP%\\mcpa-restart.log on the PC).", 2)
            time.sleep(10)


def cmd_output(a):
    state = load_state()

    async def go():
        async with remote_from_state(state) as rem:
            deadline = time.time() + a.timeout
            while True:
                wait_ms = int(min(POLL_MS, max(1000, (deadline - time.time()) * 1000)))
                chunk, is_err = await rem.call("read_process_output", {"pid": a.pid, "timeout_ms": wait_ms})
                if is_err or chunk.startswith("No session found"):
                    die(f"{chunk.strip()} (wrong PID, or the output was already fully read / the process ended "
                        "long ago)")
                out, code, remaining = _clean_chunk(chunk)
                if out:
                    print(out, flush=True)
                if code is not None and remaining == 0:
                    return code
                if remaining:
                    continue
                if time.time() >= deadline:
                    print(f"mcpa: PID {a.pid} still running", file=sys.stderr)
                    return 124
    sys.exit(run_async(go()))


def cmd_kill(a):
    state = load_state()

    async def go():
        async with remote_from_state(state) as rem:
            text, err = await rem.call("force_terminate", {"pid": a.pid})
            print(text)
    run_async(go())


def cmd_read(a):
    state = load_state()

    async def go():
        async with remote_from_state(state) as rem:
            sys.stdout.write(await read_text_raw(rem, a.path))
    run_async(go())


def cmd_write(a):
    state = load_state()
    guard(path_reasons(a.path), a.approved, f"write {a.path}")
    content = sys.stdin.read()

    async def go():
        async with remote_from_state(state) as rem:
            await ensure_parent(rem, state, a.path)
            await write_text(rem, a.path, content)
            print(f"wrote {len(content.encode())} bytes to {a.path}")
    run_async(go())


# ---- upload / download (base64 through write_file/read_file, verified with sha256)
def _pack_dir(path: str) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for name in sorted(os.listdir(path)):
            tf.add(os.path.join(path, name), arcname=name)
    return buf.getvalue()


def _upload_files_mode(state: dict, a):
    """FILES mode has no shell to decode base64, so only UTF-8 text can be sent (as-is)."""
    sep = "\\" if state.get("platform") == "windows" else "/"
    items = []  # (local, remote)
    if os.path.isdir(a.local):
        for root, _dirs, files in os.walk(a.local):
            for fn in sorted(files):
                lp = os.path.join(root, fn)
                rel = os.path.relpath(lp, a.local).replace(os.sep, sep)
                items.append((lp, a.remote.rstrip("\\/") + sep + rel))
    else:
        items.append((a.local, a.remote))
    payload = []
    for lp, rp in items:
        t = _as_text(open(lp, "rb").read())
        if t is None:
            die(f"FILES mode can only transfer text files; '{lp}' is binary. "
                "Ask the user to start the bridge in FULL mode for binary files.")
        payload.append((rp, t))

    async def go():
        async with remote_from_state(state) as rem:
            for rp, t in payload:
                await ensure_parent(rem, state, rp)
                await write_text(rem, rp, t)
                back = await read_text_raw(rem, rp)
                ok = back == t or back.rstrip("\n") == t.rstrip("\n")
                print(f"uploaded {rp} ({len(t.encode())} bytes, {'verified' if ok else 'VERIFY MISMATCH'})")
                if not ok:
                    sys.exit(1)
    run_async(go())


def cmd_upload(a):
    state = load_state()
    if not os.path.exists(a.local):
        die(f"local path not found: {a.local}")
    guard(path_reasons(a.remote), a.approved, f"upload to {a.remote}")
    if state.get("mode") != "full":
        return _upload_files_mode(state, a)
    is_dir = os.path.isdir(a.local)
    data = _pack_dir(a.local) if is_dir else open(a.local, "rb").read()
    if len(data) > MAX_TRANSFER:
        die(f"too big ({len(data)} bytes, limit {MAX_TRANSFER})")
    digest = sha256_bytes(data)
    b64 = base64.b64encode(data).decode()
    win = state.get("platform") == "windows"

    async def go():
        async with remote_from_state(state) as rem:
            tmp = remote_join(state, state["tmp"], f"up-{uuid.uuid4().hex[:8]}.b64")
            await write_text(rem, tmp, b64)
            if win:
                dst = ps_quote(a.remote)
                if is_dir:
                    script = (f"$t={ps_quote(tmp)}; $d={dst}; $z=$t+'.tgz'\n"
                              "[IO.File]::WriteAllBytes($z,[Convert]::FromBase64String([IO.File]::ReadAllText($t)))\n"
                              "$h=(Get-FileHash -Algorithm SHA256 -LiteralPath $z).Hash.ToLower()\n"
                              "New-Item -ItemType Directory -Force -Path $d | Out-Null\n"
                              "tar.exe -xzf $z -C $d; $rc=$LASTEXITCODE\n"
                              "Remove-Item -LiteralPath $t,$z -Force -ErrorAction SilentlyContinue\n"
                              "\"SHA=$h\"; exit $rc\n")
                else:
                    script = (f"$t={ps_quote(tmp)}; $d={dst}\n"
                              "$p=Split-Path -Parent $d; if ($p) { New-Item -ItemType Directory -Force -Path $p | Out-Null }\n"
                              "[IO.File]::WriteAllBytes($d,[Convert]::FromBase64String([IO.File]::ReadAllText($t)))\n"
                              "Remove-Item -LiteralPath $t -Force -ErrorAction SilentlyContinue\n"
                              "\"SHA=$((Get-FileHash -Algorithm SHA256 -LiteralPath $d).Hash.ToLower())\"\n")
            else:
                t, d = shlex.quote(tmp), shlex.quote(a.remote)
                if is_dir:
                    script = (f"set -e; z={t}.tgz; base64 -d {t} > \"$z\"; h=$(sha256sum \"$z\" | cut -d' ' -f1); "
                              f"mkdir -p {d}; tar -xzf \"$z\" -C {d}; rm -f {t} \"$z\"; echo SHA=$h")
                else:
                    script = (f"set -e; mkdir -p \"$(dirname {d})\"; base64 -d {t} > {d}; rm -f {t}; "
                              f"echo SHA=$(sha256sum {d} | cut -d' ' -f1)")
            code, out = await run_script(rem, state, script, timeout_s=300, quiet=True)
            m = re.search(r"SHA=([0-9a-f]{64})", out)
            if code != 0 or not m:
                die(f"upload failed (exit {code}): {out[-500:]}")
            if m.group(1) != digest:
                die("upload checksum mismatch - try again")
            kind = "folder" if is_dir else "file"
            print(f"uploaded {kind} {a.local} -> {a.remote} ({len(data)} bytes, sha256 ok)")
    run_async(go())


def _download_files_mode(state: dict, a):
    async def go():
        async with remote_from_state(state) as rem:
            text = await read_text_raw(rem, a.remote)
            dst = a.local
            if os.path.isdir(dst):
                dst = os.path.join(dst, re.split(r"[\\/]", a.remote.rstrip("\\/"))[-1])
            os.makedirs(os.path.dirname(os.path.abspath(dst)), exist_ok=True)
            with open(dst, "w", encoding="utf-8", newline="") as f:
                f.write(text)
            print(f"downloaded {a.remote} -> {dst} ({len(text.encode())} bytes, text via FILES mode; "
                  "folders/binary need FULL mode)")
    run_async(go())


def cmd_download(a):
    state = load_state()
    if state.get("mode") != "full":
        return _download_files_mode(state, a)
    win = state.get("platform") == "windows"

    async def go():
        async with remote_from_state(state) as rem:
            tmp = remote_join(state, state["tmp"], f"down-{uuid.uuid4().hex[:8]}.b64")
            if win:
                script = (f"$s={ps_quote(a.remote)}; $t={ps_quote(tmp)}\n"
                          "if (Test-Path -LiteralPath $s -PathType Container) {\n"
                          "  $z=$t+'.tgz'; tar.exe -czf $z -C $s .; if ($LASTEXITCODE) { exit $LASTEXITCODE }\n"
                          "  $b=[IO.File]::ReadAllBytes($z); Remove-Item -LiteralPath $z -Force; 'KIND=dir'\n"
                          "} elseif (Test-Path -LiteralPath $s -PathType Leaf) {\n"
                          "  $b=[IO.File]::ReadAllBytes($s); 'KIND=file'\n"
                          "} else { 'NOTFOUND'; exit 2 }\n"
                          f"if ($b.Length -gt {MAX_TRANSFER}) {{ \"TOOBIG=$($b.Length)\"; exit 3 }}\n"
                          "[IO.File]::WriteAllText($t,[Convert]::ToBase64String($b))\n"
                          "$sha=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($b)).Replace('-','').ToLower()\n"
                          "\"SHA=$sha\"\n")
            else:
                s, t = shlex.quote(a.remote), shlex.quote(tmp)
                script = (f"s={s}; t={t}\n"
                          "if [ -d \"$s\" ]; then tar -czf \"$t.bin\" -C \"$s\" . || exit 1; echo KIND=dir\n"
                          "elif [ -f \"$s\" ]; then cp \"$s\" \"$t.bin\"; echo KIND=file\n"
                          "else echo NOTFOUND; exit 2; fi\n"
                          f"n=$(stat -c %s \"$t.bin\"); if [ \"$n\" -gt {MAX_TRANSFER} ]; then rm -f \"$t.bin\"; echo TOOBIG=$n; exit 3; fi\n"
                          "base64 -w0 \"$t.bin\" > \"$t\"; echo SHA=$(sha256sum \"$t.bin\" | cut -d' ' -f1); rm -f \"$t.bin\"\n")
            code, out = await run_script(rem, state, script, timeout_s=300, quiet=True)
            if "NOTFOUND" in out:
                die(f"remote path not found: {a.remote}")
            if "TOOBIG" in out:
                die(f"remote item too big (limit {MAX_TRANSFER} bytes)")
            m = re.search(r"SHA=([0-9a-f]{64})", out)
            if code != 0 or not m:
                die(f"download failed (exit {code}): {out[-500:]}")
            b64 = (await read_text_raw(rem, tmp)).strip()
            cleanup = (f"Remove-Item -LiteralPath {ps_quote(tmp)} -Force -ErrorAction SilentlyContinue" if win
                       else f"rm -f {shlex.quote(tmp)}")
            await run_script(rem, state, cleanup, timeout_s=30, quiet=True)
            data = base64.b64decode(b64)
            if sha256_bytes(data) != m.group(1):
                die("download checksum mismatch - try again")
            if "KIND=dir" in out:
                os.makedirs(a.local, exist_ok=True)
                with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tf:
                    try:
                        tf.extractall(a.local, filter="data")
                    except TypeError:
                        tf.extractall(a.local)
                print(f"downloaded folder {a.remote} -> {a.local} ({len(data)} bytes packed, sha256 ok)")
            else:
                parent = os.path.dirname(os.path.abspath(a.local))
                os.makedirs(parent, exist_ok=True)
                with open(a.local, "wb") as f:
                    f.write(data)
                print(f"downloaded {a.remote} -> {a.local} ({len(data)} bytes, sha256 ok)")
    run_async(go())


# --------------------------------------------------------------------------- main
def main():
    p = argparse.ArgumentParser(prog="mcpa", description="MCP-A agent client - control the user's PC through the MCP-A bridge.")
    p.add_argument("--version", action="version", version=f"mcpa {VERSION}")
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("connect", help="connect to the URL the user pasted")
    s.add_argument("url")
    s.add_argument("--force", action="store_true", help="accept a URL that is not https://<host>/mcp-<hex>")
    s.set_defaults(func=cmd_connect)

    sub.add_parser("status", help="show connection status").set_defaults(func=cmd_status)
    sub.add_parser("disconnect", help="forget the URL").set_defaults(func=cmd_disconnect)

    s = sub.add_parser("tools", help="list remote tools")
    s.add_argument("-v", "--verbose", action="store_true")
    s.set_defaults(func=cmd_tools)

    s = sub.add_parser("call", help="call a remote tool: call TOOL '{\"arg\":1}'  (or - to read JSON from stdin)")
    s.add_argument("tool")
    s.add_argument("json", nargs="?", default="{}")
    s.add_argument("--approved", action="store_true", help="the user explicitly approved this risky action")
    s.set_defaults(func=cmd_call)

    s = sub.add_parser("run", help="run a script on the PC (PowerShell on Windows, bash on Linux); script via -c or stdin")
    s.add_argument("-c", "--command", help="script text (otherwise read from stdin)")
    s.add_argument("-t", "--timeout", type=int, default=300, help="seconds to follow output (default 300)")
    s.add_argument("--approved", action="store_true", help="the user explicitly approved this risky action")
    s.set_defaults(func=cmd_run)

    s = sub.add_parser("restart", help="restart the Windows bridge, keep the SAME link, reconnect (ask the user first)")
    s.add_argument("--delay", type=int, default=15, help="seconds before the restart (default 15)")
    s.add_argument("--wait", type=int, default=240, help="seconds to keep trying to reconnect (default 240)")
    s.add_argument("--approved", action="store_true", help="the user explicitly approved restarting the bridge")
    s.set_defaults(func=cmd_restart)

    s = sub.add_parser("output", help="continue reading a running process")
    s.add_argument("pid", type=int)
    s.add_argument("-t", "--timeout", type=int, default=300)
    s.set_defaults(func=cmd_output)

    s = sub.add_parser("kill", help="terminate a process started by run")
    s.add_argument("pid", type=int)
    s.set_defaults(func=cmd_kill)

    s = sub.add_parser("read", help="print a remote text file")
    s.add_argument("path")
    s.set_defaults(func=cmd_read)

    s = sub.add_parser("write", help="write stdin to a remote text file (overwrites!)")
    s.add_argument("path")
    s.add_argument("--approved", action="store_true", help="the user explicitly approved writing here")
    s.set_defaults(func=cmd_write)

    s = sub.add_parser("upload", help="copy a local file/folder to the PC")
    s.add_argument("local")
    s.add_argument("remote")
    s.add_argument("--approved", action="store_true", help="the user explicitly approved writing here")
    s.set_defaults(func=cmd_upload)

    s = sub.add_parser("download", help="copy a remote file/folder to the sandbox")
    s.add_argument("remote")
    s.add_argument("local")
    s.set_defaults(func=cmd_download)

    a = p.parse_args()
    a.func(a)


if __name__ == "__main__":
    main()
