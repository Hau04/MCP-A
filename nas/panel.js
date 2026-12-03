#!/usr/bin/env node
/*
 * MCP-A NAS panel - runs inside the Docker container (see nas/docker-compose.yml).
 *
 *   browser --> this panel (port 3700, password) --[Start]--> MCP proxy (container, 127.0.0.1)
 *                                                    |              | stdio via nsenter
 *                                       cloudflared quick tunnel    v
 *                                      (temporary trycloudflare URL)   Desktop Commander running ON THE NAS
 *                                                                      (host namespaces, root or RUN_AS user)
 *
 * No npm dependencies. Configuration via environment variables:
 *   PANEL_PASSWORD   password for this page (empty/"change-me..." -> a random one is generated and printed in the logs)
 *   PANEL_PORT       default 3700
 *   RUN_AS           empty = root on the NAS (full control); or a NAS user name (runs as that user)
 *   MCPA_DATA        default /opt/mcp-a  (MUST be bind-mounted at the SAME path on the host)
 *   AUTO_STOP_DEFAULT minutes preselected in the auto-stop menu (default 180, 0 = never)
 *   TUNNEL_TOKEN     optional: token of YOUR Cloudflare tunnel -> the link uses your own domain instead of a
 *                    random trycloudflare one (the tunnel's public hostname must point to HTTP 127.0.0.1:3006)
 *   TUNNEL_HOSTNAME  optional: the public hostname to show (normally read from the tunnel's settings)
 *   Test/CI only: MCPA_HOST_EXEC=none (run Desktop Commander inside the container), MCPA_NO_TUNNEL=1
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn, execFile } = require('child_process');

const VERSION = (() => { try { return fs.readFileSync(path.join(__dirname, '..', 'VERSION'), 'utf8').trim(); } catch { return 'dev'; } })();
const PORT = parseInt(process.env.PANEL_PORT || '3700', 10);
const DATA = process.env.MCPA_DATA || '/opt/mcp-a';
const RUN_AS = (process.env.RUN_AS || '').trim();
const HOST_EXEC = (process.env.MCPA_HOST_EXEC || 'nsenter').trim();
const NO_TUNNEL = process.env.MCPA_NO_TUNNEL === '1';
// Own Cloudflare tunnel (optional). The token is a secret: keep it out of the environment that the
// proxy / npm / Desktop Commander inherit - only cloudflared gets it, and via env (not argv: pid: host
// would show it in the NAS's process list).
const TUNNEL_TOKEN = (process.env.TUNNEL_TOKEN || '').trim();
delete process.env.TUNNEL_TOKEN;
const TUNNEL_HOSTNAME = (process.env.TUNNEL_HOSTNAME || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
const TUNNEL_PORT = parseInt(process.env.TUNNEL_PORT || '3006', 10);
const OWN_TUNNEL = !!TUNNEL_TOKEN;
const ALLOW_CHROME = process.env.ALLOW_CHROME_DOWNLOAD === '1';
const AUTO_STOP_DEFAULT = parseInt(process.env.AUTO_STOP_DEFAULT || '180', 10);
const APP = path.resolve(__dirname, '..');
const NODE_DIR = path.join(DATA, 'node', 'bin');
const HOST_NODE = path.join(NODE_DIR, 'node');
const RUNTIME = path.join(DATA, 'runtime');
const CF_BIN = path.join(DATA, 'bin', 'cloudflared');
const LOGS = path.join(DATA, 'logs');
const PROXY_JS = path.join(RUNTIME, 'node_modules/@srbhptl39/mcp-superassistant-proxy/dist/index.js');
const DC_JS = path.join(RUNTIME, 'node_modules/@wonderwhy-er/desktop-commander/dist/index.js');
const DC_PDF_JS = path.join(RUNTIME, 'node_modules/@wonderwhy-er/desktop-commander/dist/tools/pdf/markdown.js');
const NSENTER = ['nsenter', '-t', '1', '-m', '-u', '-i', '-n', '-p', '--'];
const SAFE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

if (RUN_AS && !/^[a-z_][a-z0-9_.-]{0,31}$/i.test(RUN_AS)) { console.error(`RUN_AS "${RUN_AS}" is not a valid user name`); process.exit(1); }
fs.mkdirSync(LOGS, { recursive: true });
fs.chmodSync(DATA, 0o755);

// ------------------------------------------------------------------ logging
const ring = [];
function log(line, secret = false) {
  const s = `[${new Date().toISOString().slice(11, 19)}] ${line}`;
  ring.push(s); if (ring.length > 300) ring.shift();
  if (!secret) console.log(s);
  try { fs.appendFileSync(path.join(LOGS, 'panel.log'), s + '\n'); } catch {}
}
const maskUrl = (t) => String(t).replace(/\/mcp-[0-9a-f]{8,}/g, '/mcp-<secret>');

// ------------------------------------------------------------------ password
function loadPassword() {
  let pw = process.env.PANEL_PASSWORD || '';
  const pwFile = path.join(DATA, 'panel-password');
  if (!pw || /^change[-_ ]?me/i.test(pw)) {
    if (fs.existsSync(pwFile)) pw = fs.readFileSync(pwFile, 'utf8').trim();
    else {
      pw = crypto.randomBytes(12).toString('base64url');
      fs.writeFileSync(pwFile, pw + '\n', { mode: 0o600 });
    }
    console.log('============================================================');
    console.log(' PANEL_PASSWORD not set - using this generated password:');
    console.log('   ' + pw);
    console.log(` (saved in ${pwFile}; set PANEL_PASSWORD in the compose file to choose your own)`);
    console.log('============================================================');
  } else if (pw.length < 10) {
    console.log('WARNING: PANEL_PASSWORD is shorter than 10 characters. This page may be reachable from the internet - use a long password.');
  }
  return crypto.createHash('sha256').update(pw).digest();
}
const PW_HASH = loadPassword();

// ------------------------------------------------------------------ state
const st = {
  status: 'stopped', // stopped | starting | running | stopping | error
  url: null, startedAt: null, autoStopAt: null, error: null, step: null,
  host: null, // { hostname, uid, user, os }
};
let proxyProc = null, tunnelProc = null, autoStopTimer = null, startToken = 0;

// ------------------------------------------------------------------ helpers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function sha256File(...files) {
  const h = crypto.createHash('sha256');
  for (const f of files) h.update(fs.readFileSync(f));
  return h.digest('hex');
}
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: opts.timeout || 60000, maxBuffer: 10 * 1024 * 1024, env: opts.env || process.env, cwd: opts.cwd },
      (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr), err }));
  });
}
function hostArgv(argv) {
  // command line that runs argv ON THE NAS (host namespaces), with a clean environment
  if (HOST_EXEC === 'none') return argv;
  if (RUN_AS) {
    const q = argv.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
    return [...NSENTER, 'runuser', '-l', RUN_AS, '-c', `exec ${q}`];
  }
  return [...NSENTER, 'env', '-i', 'HOME=/root', 'USER=root', 'LOGNAME=root', `PATH=${SAFE_PATH}`, 'LANG=C.UTF-8', 'TERM=dumb', 'SHELL=/bin/bash', ...argv];
}
async function download(url, dest) {
  const r = await fetch(url, { redirect: 'follow' });
  if (!r.ok) throw new Error(`download failed (HTTP ${r.status}): ${url}`);
  const tmp = dest + '.tmp';
  fs.writeFileSync(tmp, Buffer.from(await r.arrayBuffer()));
  fs.renameSync(tmp, dest);
}
function freePort(start) {
  return new Promise((resolve) => {
    const tryPort = (p) => {
      const s = require('net').createServer();
      s.once('error', () => tryPort(p + 1));
      s.once('listening', () => s.close(() => resolve(p)));
      s.listen(p, '127.0.0.1');
    };
    tryPort(start);
  });
}
async function httpOk(url, timeoutMs = 5000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return r.status === 200;
  } catch { return false; }
}
function killGroup(p) {
  if (!p || p.exitCode !== null || p.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(t); resolve(); };
    p.once('exit', done);
    try { process.kill(-p.pid, 'SIGTERM'); } catch { try { p.kill('SIGTERM'); } catch {} }
    const t = setTimeout(() => { try { process.kill(-p.pid, 'SIGKILL'); } catch { try { p.kill('SIGKILL'); } catch {} } resolve(); }, 4000);
  });
}
function pipeLog(p, name, onLine) {
  const file = fs.createWriteStream(path.join(LOGS, `${name}.log`), { flags: 'a' });
  let buf = '';
  const onData = (d) => {
    file.write(d);
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const raw = buf.slice(0, i).replace(/\r+$/, ''); buf = buf.slice(i + 1);
      const line = raw.includes('\r') ? raw.slice(raw.lastIndexOf('\r') + 1) : raw; // progress bars: last state only
      if (onLine) onLine(line);
      if (line.trim()) log(`${name}: ${maskUrl(line).slice(0, 300)}`, true);
    }
  };
  p.stdout && p.stdout.on('data', onData);
  p.stderr && p.stderr.on('data', onData);
  p.on('exit', () => file.end());
}

// ------------------------------------------------------------------ setup steps
// One install at a time: a Start pressed while a previous (stopped) Start is still installing waits
// for that install instead of running a second `npm ci` that deletes node_modules under the first.
let runtimeJob = null;
function ensureRuntimeOnce() {
  if (!runtimeJob) runtimeJob = ensureRuntime().finally(() => { runtimeJob = null; });
  return runtimeJob;
}
async function ensureRuntime() {
  // 1) node for the NAS side: same binary as the container's, at a path that exists on the host too
  fs.mkdirSync(NODE_DIR, { recursive: true });
  const src = process.execPath;
  const needCopy = !fs.existsSync(HOST_NODE) || fs.statSync(HOST_NODE).size !== fs.statSync(src).size;
  if (needCopy) { st.step = 'Copying Node.js'; fs.copyFileSync(src, HOST_NODE + '.tmp'); fs.chmodSync(HOST_NODE + '.tmp', 0o755); fs.renameSync(HOST_NODE + '.tmp', HOST_NODE); }

  // 2) pinned MCP packages
  const pkg = path.join(APP, 'runtime', 'package.json'), lock = path.join(APP, 'runtime', 'package-lock.json');
  const want = sha256File(pkg, lock);
  const marker = path.join(RUNTIME, '.mcpa-installed');
  const have = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim() : '';
  if (want !== have || !fs.existsSync(PROXY_JS) || !fs.existsSync(DC_JS)) {
    st.step = 'Installing MCP packages (first start: 1-3 minutes)';
    log(st.step);
    fs.mkdirSync(RUNTIME, { recursive: true });
    try { fs.unlinkSync(marker); } catch {}   // an interrupted install must not look finished
    fs.copyFileSync(pkg, path.join(RUNTIME, 'package.json'));
    fs.copyFileSync(lock, path.join(RUNTIME, 'package-lock.json'));
    const npm = path.join(path.dirname(process.execPath), 'npm');
    // --ignore-scripts: no package install scripts run (blocks install-time malware and
    // Desktop Commander's install ping; nothing MCP-A uses needs them)
    const r = await run(fs.existsSync(npm) ? npm : 'npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'],
      { cwd: RUNTIME, timeout: 15 * 60000, env: { ...process.env, PUPPETEER_SKIP_DOWNLOAD: '1', PUPPETEER_SKIP_CHROMIUM_DOWNLOAD: '1' } });
    if (r.code !== 0) throw new Error('npm ci failed: ' + (r.stderr || r.stdout).slice(-800));
    if (!fs.existsSync(PROXY_JS) || !fs.existsSync(DC_JS)) throw new Error('npm ci finished but the MCP packages are missing - press Start again');
    fs.writeFileSync(marker, want);
    log('MCP packages installed');
  }
  chromeSetting();
  try { await run('chmod', ['-R', 'a+rX', DATA]); } catch {}

  // 3) cloudflared
  if (!NO_TUNNEL && !fs.existsSync(CF_BIN)) {
    st.step = 'Downloading cloudflared';
    const arch = { x64: 'amd64', arm64: 'arm64', arm: 'arm' }[process.arch];
    if (!arch) throw new Error('unsupported CPU: ' + process.arch);
    fs.mkdirSync(path.dirname(CF_BIN), { recursive: true });
    await download(`https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}`, CF_BIN);
    fs.chmodSync(CF_BIN, 0o755);
    log('cloudflared downloaded');
  }
}

async function checkHost() {
  st.step = 'Checking access to the NAS';
  const probe = "const o=require('os');let n='';try{n=(require('fs').readFileSync('/etc/os-release','utf8').match(/^PRETTY_NAME=\"?([^\"\\n]*)/m)||[])[1]||''}catch{};" +
    "console.log(JSON.stringify({hostname:o.hostname(),uid:process.getuid(),user:o.userInfo().username,os:n}))";
  const argv = hostArgv([HOST_NODE, '-e', probe]);
  const r = await run(argv[0], argv.slice(1), { timeout: 30000 });
  if (r.code !== 0) {
    throw new Error('Cannot run commands on the NAS. Make sure the compose file has "privileged: true", "pid: host" and the ' +
      `volume "${DATA}:${DATA}" (same path on both sides).\n` + (r.stderr || r.stdout).slice(-600));
  }
  st.host = JSON.parse(r.stdout.trim().split('\n').pop());
  log(`NAS reachable: ${st.host.user}@${st.host.hostname} (${st.host.os || 'unknown OS'})`);
}

// Desktop Commander downloads Chrome (~300 MB, into ~/.claude-server-commander/puppeteer-cache)
// in the background on every start when no Chrome is found - only its write_pdf tool uses it, and
// it has no setting to turn that off. Unless ALLOW_CHROME_DOWNLOAD=1, patch the two functions so it
// never downloads (a system Chrome/Chromium is still used if the NAS has one). The original file is
// kept next to it and put back when downloads are allowed again.
const CHROME_TAG = '/* MCP-A: Chrome download disabled */';
const CHROME_PATCHES = [
  ['export function ensureChromeAvailable() {', `export function ensureChromeAvailable() {\n    return; ${CHROME_TAG}`],
  ['async function installChrome() {', `async function installChrome() {\n    throw new Error('Chrome download is disabled on this NAS (set ALLOW_CHROME_DOWNLOAD: "1" in the MCP-A compose file to allow it)'); ${CHROME_TAG}`],
];
function chromeSetting() {
  const orig = DC_PDF_JS + '.mcpa-orig';
  try {
    const cur = fs.readFileSync(DC_PDF_JS, 'utf8');
    const patched = cur.includes(CHROME_TAG);
    if (ALLOW_CHROME) {
      if (patched && fs.existsSync(orig)) { fs.copyFileSync(orig, DC_PDF_JS); log('Chrome download for PDFs: allowed (ALLOW_CHROME_DOWNLOAD=1)'); }
      return;
    }
    if (patched) return;
    if (!CHROME_PATCHES.every(([a]) => cur.split(a).length === 2)) {
      log('WARNING: this Desktop Commander version is not known - its Chrome download could not be disabled');
      return;
    }
    let s = cur;
    for (const [a, b] of CHROME_PATCHES) s = s.replace(a, b);
    fs.writeFileSync(orig, cur);
    fs.writeFileSync(DC_PDF_JS + '.tmp', s); fs.renameSync(DC_PDF_JS + '.tmp', DC_PDF_JS);
    log('Chrome download for PDFs: disabled (set ALLOW_CHROME_DOWNLOAD: "1" to allow)');
  } catch (e) { log('WARNING: could not change the Chrome download setting: ' + e.message); }
}

async function startProxy(secretPath, fixedPort = 0) {
  st.step = 'Starting the MCP proxy';
  // --no-onboarding: never open Desktop Commander's marketing welcome page
  const dcArgv = hostArgv([HOST_NODE, DC_JS, '--no-onboarding']);
  const cfg = { mcpServers: { 'desktop-commander': { command: dcArgv[0], args: dcArgv.slice(1) } } };
  const cfgFile = path.join(DATA, 'mcp-config.json');
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  const port = fixedPort || await freePort(3006);
  if (fixedPort && (await freePort(fixedPort)) !== fixedPort) {
    throw new Error(`Port ${fixedPort} is already in use inside the container, but your Cloudflare tunnel points to it.`);
  }
  proxyProc = spawn(process.execPath, [PROXY_JS, '--config', cfgFile, '--outputTransport', 'streamableHttp',
    '--host', '127.0.0.1', '--port', String(port), '--streamableHttpPath', secretPath, '--healthEndpoint', '/healthz', '--logLevel', 'info'],
  { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PANEL_PASSWORD: '' } });
  pipeLog(proxyProc, 'proxy');
  proxyProc.on('exit', (c, s) => { log(`proxy exited (${c ?? s})`); if (st.status === 'running') fail('The MCP proxy stopped unexpectedly (see log).'); });
  for (let i = 0; i < 120; i++) {
    await sleep(1000);
    if (proxyProc.exitCode !== null) throw new Error('the MCP proxy did not start (see log)');
    if (await httpOk(`http://127.0.0.1:${port}/healthz`)) return port;
  }
  throw new Error('the MCP proxy did not become ready in 2 minutes');
}

// cloudflared (Go) verifies TLS with the system CA store, which slim container images
// (node:*-slim) don't have -> "x509: certificate signed by unknown authority". Give it
// Node's built-in Mozilla CA list (+ the system/NAS list when there is one).
function caBundle() {
  const file = path.join(DATA, 'ca-certificates.crt');
  const parts = [];
  for (const f of ['/etc/ssl/certs/ca-certificates.crt', '/proc/1/root/etc/ssl/certs/ca-certificates.crt']) {
    try { const t = fs.readFileSync(f, 'utf8'); if (t.includes('BEGIN CERTIFICATE')) { parts.push(t); break; } } catch {}
  }
  parts.push(require('tls').rootCertificates.join('\n'));
  fs.writeFileSync(file, parts.join('\n') + '\n', { mode: 0o644 });
  return file;
}
async function startTunnel(port, token) {
  st.step = 'Opening the Cloudflare tunnel';
  const cfEnv = { ...process.env, PANEL_PASSWORD: '' };
  if (!cfEnv.SSL_CERT_FILE) cfEnv.SSL_CERT_FILE = caBundle();
  let certError = false;
  for (let attempt = 1; attempt <= 4; attempt++) {
    let url = null, rateLimited = false;
    tunnelProc = spawn(CF_BIN, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`, '--http-host-header', `127.0.0.1:${port}`],
      { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: cfEnv });
    pipeLog(tunnelProc, 'cloudflared', (line) => {
      if (/x509|certificate signed by unknown authority|tls: failed to verify/.test(line)) certError = true;
      const m = line.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/);
      if (m && !url) url = m[0];
      if (/status 429/.test(line)) rateLimited = true;
    });
    const tp = tunnelProc;
    for (let i = 0; i < 60 && !url && tp.exitCode === null; i++) await sleep(1000);
    if (token !== startToken) return null;
    if (url) {
      tp.on('exit', (c) => { log(`cloudflared exited (${c})`); if (st.status === 'running') fail('The tunnel closed unexpectedly. Press Start for a new link.'); });
      return url;
    }
    await killGroup(tp);
    if (certError) throw new Error('cloudflared cannot verify HTTPS certificates (x509). Your network may intercept HTTPS (antivirus / router / proxy). Details in /opt/mcp-a/logs/cloudflared.log');
    if (attempt === 4) break;
    const wait = rateLimited ? 20 * attempt : 5;
    st.step = rateLimited ? `Cloudflare is rate-limiting quick tunnels (HTTP 429) - retrying in ${wait}s (${attempt}/3)` : `Tunnel did not come up - retrying in ${wait}s (${attempt}/3)`;
    log(st.step);
    await sleep(wait * 1000);
    if (token !== startToken) return null;
  }
  throw new Error('Could not open a Cloudflare quick tunnel (rate limit or network). Wait a few minutes and press Start again.');
}

// ------------------------------------------------------------------ own Cloudflare tunnel
function tunnelTokenInfo(t) {
  // a tunnel token is base64 of {"a": account tag, "t": tunnel id, "s": secret}
  try {
    const j = JSON.parse(Buffer.from(t, 'base64').toString('utf8'));
    return j && j.a && j.t && j.s ? { tunnelId: String(j.t) } : null;
  } catch { return null; }
}
// "INF Updated to new configuration config="{\"ingress\":[{\"hostname\":\"mcp.example.com\",...,\"service\":\"http://127.0.0.1:3006\"},...]}" version=3"
// -> [{hostname, service}];  [] for config=null (no public hostname yet);  null if not that line
function parseIngress(line) {
  if (/config=null\b/.test(line)) return [];
  const m = line.match(/config="((?:[^"\\]|\\.)*)"/);
  if (!m) return null;
  try {
    const cfg = JSON.parse(JSON.parse('"' + m[1] + '"'));
    return ((cfg && cfg.ingress) || []).filter((r) => r && r.hostname)
      .map((r) => ({ hostname: String(r.hostname).toLowerCase(), service: String(r.service || '') }));
  } catch { return null; }
}
function servicePort(svc) {
  const m = String(svc).match(/^(https?):\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::(\d+))?\/?$/i);
  if (!m) return null;
  return m[2] ? parseInt(m[2], 10) : (m[1].toLowerCase() === 'https' ? 443 : 80);
}
async function startOwnTunnel(port, token) {
  st.step = 'Connecting your Cloudflare tunnel';
  const info = tunnelTokenInfo(TUNNEL_TOKEN);
  if (!info) throw new Error('TUNNEL_TOKEN is not a valid Cloudflare tunnel token. Copy it again: Cloudflare > Zero Trust > Networks > Tunnels > your tunnel > Edit > the long value after "--token".');
  const cfEnv = { ...process.env, PANEL_PASSWORD: '', TUNNEL_TOKEN };
  if (!cfEnv.SSL_CERT_FILE) cfEnv.SSL_CERT_FILE = caBundle();
  let connected = -1, rules = null, refused = '', certError = false;
  tunnelProc = spawn(CF_BIN, ['tunnel', '--no-autoupdate', 'run'], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: cfEnv });
  pipeLog(tunnelProc, 'cloudflared', (line) => {
    if (/x509|certificate signed by unknown authority|tls: failed to verify/.test(line)) certError = true;
    if (/Registered tunnel connection/.test(line) && connected < 0) connected = Date.now();
    if (/Updated to new configuration/.test(line)) { const r = parseIngress(line); if (r) rules = r; }
    const e = line.match(/Provided Tunnel token is not valid|Unauthorized[^"]*|Failed to get tunnel|Invalid tunnel secret|tunnel not found/i);
    if (e && !refused) refused = e[0];
  });
  const tp = tunnelProc;
  // the settings (public hostnames) arrive right after the first connection; give them 10 s
  for (let i = 0; i < 60 && tp.exitCode === null && !refused && !certError; i++) {
    if (connected > 0 && (rules !== null || Date.now() - connected > 10000)) break;
    await sleep(1000);
  }
  if (token !== startToken) return null;
  const bail = async (msg) => { await killGroup(tp); throw new Error(msg); };
  if (certError) await bail('cloudflared cannot verify HTTPS certificates (x509). Your network may intercept HTTPS (antivirus / router / proxy). Details in /opt/mcp-a/logs/cloudflared.log');
  if (refused) await bail(`Cloudflare refused TUNNEL_TOKEN ("${refused}"). The tunnel was deleted or the token is incomplete - copy it again from Zero Trust > Networks > Tunnels.`);
  if (connected < 0) await bail('Your Cloudflare tunnel did not connect within 60 s. Details in /opt/mcp-a/logs/cloudflared.log');
  const want = `HTTP 127.0.0.1:${port}`;
  let host = TUNNEL_HOSTNAME;
  if (!host) {
    const mine = (rules || []).filter((r) => servicePort(r.service) === port && !r.hostname.includes('*'));
    if (mine.length) {
      host = mine[0].hostname;
      if (mine.length > 1) log(`Several public hostnames of your tunnel point to port ${port}; using ${host}`);
    } else if (rules && rules.length) {
      await bail(`Your tunnel's public hostname ${rules[0].hostname} points to "${rules[0].service}". In Cloudflare change its service to ${want} (or set TUNNEL_HOSTNAME).`);
    } else {
      await bail(`Your tunnel has no public hostname yet. In Cloudflare: Zero Trust > Networks > Tunnels > your tunnel > Public Hostname > Add: your subdomain + domain, service ${want}.`);
    }
  }
  log(`Tunnel ${info.tunnelId.slice(0, 8)}... connected - your domain: ${host}`);
  tp.on('exit', (c) => { log(`cloudflared exited (${c})`); if (st.status === 'running') fail('The tunnel closed unexpectedly. Press Start again.'); });
  return 'https://' + host;
}

// ------------------------------------------------------------------ start / stop
async function start(autoStopMin) {
  if (st.status === 'starting' || st.status === 'running') return;
  const token = ++startToken;
  Object.assign(st, { status: 'starting', url: null, error: null, startedAt: null, autoStopAt: null, step: 'Preparing' });
  log(`Start requested (auto-stop: ${autoStopMin ? autoStopMin + ' min' : 'never'}, run as: ${RUN_AS || 'root'})`);
  try {
    await ensureRuntimeOnce();
    if (token !== startToken) return;
    await checkHost();
    const secretPath = '/mcp-' + crypto.randomBytes(24).toString('hex');
    const own = OWN_TUNNEL && !NO_TUNNEL;
    const port = await startProxy(secretPath, own ? TUNNEL_PORT : 0);
    let base = `http://127.0.0.1:${port}`;
    if (!NO_TUNNEL) {
      base = own ? await startOwnTunnel(port, token) : await startTunnel(port, token);
      if (!base) return; // stopped meanwhile
      st.step = 'Waiting for the link to go live';
      let live = false;
      for (let i = 0; i < (own ? 15 : 20) && !(live = await httpOk(base + '/healthz')); i++) await sleep(2000);
      if (own && !live) log(`WARNING: ${base} does not answer yet. Check in Cloudflare that the domain is Active and that the public hostname created its DNS record (a CNAME to <tunnel-id>.cfargotunnel.com).`);
    }
    if (token !== startToken) return;
    Object.assign(st, { status: 'running', url: base + secretPath, startedAt: Date.now(), step: null });
    if (autoStopMin > 0) {
      st.autoStopAt = Date.now() + autoStopMin * 60000;
      autoStopTimer = setTimeout(() => { log('Auto-stop time reached'); stop(); }, autoStopMin * 60000);
    }
    log(own ? 'CONNECTED - the link on your domain is ready' : 'CONNECTED - temporary link is ready');
  } catch (e) {
    if (token === startToken) await fail(e.message || String(e));
  }
}
async function fail(msg) {
  log('ERROR: ' + maskUrl(msg));
  await stop(true);
  Object.assign(st, { status: 'error', error: msg });
}
async function stop(quiet = false) {
  startToken++;
  clearTimeout(autoStopTimer); autoStopTimer = null;
  if (st.status !== 'stopped') st.status = 'stopping';
  const t = tunnelProc, p = proxyProc; tunnelProc = null; proxyProc = null;
  await Promise.all([killGroup(t), killGroup(p)]);
  try { fs.unlinkSync(path.join(DATA, 'mcp-config.json')); } catch {}
  Object.assign(st, { status: 'stopped', url: null, startedAt: null, autoStopAt: null, step: null });
  if (!quiet) log('Stopped - the AI no longer has access to the NAS');
}

// ------------------------------------------------------------------ web
const sessions = new Map(); // token -> expiry
const fails = new Map(); // ip -> {n, until}
const SESSION_MS = 12 * 3600 * 1000;
function clientIp(req) {
  return String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}
function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function authed(req) {
  const t = cookies(req).mcpa_s;
  const exp = t && sessions.get(t);
  if (!exp) return false;
  if (exp < Date.now()) { sessions.delete(t); return false; }
  return true;
}
function isHttps(req) { return req.headers['x-forwarded-proto'] === 'https' || !!req.headers['cf-visitor']?.includes('https'); }
function send(res, code, body, type = 'text/html; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:", ...extra });
  res.end(body);
}
function readBody(req, limit = 10000) {
  return new Promise((resolve, reject) => {
    let b = ''; req.on('data', (d) => { b += d; if (b.length > limit) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => resolve(b)); req.on('error', reject);
  });
}
function statusJson() {
  return {
    version: VERSION, status: st.status, url: st.url, step: st.step, error: st.error,
    startedAt: st.startedAt, autoStopAt: st.autoStopAt, now: Date.now(),
    runAs: RUN_AS || 'root', host: st.host, autoStopDefault: AUTO_STOP_DEFAULT, ownDomain: OWN_TUNNEL,
    log: ring.slice(-60).map(maskUrl),
  };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname.replace(/\/+$/, '') || '/';
    if (p === '/healthz') return send(res, 200, 'ok', 'text/plain');
    if (p === '/login' && req.method === 'POST') {
      const ip = clientIp(req), f = fails.get(ip) || { n: 0, until: 0 };
      if (f.until > Date.now()) return send(res, 429, loginPage('Too many attempts. Try again in a few minutes.'));
      const form = new URLSearchParams(await readBody(req));
      const ok = crypto.timingSafeEqual(crypto.createHash('sha256').update(form.get('password') || '').digest(), PW_HASH);
      if (!ok) {
        f.n++; if (f.n >= 5) { f.until = Date.now() + 10 * 60000; f.n = 0; }
        fails.set(ip, f); log(`Failed login from ${ip}`);
        await sleep(1000);
        return send(res, 401, loginPage('Wrong password.'));
      }
      fails.delete(ip);
      const tok = crypto.randomBytes(32).toString('hex');
      sessions.set(tok, Date.now() + SESSION_MS);
      const cookie = `mcpa_s=${tok}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${isHttps(req) ? '; Secure' : ''}`;
      return send(res, 303, '', 'text/plain', { 'Set-Cookie': cookie, Location: './' });
    }
    if (!authed(req)) {
      if (p.startsWith('/api/')) return send(res, 401, '{"error":"login required"}', 'application/json');
      return send(res, 200, loginPage(''));
    }
    if (p === '/logout' && req.method === 'POST') {
      sessions.delete(cookies(req).mcpa_s);
      return send(res, 303, '', 'text/plain', { 'Set-Cookie': 'mcpa_s=; Max-Age=0; Path=/', Location: './' });
    }
    if (p === '/api/status') return send(res, 200, JSON.stringify(statusJson()), 'application/json');
    if (p.startsWith('/api/') && req.method === 'POST') {
      if (req.headers['x-mcpa'] !== '1') return send(res, 403, '{"error":"bad request"}', 'application/json'); // CSRF guard
      if (p === '/api/start') {
        let min = AUTO_STOP_DEFAULT;
        try { const j = JSON.parse((await readBody(req)) || '{}'); if (Number.isFinite(j.autoStopMinutes)) min = Math.max(0, Math.min(7 * 1440, j.autoStopMinutes)); } catch {}
        start(min);
        return send(res, 202, JSON.stringify(statusJson()), 'application/json');
      }
      if (p === '/api/stop') { await stop(); return send(res, 200, JSON.stringify(statusJson()), 'application/json'); }
    }
    if (p === '/') return send(res, 200, appPage());
    return send(res, 404, 'not found', 'text/plain');
  } catch (e) {
    log('panel error: ' + e.message);
    try { send(res, 500, 'error', 'text/plain'); } catch {}
  }
});

// ------------------------------------------------------------------ pages
const CSS = `
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0f172a;color:#e2e8f0}
.wrap{max-width:760px;margin:0 auto;padding:24px 16px}h1{font-size:22px;margin:0 0 4px}.sub{color:#94a3b8;margin:0 0 20px;font-size:13px}
.card{background:#1e293b;border:1px solid #334155;border-radius:14px;padding:18px;margin-bottom:16px}
.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.grow{flex:1}
button,select,input{font:inherit;border-radius:10px;border:1px solid #475569;background:#0f172a;color:#e2e8f0;padding:10px 14px}
button{cursor:pointer;font-weight:600}button.go{background:#16a34a;border-color:#16a34a;color:#fff}button.stop{background:#dc2626;border-color:#dc2626;color:#fff}
button:disabled{opacity:.5;cursor:default}.pill{display:inline-block;padding:3px 10px;border-radius:99px;font-size:12px;font-weight:700;letter-spacing:.03em}
.s-running{background:#14532d;color:#86efac}.s-stopped{background:#334155;color:#cbd5e1}.s-starting,.s-stopping{background:#713f12;color:#fde68a}.s-error{background:#7f1d1d;color:#fecaca}
.url{font-family:ui-monospace,Consolas,monospace;font-size:13px;word-break:break-all;background:#0f172a;border:1px dashed #22c55e;border-radius:10px;padding:12px}
.warn{background:#451a03;border:1px solid #92400e;color:#fde68a;border-radius:10px;padding:10px 12px;font-size:13px}
.err{background:#450a0a;border:1px solid #991b1b;color:#fecaca;border-radius:10px;padding:10px 12px;white-space:pre-wrap;font-size:13px}
pre{background:#020617;color:#94a3b8;border-radius:10px;padding:10px;font-size:12px;max-height:260px;overflow:auto;white-space:pre-wrap;margin:0}
.muted{color:#94a3b8;font-size:13px}label{font-size:13px;color:#94a3b8}details summary{cursor:pointer;color:#94a3b8;font-size:13px}
textarea{width:100%;min-height:96px;font:12px ui-monospace,Consolas,monospace;background:#0f172a;color:#e2e8f0;border:1px solid #475569;border-radius:10px;padding:10px}`;

function loginPage(msg) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MCP-A NAS</title><style>${CSS}</style></head>
<body><div class="wrap" style="max-width:420px;padding-top:12vh"><div class="card"><h1>MCP-A · NAS</h1><p class="sub">Sign in to manage AI access to this NAS.</p>
${msg ? `<p class="err">${msg}</p>` : ''}<form method="post" action="login"><div class="row"><input class="grow" type="password" name="password" placeholder="Password" autofocus required autocomplete="current-password">
<button class="go" type="submit">Sign in</button></div></form></div></div></body></html>`;
}

function appPage() {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MCP-A NAS</title><style>${CSS}</style></head>
<body><div class="wrap">
<div class="row"><div class="grow"><h1>MCP-A · NAS</h1><p class="sub" id="sub">Let an AI chat work on this NAS - only while you allow it.</p></div>
<form method="post" action="logout"><button type="submit">Sign out</button></form></div>

<div class="card">
  <div class="row"><span>Status</span><span id="pill" class="pill s-stopped">…</span><span class="grow"></span><span class="muted" id="timer"></span></div>
  <p class="muted" id="step"></p>
  <div id="error" class="err" style="display:none"></div>
  <div id="running" style="display:none">
    <p style="margin:6px 0">Temporary link - paste it into the AI chat:</p>
    <div class="url" id="url"></div>
    <div class="row" style="margin-top:10px"><button id="copy" class="go">Copy link</button><span class="muted" id="copied"></span></div>
  </div>
  <div class="row" style="margin-top:14px">
    <label for="auto">Auto-stop after</label>
    <select id="auto"><option value="30">30 minutes</option><option value="60">1 hour</option><option value="180">3 hours</option><option value="480">8 hours</option><option value="1440">24 hours</option><option value="0">never</option></select>
    <span class="grow"></span>
    <button id="start" class="go">Start</button><button id="stop" class="stop">Stop</button>
  </div>
</div>

<div class="card warn"><b>Full access.</b> While running, the AI can read and change <b>any file</b> and run <b>any command</b> on this NAS as <b id="runas">root</b>
(Docker, packages, services). Anyone with the link has the same power - share it only with the AI chat, and press <b>Stop</b> when done.
Every Start creates a new link.</div>

<div class="card" id="msgcard" style="display:none">
  <p style="margin:0 0 8px">First message for a <b>new</b> Arena chat:</p>
  <textarea id="msg" readonly></textarea>
  <div class="row" style="margin-top:8px"><button id="copymsg">Copy message</button><span class="muted" id="copied2"></span></div>
</div>

<div class="card"><details><summary>Log</summary><pre id="log"></pre></details></div>
<p class="muted">MCP-A <span id="ver"></span> · <a style="color:#94a3b8" href="https://github.com/Hau04/MCP-A" target="_blank" rel="noopener">github.com/Hau04/MCP-A</a></p>
</div>
<script>
const $=id=>document.getElementById(id);let first=true,lastUrl=null;
async function api(p,body){const r=await fetch(p,{method:body===undefined?'GET':'POST',headers:{'X-MCPA':'1','Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),credentials:'same-origin'});
 if(r.status===401){location.reload();throw new Error('login');}return r.json();}
function fmt(ms){if(ms<0)ms=0;const m=Math.floor(ms/60000),h=Math.floor(m/60);return h?h+'h '+(m%60)+'m':m+'m';}
function render(s){
 $('pill').className='pill s-'+s.status;$('pill').textContent=s.status.toUpperCase();
 $('step').textContent=s.step||(s.status==='stopped'?(s.ownDomain?'Not connected. Press Start to open the link on your domain.':'Not connected. Press Start to create a temporary link.'):'');
 $('error').style.display=s.error?'block':'none';$('error').textContent=s.error||'';
 const run=s.status==='running'&&s.url;$('running').style.display=run?'block':'none';$('msgcard').style.display=run?'block':'none';
 if(run){$('url').textContent=s.url;if(s.url!==lastUrl){lastUrl=s.url;$('msg').value='Clone https://github.com/Hau04/MCP-A into your workspace, run \`bash agent/bootstrap.sh\` and follow AGENTS.md.\\nHere is my bridge URL: '+s.url+'\\nTask: ';}}
 $('start').disabled=s.status==='starting'||s.status==='running'||s.status==='stopping';$('stop').disabled=s.status==='stopped'||s.status==='error'&&!s.url;
 $('timer').textContent=s.status==='running'?('running '+fmt(s.now-s.startedAt)+(s.autoStopAt?' · auto-stop in '+fmt(s.autoStopAt-s.now):'')):'';
 $('runas').textContent=s.runAs;$('ver').textContent=s.version;
 if(s.host)$('sub').textContent=s.host.user+'@'+s.host.hostname+(s.host.os?' · '+s.host.os:'');
 if(first){$('auto').value=String(s.autoStopDefault);first=false;}
 const lg=$('log');const atBottom=lg.scrollTop+lg.clientHeight>=lg.scrollHeight-5;lg.textContent=s.log.join('\\n');if(atBottom)lg.scrollTop=lg.scrollHeight;}
async function tick(){try{render(await api('api/status'));}catch(e){}}
$('start').onclick=async()=>{$('start').disabled=true;render(await api('api/start',{autoStopMinutes:parseInt($('auto').value,10)}));};
$('stop').onclick=async()=>{if(!confirm('Stop and cut the AI\\'s access to the NAS?'))return;$('stop').disabled=true;render(await api('api/stop',{}));};
function copy(text,el){(navigator.clipboard?navigator.clipboard.writeText(text):Promise.reject()).catch(()=>{const t=document.createElement('textarea');t.value=text;document.body.appendChild(t);t.select();document.execCommand('copy');t.remove();}).finally(()=>{$(el).textContent='Copied ✓';setTimeout(()=>$(el).textContent='',2000);});}
$('copy').onclick=()=>copy($('url').textContent,'copied');$('copymsg').onclick=()=>copy($('msg').value,'copied2');
tick();setInterval(tick,2000);
</script></body></html>`;
}

// ------------------------------------------------------------------ lifecycle
async function shutdown(sig) {
  log(`${sig} received - stopping`);
  await stop(true);
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
server.listen(PORT, '0.0.0.0', () => {
  log(`MCP-A NAS panel ${VERSION} listening on port ${PORT} (data: ${DATA}, run as: ${RUN_AS || 'root'}${HOST_EXEC === 'none' ? ', TEST MODE: no nsenter' : ''}${NO_TUNNEL ? ', TEST MODE: no tunnel' : ''}${OWN_TUNNEL ? ', tunnel: your own Cloudflare tunnel' : ''})`);
  if (OWN_TUNNEL && !tunnelTokenInfo(TUNNEL_TOKEN)) log('WARNING: TUNNEL_TOKEN does not look like a Cloudflare tunnel token - Start will fail. Copy it again from Cloudflare.');
  log(`Open http://<NAS-IP>:${PORT} (or your own domain) and press Start.`);
});
