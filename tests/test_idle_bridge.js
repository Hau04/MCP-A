'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const bridge = path.resolve(__dirname, '../windows/mcp-idle-bridge.js');
const fixture = path.resolve(__dirname, 'fixtures/idle-server.js');
const delay = ms => new Promise(r => setTimeout(r,ms));
function client(extra, target, env) {
  const proc = spawn(process.execPath, [bridge,...extra,'--',...target], {stdio:['pipe','pipe','pipe'], env:{...process.env,...env}});
  let id=0, stderr=''; const pending=new Map(); const notes=[];
  proc.stderr.on('data',d=>{stderr+=d;});
  readline.createInterface({input:proc.stdout}).on('line',line=>{
    const m=JSON.parse(line), p=pending.get(m.id);
    if(m.method && !Object.hasOwn(m,'id')) notes.push(m.method);
    if(p){pending.delete(m.id);clearTimeout(p.timer);p.resolve(m);}
  });
  return {
    proc, notes,
    notify(method){proc.stdin.write(JSON.stringify({jsonrpc:'2.0',method})+'\n');},
    request(method,params, customId){
      const n=customId ?? ++id;
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(new Error('request timeout '+method+' '+stderr)),10000);
        pending.set(n,{resolve,timer});
        proc.stdin.write(JSON.stringify({jsonrpc:'2.0',id:n,method,params})+'\n');
      });
    },
    close(){return new Promise(resolve=>{proc.once('exit',resolve);proc.stdin.end();});}
  };
}
const init={protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'test',version:'1'}};
test('cold discovery, idle release, cached discovery, wake, in-flight protection and warm restart', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mcpa-idle-'));
  const events=path.join(dir,'starts'), cache=path.join(dir,'cache.json');
  const opts=['--idle','1','--cache',cache], target=[process.execPath,fixture,events];
  let c=client(opts,target);
  try {
    assert.ok((await c.request('initialize',init)).result);
    c.notify('notifications/initialized');
    assert.equal((await c.request('tools/list')).result.tools[0].name,'test');
    const starts=()=>fs.readFileSync(events,'utf8').trim().split('\n');
    assert.equal(starts().length,1);
    await delay(1800);
    // The old process really exited (not merely hidden).
    assert.throws(()=>process.kill(Number(starts()[0]),0));
    await c.request('tools/list'); await c.request('ping');
    c.notify('notifications/initialized');
    await delay(100);
    assert.equal(starts().length,1);
    const result=await c.request('tools/call',{name:'test',arguments:{delay:1700}},0);
    assert.ok(result.result); assert.equal(result.id,0);
    assert.equal(starts().length,2);
    const [a,b]=await Promise.all([c.request('tools/call',{name:'test'}),c.request('tools/call',{name:'test'})]);
    assert.ok(a.result && b.result);
    await c.close();
    c=client(opts,target);
    await c.request('initialize',init); c.notify('notifications/initialized'); await c.request('tools/list');
    assert.equal(starts().length,2,'warm discovery must not start target');
    assert.ok((await c.request('tools/call',{name:'test'})).result);
    assert.equal(starts().length,3);
  } finally { await c.close(); }
});
test('spawn errors fail callers and allow retries without hanging',async()=>{
  const c=client(['--idle','1'],['mcpa-nonexistent-executable']);
  try {
    assert.ok((await c.request('initialize',init)).error);
    assert.ok((await c.request('tools/list')).error);
  } finally { await c.close(); }
});
test('rejected initialize is not treated as ready',async()=>{
  const c=client(['--idle','1'],[process.execPath,'-e',`require('readline').createInterface({input:process.stdin}).on('line',s=>{let m=JSON.parse(s);console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{code:-32603,message:'no'}}))})`]);
  try { assert.ok((await c.request('initialize',init)).error); }
  finally { await c.close(); }
});
test('outdated cache keeps startup asleep, then refreshes on the first real call',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mcpa-idle-'));
  const events=path.join(dir,'starts'), cache=path.join(dir,'cache.json');
  const opts=['--idle','1','--cache',cache], target=[process.execPath,fixture,events];
  const starts=()=>fs.existsSync(events)?fs.readFileSync(events,'utf8').trim().split('\n').length:0;
  let c=client(opts,target,{IDLE_FIXTURE_TOOL:'old'});
  await c.request('initialize',init); await c.request('tools/list'); await c.close();
  assert.equal(starts(),1);
  // A changed environment (or update) changes the fingerprint and the real tool list.
  c=client(opts,target,{IDLE_FIXTURE_TOOL:'new'});
  try {
    await c.request('initialize',init); c.notify('notifications/initialized');
    assert.equal((await c.request('tools/list')).result.tools[0].name,'old');
    await delay(200);
    assert.equal(starts(),1,'startup with outdated metadata must not launch the server');
    assert.ok((await c.request('tools/call',{name:'new'})).result);
    assert.equal(starts(),2);
    await delay(300);
    assert.ok(c.notes.includes('notifications/tools/list_changed'),'client told to reload tools');
    assert.equal((await c.request('tools/list')).result.tools[0].name,'new');
  } finally { await c.close(); }
  // The refreshed list is now verified: the next startup stays asleep and is current.
  c=client(opts,target,{IDLE_FIXTURE_TOOL:'new'});
  try {
    await c.request('initialize',init);
    assert.equal((await c.request('tools/list')).result.tools[0].name,'new');
    await delay(200);
    assert.equal(starts(),2);
  } finally { await c.close(); }
});
test('list_changed while running asks the server, and keeps old lists for the next startup',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mcpa-idle-'));
  const cache=path.join(dir,'cache.json');
  const server=`const rl=require('readline').createInterface({input:process.stdin});let n=0;
rl.on('line',s=>{const m=JSON.parse(s);if(!('id' in m))return;const r=x=>console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:x}));
if(m.method==='initialize')r({protocolVersion:m.params.protocolVersion,capabilities:{tools:{listChanged:true}},serverInfo:{name:'x',version:'1'}});
else if(m.method==='tools/list')r({tools:[{name:'v'+n,inputSchema:{type:'object'}}]});
else{n++;r({content:[]});console.log(JSON.stringify({jsonrpc:'2.0',method:'notifications/tools/list_changed'}));}});`;
  const c=client(['--idle','5','--cache',cache],[process.execPath,'-e',server]);
  try {
    await c.request('initialize',init);
    assert.equal((await c.request('tools/list')).result.tools[0].name,'v0');
    await c.request('tools/call',{name:'v0'});
    await delay(100);
    assert.equal((await c.request('tools/list')).result.tools[0].name,'v1');
  } finally { await c.close(); }
  const saved=JSON.parse(fs.readFileSync(cache,'utf8'));
  assert.ok(Object.keys(saved.entries).length+Object.keys(saved.stale).length>=2);
});
test('lists the server never advertised do not wake it (proxy asks resources/list at startup)',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mcpa-idle-'));
  const events=path.join(dir,'starts'), cache=path.join(dir,'cache.json');
  const opts=['--idle','1','--cache',cache], target=[process.execPath,fixture,events];
  const starts=()=>fs.existsSync(events)?fs.readFileSync(events,'utf8').trim().split('\n').length:0;
  // What mcp-superassistant-proxy sends to each server when the bridge starts.
  const proxyStartup=async c=>{
    assert.ok((await c.request('initialize',init)).result); c.notify('notifications/initialized');
    assert.ok((await c.request('tools/list')).result);
    const r=await c.request('resources/list',{});
    assert.equal(r.error?.code,-32601,'unsupported list answered like the server would');
  };
  let c=client(opts,target,{IDLE_FIXTURE_TOOL:'a'});
  try { await proxyStartup(c); } finally { await c.close(); }
  assert.equal(starts(),1,'first ever start learns the tools once');
  for (const tool of ['a','b']) {  // same settings, then changed settings (outdated cache)
    c=client(opts,target,{IDLE_FIXTURE_TOOL:tool});
    try { await proxyStartup(c); await delay(200); } finally { await c.close(); }
    assert.equal(starts(),1,'bridge startup must not wake the server ('+tool+')');
  }
  // Without any cached capabilities the request still goes to the real server.
  c=client(['--idle','1'],target);
  try { await c.request('initialize',init); assert.equal((await c.request('resources/list',{})).error?.code,-32601); }
  finally { await c.close(); }
});

// ---------------- on-demand extras (catalog download) ----------------
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (const b of buf) { c = (crc ^ b) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; }
  return (crc ^ 0xffffffff) >>> 0;
}
function storedZip(files) {   // minimal ZIP writer (no compression) - enough for tar.exe / unzip
  const parts = [], central = []; let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const n = Buffer.from(name), crc = crc32(data);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const head = Buffer.alloc(46); head.writeUInt32LE(0x02014b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(20, 6);
    head.writeUInt32LE(crc, 16); head.writeUInt32LE(data.length, 20); head.writeUInt32LE(data.length, 24);
    head.writeUInt16LE(n.length, 28); head.writeUInt32LE(offset, 42);
    parts.push(local, n, data); central.push(head, n); offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}
function extrasSetup(sha) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpa-extra-'));
  const zip = storedZip({ 'idle-server.js': fs.readFileSync(fixture), 'README.txt': Buffer.from('fixture') });
  fs.writeFileSync(path.join(dir, 'pkg.zip'), zip);
  const events = path.join(dir, 'starts');
  const catalog = path.join(dir, 'catalog.json');
  fs.writeFileSync(catalog, JSON.stringify({ baseUrl: pathToFileURL(dir).href + '/', servers: { demo: {
    title: 'Demo', version: '1', asset: 'pkg.zip', size: zip.length,
    sha256: sha || crypto.createHash('sha256').update(zip).digest('hex'),
    folder: 'demo-mcp', detect: 'idle-server.js', command: '{node}', args: ['{folder}/idle-server.js', events] } } }));
  const seed = path.join(dir, 'seed.json');
  fs.writeFileSync(seed, JSON.stringify({ initialize: { protocolVersion: '2024-11-05', capabilities: { tools: {} },
    serverInfo: { name: 'demo', version: '1' } }, 'tools/list': { tools: [{ name: 'test', inputSchema: { type: 'object' } }] } }));
  const config = path.join(dir, 'extras.json'), install = path.join(dir, 'store');
  const opts = ['--idle', '1', '--cache', path.join(dir, 'cache.json'), '--seed', seed,
    '--extra', 'demo', '--catalog', catalog, '--extras-config', config];
  return { dir, events, config, install, opts };
}
test('extras: discovery uses shipped metadata, first call asks for a folder, then downloads and runs', async () => {
  const s = extrasSetup();
  let c = client(s.opts, []);
  try {
    assert.equal((await c.request('initialize', init)).result.serverInfo.name, 'demo');
    c.notify('notifications/initialized');
    assert.equal((await c.request('tools/list')).result.tools[0].name, 'test');
    assert.ok(!fs.existsSync(s.events), 'discovery must not install or start anything');
    const ask = await c.request('tools/call', { name: 'test' });
    assert.equal(ask.result.isError, true);
    assert.match(ask.result.content[0].text, /ask the user/);
    assert.match(ask.result.content[0].text, /installDir/);
    // written the way Windows PowerShell 5.1 does it (UTF-8 with BOM)
    fs.writeFileSync(s.config, '\uFEFF' + JSON.stringify({ installDir: s.install }));
    const ran = await c.request('tools/call', { name: 'test' });
    assert.ok(!ran.result.isError, JSON.stringify(ran));
    assert.ok(fs.existsSync(path.join(s.install, 'demo-mcp', 'idle-server.js')));
    const marker = JSON.parse(fs.readFileSync(path.join(s.install, 'demo-mcp', '.mcpa-extra.json'), 'utf8'));
    assert.equal(marker.name, 'demo');
    assert.equal(fs.readdirSync(s.install).filter(n => n.startsWith('.')).length, 0, 'no leftovers');
    assert.equal(fs.readFileSync(s.events, 'utf8').trim().split('\n').length, 1);
    await c.close();
    // installed now: a new bridge starts the local copy without downloading again
    fs.rmSync(path.join(s.dir, 'pkg.zip'));
    c = client(s.opts, []);
    await c.request('initialize', init);
    assert.ok(!(await c.request('tools/call', { name: 'test' })).result.isError);
  } finally { await c.close(); }
});
test('extras: a checksum mismatch installs nothing and reports the error', async () => {
  const s = extrasSetup('0'.repeat(64));
  fs.writeFileSync(s.config, JSON.stringify({ installDir: s.install }));
  const c = client(s.opts, []);
  try {
    await c.request('initialize', init);
    const r = await c.request('tools/call', { name: 'test' });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /checksum mismatch/);
    assert.ok(!fs.existsSync(path.join(s.install, 'demo-mcp')));
    assert.ok(!fs.existsSync(s.events));
  } finally { await c.close(); }
});
test('extras: not installed and no shipped metadata answers discovery without downloading', async () => {
  const s = extrasSetup();
  const opts = s.opts.filter((v, i, a) => v !== '--seed' && a[i - 1] !== '--seed');
  fs.writeFileSync(s.config, JSON.stringify({ installDir: s.install }));
  const c = client(opts, []);
  try {
    assert.ok((await c.request('initialize', init)).result.capabilities.tools);
    assert.deepEqual((await c.request('tools/list')).result.tools, []);
    assert.ok(!fs.existsSync(path.join(s.install, 'demo-mcp')));
  } finally { await c.close(); }
});
test('extras: a slow download returns progress, continues in the background, then runs', async () => {
  const s = extrasSetup();
  const zip = fs.readFileSync(path.join(s.dir, 'pkg.zip'));
  const http = require('node:http');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Length': zip.length });
    res.write(zip.subarray(0, 10));
    setTimeout(() => res.end(zip.subarray(10)), 1800);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const catalog = JSON.parse(fs.readFileSync(path.join(s.dir, 'catalog.json'), 'utf8'));
  catalog.baseUrl = `http://127.0.0.1:${server.address().port}/`;
  fs.writeFileSync(path.join(s.dir, 'catalog.json'), JSON.stringify(catalog));
  fs.writeFileSync(s.config, JSON.stringify({ installDir: s.install }));
  const c = client(s.opts, [], { MCPA_EXTRAS_WAIT_SECONDS: '1' });
  try {
    await c.request('initialize', init);
    const first = await c.request('tools/call', { name: 'test' });
    assert.equal(first.result.isError, true);
    assert.match(first.result.content[0].text, /being downloaded/);
    await delay(1500);
    const second = await c.request('tools/call', { name: 'test' });
    assert.ok(!second.result.isError, JSON.stringify(second));
  } finally { await c.close(); server.close(); }
});
