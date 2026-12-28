'use strict';
// windows/extras/catalog.json sanity: every entry is pinned, has a seed and a safe folder name.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const catalog = JSON.parse(fs.readFileSync(path.join(root, 'windows/extras/catalog.json'), 'utf8'));
const fail = m => { console.error('extras catalog: ' + m); process.exit(1); };
if (!/^https:\/\/github\.com\/Hau04\/MCP-A\/releases\/download\/extras-v\d+\/$/.test(catalog.baseUrl)) fail('baseUrl must be an MCP-A extras release');
for (const [name, e] of Object.entries(catalog.servers)) {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) fail('bad name ' + name);
  if (!/^[a-f0-9]{64}$/.test(e.sha256)) fail(name + ': sha256 missing');
  if (!(e.size > 0)) fail(name + ': size missing');
  if (!/^[A-Za-z0-9._-]+$/.test(e.folder)) fail(name + ': bad folder');
  for (const k of ['asset', 'detect', 'command', 'title', 'version']) if (!e[k]) fail(name + ': ' + k + ' missing');
  const seed = JSON.parse(fs.readFileSync(path.join(root, 'windows/extras/seeds', name + '.json'), 'utf8'));
  if (!seed.initialize || !seed['tools/list'] || !Array.isArray(seed['tools/list'].tools)) fail(name + ': seed incomplete');
}
execFileSync(process.execPath, ['--check', path.join(root, 'extras/gemini-mcp/server.mjs')], { stdio: 'inherit' });
console.log('extras catalog OK: ' + Object.keys(catalog.servers).join(', '));
