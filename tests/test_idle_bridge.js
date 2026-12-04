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
