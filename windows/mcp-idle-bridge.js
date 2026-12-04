#!/usr/bin/env node
/* Lazy stdio MCP lifecycle adapter. Node built-ins only; stdout is JSON-RPC.
 * Only use for restart-safe servers: process/session state is NOT hibernated.
 * First discovery warms the metadata cache; later discovery need not spawn.
 * Outdated metadata is still served while the server sleeps (so startup never
 * launches it) and is refreshed the next time a real call starts the server.
 */
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const crypto = require('node:crypto');
const readline = require('node:readline');

const argv = process.argv.slice(2), sep = argv.indexOf('--');
let idle = 120, cachePath;
function fatal(text) { console.error('idle-bridge: ' + text); process.exit(2); }
if (sep < 0 || !argv[sep + 1]) fatal('expected [--idle seconds] [--cache path] -- executable args');
for (let i = 0; i < sep; i++) {
  if (argv[i] === '--idle') idle = Number(argv[++i]);
  else if (argv[i] === '--cache') cachePath = argv[++i];
  else fatal('unknown option');
}
if (!Number.isFinite(idle) || idle < 1) fatal('idle must be at least one second');
const command = argv[sep + 1], args = argv.slice(sep + 2);
// Invalidate metadata on configuration, environment, or executable/entrypoint changes.
const stamps = [command, ...args.filter(p => /\.(?:c?js|mjs)$/i.test(p))].map(p => {
  try { const s = fs.statSync(p); return [p, s.size, s.mtimeMs]; } catch { return [p]; }
});
const fingerprint = crypto.createHash('sha256').update(JSON.stringify([command, args, stamps, process.env])).digest('hex');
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
  return cache.entries[key] || cache.stale[key];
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
async function ensure() {
  if (generation?.ready) return generation;
  if (starting) return starting;
  starting = (async () => {
    await stopping;
    if (closing) throw new Error('bridge closing');
    const proc = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
      detached: process.platform !== 'win32'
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
  } catch (e) { error(msg.id, e.message); }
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
