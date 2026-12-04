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
function client(extra, target) {
  const proc = spawn(process.execPath, [bridge,...extra,'--',...target], {stdio:['pipe','pipe','pipe']});
  let id=0, stderr=''; const pending=new Map();
  proc.stderr.on('data',d=>{stderr+=d;});
  readline.createInterface({input:proc.stdout}).on('line',line=>{
    const m=JSON.parse(line), p=pending.get(m.id);
    if(p){pending.delete(m.id);clearTimeout(p.timer);p.resolve(m);}
  });
  return {
    proc,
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
