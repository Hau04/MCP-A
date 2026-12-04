'use strict';
const fs = require('node:fs');
const readline = require('node:readline');
fs.appendFileSync(process.argv[2], process.pid + '\n');
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
readline.createInterface({input: process.stdin}).on('line', async line => {
  const m = JSON.parse(line);
  if (!Object.hasOwn(m, 'id')) return;
  if (m.method === 'initialize') send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}});
  else if (m.method === 'tools/list') send({jsonrpc:'2.0',id:m.id,result:{tools:[{name:process.env.IDLE_FIXTURE_TOOL||'test',inputSchema:{type:'object'}}]}});
  else if (m.method === 'tools/call') {
    if (m.params?.arguments?.delay) await new Promise(r => setTimeout(r, m.params.arguments.delay));
    send({jsonrpc:'2.0',id:m.id,result:{content:[{type:'text',text:String(process.pid)}]}});
  } else send({jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'unsupported'}});
});
