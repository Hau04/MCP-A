#!/usr/bin/env node
/* Lazy stdio MCP lifecycle adapter. Node built-ins only; stdout is JSON-RPC.
 * Only use for restart-safe servers: process/session state is NOT hibernated.
 * First discovery warms the metadata cache; later discovery need not spawn.
 * Outdated metadata is still served while the server sleeps (so startup never
 * launches it) and is refreshed the next time a real call starts the server.
 * Optional on-demand install (--extra NAME --catalog FILE --extras-config FILE):
 * the server package is downloaded from the catalog URL, checked against its
 * pinned SHA-256 and unpacked only when a real call needs it. --seed FILE holds
 * shipped metadata (initialize/tools/list...) so discovery never downloads.
 */
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const crypto = require('node:crypto');
const readline = require('node:readline');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { fileURLToPath } = require('node:url');

const argv = process.argv.slice(2), sep = argv.indexOf('--');
let idle = 120, cachePath, seedPath, extraName, catalogPath, extrasConfig;
function fatal(text) { console.error('idle-bridge: ' + text); process.exit(2); }
// Windows PowerShell 5.1 writes UTF-8 with a BOM (Set-Content -Encoding UTF8); JSON.parse rejects it.
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const optionEnd = sep < 0 ? argv.length : sep;
for (let i = 0; i < optionEnd; i++) {
  if (argv[i] === '--idle') idle = Number(argv[++i]);
  else if (argv[i] === '--cache') cachePath = argv[++i];
  else if (argv[i] === '--seed') seedPath = argv[++i];
  else if (argv[i] === '--extra') extraName = argv[++i];
  else if (argv[i] === '--catalog') catalogPath = argv[++i];
  else if (argv[i] === '--extras-config') extrasConfig = argv[++i];
  else fatal('unknown option');
}
if (!extraName && (sep < 0 || !argv[sep + 1])) {
  fatal('expected [--idle seconds] [--cache path] [--seed path] -- executable args, or --extra name --catalog path');
}
if (!Number.isFinite(idle) || idle < 1) fatal('idle must be at least one second');
const command = extraName ? null : argv[sep + 1], args = extraName ? [] : argv.slice(sep + 2);
// On-demand package (catalog entry): resolved to a real command only when a call needs it.
let extra = null;
if (extraName) {
  if (!catalogPath) fatal('--extra needs --catalog');
  let catalog;
  try { catalog = readJson(catalogPath); } catch (e) { fatal('catalog unreadable: ' + e.message); }
  const entry = catalog.servers && catalog.servers[extraName];
  if (!entry || !entry.folder || !entry.detect || !entry.command || !/^[a-f0-9]{64}$/i.test(entry.sha256 || '')) {
    fatal('catalog has no valid entry for ' + extraName);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(entry.folder)) fatal('invalid folder name in catalog: ' + entry.folder);
  const url = entry.url || new URL(entry.asset, catalog.baseUrl).href;
  extra = { name: extraName, entry, url };
}
let seed = {};
if (seedPath) {
  try { seed = readJson(seedPath) || {}; } catch { seed = {}; }
}
// Invalidate metadata on configuration, environment, or executable/entrypoint changes.
const stamps = extra ? [] : [command, ...args.filter(p => /\.(?:c?js|mjs)$/i.test(p))].map(p => {
  try { const s = fs.statSync(p); return [p, s.size, s.mtimeMs]; } catch { return [p]; }
});
const fingerprint = crypto.createHash('sha256')
  .update(JSON.stringify([command, args, stamps, extra && extra.entry, process.env])).digest('hex');
// entries: verified for this fingerprint. stale: from an older fingerprint (or
// invalidated by list_changed) - served only while no server runs, then refreshed.
let cache = { fingerprint, entries: {}, stale: {} };
try {
  const saved = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  const entries = saved.entries && typeof saved.entries === 'object' ? saved.entries : {};
  const stale = saved.stale && typeof saved.stale === 'object' ? saved.stale : {};
  if (saved.fingerprint === fingerprint) cache = { fingerprint, entries, stale };
  else cache = { fingerprint, entries: {}, stale: { ...stale, ...entries } };
} catch { /* cold start */ }
function persist() {
  if (!cachePath) return;
  try {
    fs.writeFileSync(cachePath + '.tmp', JSON.stringify(cache), { mode: 0o600 });
    fs.renameSync(cachePath + '.tmp', cachePath);
  } catch (e) { console.error('idle-bridge: metadata cache unavailable: ' + e.code); }
}
const send = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const error = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32603, message } });
let generation = null, starting = null, stopping = Promise.resolve(), timer;
let initParams, closing = false, serial = 0;
let upstreamRequests = 0;
const lists = new Set(['tools/list', 'resources/list', 'resources/templates/list', 'prompts/list']);
const keyFor = msg => JSON.stringify([initParams, msg.method, msg.params || {}]);
// List methods belong to a capability. A client may ask for a list the server never
// advertised (mcp-superassistant-proxy asks every server for resources/list at startup);
// that answer is an error, which is never cached, so it would wake the server every time.
const capabilityOf = { 'tools/list': 'tools', 'resources/list': 'resources',
  'resources/templates/list': 'resources', 'prompts/list': 'prompts' };
function knownInitResult() {
  if (generation?.initResult) return generation.initResult;
  const key = keyFor({ method: 'initialize', params: initParams });
  return cache.entries[key] || cache.stale[key] || seed.initialize;
}
function write(g, msg) {
  if (!g.proc.stdin.destroyed) g.proc.stdin.write(JSON.stringify(msg) + '\n');
}
function arm() {
  clearTimeout(timer);
  const g = generation;
  if (!g || !g.ready || g.pending.size || g.reverse.size || upstreamRequests || closing) return;
  timer = setTimeout(() => { stop(g); }, idle * 1000);
}
function finish(g, message) {
  clearTimeout(g.initTimer);
  if (generation === g) { generation = null; clearTimeout(timer); }
  for (const request of g.pending.values()) request.reject(new Error(message));
  g.pending.clear();
  g.rejectInit(new Error(message));
}
function stop(g) {
  if (!g || g.stopped) return stopping;
  g.stopped = true;
  finish(g, 'server stopped; session state was reset');
  // Serialize teardown and wake-up so an old exit cannot clear a new child.
  stopping = new Promise(resolve => {
    if (!g.proc.pid) return resolve();
    if (process.platform === 'win32') {
      const killer = spawn('taskkill.exe', ['/PID', String(g.proc.pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore' });
      killer.once('error', resolve);
      killer.once('exit', resolve);
    } else {
      try { process.kill(-g.proc.pid, 'SIGKILL'); } catch { g.proc.kill('SIGKILL'); }
      if (g.proc.exitCode !== null || g.proc.signalCode !== null) resolve();
      else g.proc.once('exit', resolve);
    }
  });
  return stopping;
}
function rpc(g, msg) {
  return new Promise((resolve, reject) => {
    const id = 'idle-' + (++serial);
    g.pending.set(id, { resolve, reject, originalId: msg.id });
    clearTimeout(timer);
    write(g, { ...msg, id });
  });
}
function childMessage(g, line) {
  if (generation !== g) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (Object.hasOwn(msg, 'id') && !msg.method) {
    const p = g.pending.get(msg.id);
    if (p) { g.pending.delete(msg.id); p.resolve(msg); arm(); }
  } else if (msg.method && Object.hasOwn(msg, 'id')) {
    const id = 'idle-server-' + (++serial);
    g.reverse.set(id, msg.id);
    clearTimeout(timer);
    send({ ...msg, id });
  } else if (msg.method) {
    if (msg.method.endsWith('/list_changed')) {
      // Keep the old lists for the next cold startup; while running, ask the server.
      cache.stale = { ...cache.stale, ...cache.entries }; cache.entries = {}; persist();
    }
    send(msg);
  }
}
// ---------------- on-demand install (catalog extras) ----------------
class UserFacing extends Error {}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function installDir() {
  try {
    const saved = readJson(extrasConfig);
    if (saved && typeof saved.installDir === 'string' && saved.installDir.trim()) return saved.installDir.trim();
  } catch { /* not set yet */ }
  return (process.env.MCPA_EXTRAS_DIR || '').trim();
}
function extraFolder() {
  const dir = installDir();
  return dir ? path.join(dir, extra.entry.folder) : null;
}
function extraInstalled() {
  const folder = extraFolder();
  return !!folder && fs.existsSync(path.join(folder, extra.entry.detect));
}
const mb = n => (n / 1048576).toFixed(1) + ' MB';
let install = null;   // { promise, received, total }
function fetchTo(url, file, state, redirects = 0) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const hash = crypto.createHash('sha256');
    const finishStream = (input) => {
      const out = fs.createWriteStream(file);
      input.on('data', chunk => { hash.update(chunk); state.received += chunk.length; });
      input.on('error', reject);
      out.on('error', reject);
      out.on('finish', () => resolve(hash.digest('hex')));
      input.pipe(out);
    };
    if (u.protocol === 'file:') { finishStream(fs.createReadStream(fileURLToPath(u))); return; }
    const lib = u.protocol === 'https:' ? https : u.protocol === 'http:' ? http : null;
    if (!lib) { reject(new Error('unsupported download URL: ' + u.protocol)); return; }
    const req = lib.get(u, { headers: { 'User-Agent': 'MCP-A-idle-bridge' } }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects >= 8) { reject(new Error('too many redirects')); return; }
        const next = new URL(res.headers.location, u);
        if (u.protocol === 'https:' && next.protocol !== 'https:') { reject(new Error('redirect away from HTTPS refused')); return; }
        fetchTo(next.href, file, state, redirects + 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode + ' for ' + u.href)); return; }
      const length = Number(res.headers['content-length']);
      if (length > 0) state.total = length;
      finishStream(res);
    });
    req.setTimeout(60000, () => req.destroy(new Error('download stalled (no data for 60 s)')));
    req.on('error', reject);
  });
}
function unzip(zip, dest) {
  return new Promise((resolve, reject) => {
    const win = process.platform === 'win32';
    const tool = win ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'unzip';
    const toolArgs = win ? ['-xf', zip, '-C', dest] : ['-q', '-o', zip, '-d', dest];
    const p = spawn(tool, toolArgs, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', d => { err += d; });
    p.once('error', e => reject(new Error('cannot unpack (' + tool + '): ' + e.code)));
    p.once('exit', code => code === 0 ? resolve() : reject(new Error('unpack failed (' + code + '): ' + err.slice(0, 300))));
  });
}
async function runInstall(dir, folder, state) {
  const { entry } = extra;
  fs.mkdirSync(dir, { recursive: true });
  const zip = path.join(dir, '.' + entry.folder + '.download.zip');
  const stage = path.join(dir, '.' + entry.folder + '.unpack');
  try {
    console.error('idle-bridge: downloading ' + extra.name + ' from ' + extra.url);
    const digest = await fetchTo(extra.url, zip, state);
    if (digest.toLowerCase() !== entry.sha256.toLowerCase()) {
      throw new Error('checksum mismatch (expected ' + entry.sha256.slice(0, 12) + '..., got ' + digest.slice(0, 12) + '...) - file was not installed');
    }
    fs.rmSync(stage, { recursive: true, force: true });
    fs.mkdirSync(stage, { recursive: true });
    await unzip(zip, stage);
    if (!fs.existsSync(path.join(stage, entry.detect))) throw new Error('package does not contain ' + entry.detect);
    fs.writeFileSync(path.join(stage, '.mcpa-extra.json'), JSON.stringify({
      name: extra.name, version: entry.version, sha256: entry.sha256, url: extra.url,
      installedAt: new Date().toISOString() }, null, 2));
    if (fs.existsSync(folder)) fs.cpSync(stage, folder, { recursive: true, force: true });
    else fs.renameSync(stage, folder);
    console.error('idle-bridge: installed ' + extra.name + ' into ' + folder);
  } finally {
    fs.rmSync(zip, { force: true });
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
async function prepareExtra() {
  const { entry, name } = extra;
  const dir = installDir();
  if (!dir) {
    throw new UserFacing(
      'MCP-A: the "' + name + '" tools (' + (entry.title || name) + ') are not installed on this PC yet, ' +
      'and no storage folder for downloaded MCP packages is set.\n' +
      'AI agent: ask the user which folder MCP-A should store downloaded MCP packages in ' +
      '(suggest a folder on a non-system drive if the PC has one, e.g. D:\\MCP-A extras). ' +
      'Do not pick one yourself. Then save it as JSON {"installDir": "<folder>"} in the file ' +
      extrasConfig + ' and call this tool again. About ' + mb(entry.size || 0) + ' will be downloaded from ' + extra.url + '.');
  }
  if (!path.isAbsolute(dir)) throw new UserFacing('MCP-A: installDir must be an absolute path (got "' + dir + '"); fix ' + extrasConfig + '.');
  const folder = path.join(dir, entry.folder);
  if (!fs.existsSync(path.join(folder, entry.detect))) {
    if (!install) {
      const state = { received: 0, total: entry.size || 0 };
      install = { state, error: null, done: false };
      install.promise = runInstall(dir, folder, state).then(
        () => { install.done = true; },
        e => { install.error = e; });
    }
    const current = install;
    const budget = (Number(process.env.MCPA_EXTRAS_WAIT_SECONDS) || 45) * 1000;
    await Promise.race([current.promise, delay(budget)]);
    if (current.error) {
      install = null;   // the next call tries again
      throw new UserFacing('MCP-A: downloading the "' + name + '" package failed: ' + current.error.message +
        '\nCall the tool again to retry. If it keeps failing, check the internet connection of the PC.');
    }
    if (!current.done) {
      const s = current.state;
      const pct = s.total ? Math.min(99, Math.floor(s.received * 100 / s.total)) + '%, ' : '';
      throw new UserFacing('MCP-A: the "' + name + '" tools are being downloaded for first use (' + pct +
        mb(s.received) + (s.total ? ' of ' + mb(s.total) : '') + ') into ' + folder +
        '.\nCall this tool again in about a minute - the download continues in the background.');
    }
    install = null;
  }
  const subst = v => String(v).replace(/\{node\}/g, process.execPath).replace(/\{folder\}/g, folder);
  let target = subst(entry.command);
  if (!path.isAbsolute(target)) target = path.join(folder, target);
  return {
    command: target,
    args: (entry.args || []).map(subst),
    cwd: folder,
    env: { ...process.env, ...(entry.env || {}) }
  };
}
async function ensure() {
  if (generation?.ready) return generation;
  if (starting) return starting;
  starting = (async () => {
    await stopping;
    if (closing) throw new Error('bridge closing');
    const target = extra ? await prepareExtra() : { command, args };
    if (closing) throw new Error('bridge closing');
    const proc = spawn(target.command, target.args, {
      stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
      detached: process.platform !== 'win32',
      ...(target.cwd ? { cwd: target.cwd } : {}), ...(target.env ? { env: target.env } : {})
    });
    const g = { proc, pending: new Map(), reverse: new Map(), ready: false, stopped: false };
    generation = g;
    const failed = new Promise((_, reject) => { g.rejectInit = reject; });
    // Attach the rejection handler before any asynchronous spawn errors.
    failed.catch(() => {});
    readline.createInterface({ input: proc.stdout, crlfDelay: Infinity })
      .on('line', line => childMessage(g, line));
    proc.stdin.on('error', () => { stop(g); });
    proc.once('error', e => { finish(g, 'server could not start: ' + e.code); });
    proc.once('exit', () => { finish(g, 'server exited'); });
    g.initTimer = setTimeout(() => { stop(g); }, 30000);
    try {
      const response = await Promise.race([
        rpc(g, { jsonrpc: '2.0', method: 'initialize', params: initParams }), failed
      ]);
      if (response.error || !response.result) throw new Error('server rejected initialize');
      g.initResult = response.result;
      clearTimeout(g.initTimer);
      write(g, { jsonrpc: '2.0', method: 'notifications/initialized' });
      g.ready = true;
      const initKey = keyFor({ method: 'initialize', params: initParams });
      cache.entries[initKey] = response.result;
      delete cache.stale[initKey];
      persist();
      arm();
      refreshStale(g);
      return g;
    } catch (e) { await stop(g); throw e; }
  })();
  try { return await starting; } finally { starting = null; }
}
// After a real call woke the server, re-check lists that were served from stale
// metadata and tell the client if they changed.
function refreshStale(g) {
  const current = JSON.stringify(initParams);
  for (const key of Object.keys(cache.stale)) {
    let parsed;
    try { parsed = JSON.parse(key); } catch { delete cache.stale[key]; continue; }
    const [params, method, listParams] = parsed;
    if (!lists.has(method) || JSON.stringify(params) !== current) continue;
    rpc(g, { jsonrpc: '2.0', method, params: listParams }).then(response => {
      if (!response.result || !Object.hasOwn(cache.stale, key)) return;
      const changed = JSON.stringify(response.result) !== JSON.stringify(cache.stale[key]);
      cache.entries[key] = response.result;
      delete cache.stale[key];
      persist();
      if (changed) {
        const kind = method.startsWith('resources/') ? 'resources' : method.split('/')[0];
        send({ jsonrpc: '2.0', method: 'notifications/' + kind + '/list_changed' });
      }
    }, () => { /* server stopped; keep stale for next time */ });
  }
}
async function handle(msg) {
  if (!msg || msg.jsonrpc !== '2.0') return;
  if (!msg.method) {
    const g = generation;
    if (g?.reverse.has(msg.id)) {
      const id = g.reverse.get(msg.id); g.reverse.delete(msg.id);
      write(g, { ...msg, id }); arm();
    }
    return;
  }
  const request = Object.hasOwn(msg, 'id');
  if (!request) {
    // Handshake/liveness notifications MUST NOT wake a sleeping server.
    if (msg.method === 'notifications/initialized') return;
    const g = generation;
    if (g?.ready) {
      if (msg.method === 'notifications/cancelled') {
        const entry = [...g.pending].find(([, p]) => p.originalId === msg.params?.requestId);
        if (entry) write(g, { ...msg, params: { ...msg.params, requestId: entry[0] } });
      } else write(g, msg);
    }
    return;
  }
  if (msg.method === 'ping') { send({ jsonrpc: '2.0', id: msg.id, result: {} }); return; }
  if (msg.method === 'initialize') initParams = msg.params;
  if (!initParams) { error(msg.id, 'initialize required'); return; }
  if (lists.has(msg.method)) {
    const caps = knownInitResult()?.capabilities;
    if (caps && typeof caps === 'object' && !caps[capabilityOf[msg.method]]) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }); return;
    }
  }
  const cacheable = msg.method === 'initialize' || lists.has(msg.method);
  const key = keyFor(msg);
  if (cacheable && Object.hasOwn(cache.entries, key)) {
    send({ jsonrpc: '2.0', id: msg.id, result: cache.entries[key] }); return;
  }
  // Outdated metadata keeps a sleeping server asleep (e.g. at bridge startup).
  if (cacheable && Object.hasOwn(cache.stale, key) && !generation && !starting) {
    send({ jsonrpc: '2.0', id: msg.id, result: cache.stale[key] }); return;
  }
  // Shipped metadata: discovery must not start (or download) a server nobody has used yet.
  // It is kept as outdated metadata, so the first real call re-checks it.
  const plain = msg.method === 'initialize' || !msg.params || Object.keys(msg.params).length === 0;
  if (cacheable && plain && Object.hasOwn(seed, msg.method) && !generation && !starting) {
    cache.stale[key] = seed[msg.method]; persist();
    send({ jsonrpc: '2.0', id: msg.id, result: seed[msg.method] }); return;
  }
  if (cacheable && extra && !generation && !starting && !extraInstalled()) {
    // Not installed and nothing shipped: answer minimally instead of downloading at startup.
    const empty = msg.method === 'initialize'
      ? { protocolVersion: initParams.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: extra.name, version: String(extra.entry.version || '0') } }
      : { [msg.method.split('/')[0] === 'resources' && msg.method.includes('templates') ? 'resourceTemplates' : msg.method.split('/')[0]]: [] };
    send({ jsonrpc: '2.0', id: msg.id, result: empty }); return;
  }
  upstreamRequests++;
  clearTimeout(timer);
  try {
    const g = await ensure();
    const response = msg.method === 'initialize'
      ? { jsonrpc: '2.0', result: g.initResult } : await rpc(g, msg);
    if (cacheable && response.result) {
      cache.entries[key] = response.result; delete cache.stale[key]; persist();
    }
    send({ ...response, id: msg.id });
  } catch (e) {
    // Install problems reach the agent as readable tool output, not as a protocol error.
    if (e instanceof UserFacing && msg.method === 'tools/call') {
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: e.message }], isError: true } });
    } else error(msg.id, e.message);
  }
  finally { upstreamRequests--; arm(); }
}
readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  try { handle(JSON.parse(line)).catch(e => console.error('idle-bridge: ' + e.message)); }
  catch { /* malformed input is not MCP */ }
});
async function shutdown() {
  if (closing) return;
  closing = true; clearTimeout(timer);
  await stop(generation); await stopping;
  process.exit(0);
}
process.stdin.on('end', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
