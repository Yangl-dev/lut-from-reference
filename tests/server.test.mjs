import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const talk = (...messages) => {
  const r = spawnSync(process.execPath, [path.join(root, 'server/index.js')], { input: messages.map((m) => `${JSON.stringify(m)}\n`).join(''), encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  return r.stdout.trim().split('\n').map((l) => JSON.parse(l));
};
const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };

test('current protocol: discover, list, call', () => {
  const [discover, list, call] = talk(
    { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { _meta, name: 'make_lut', arguments: { reference: '/no/such/file.jpg' } } },
  );
  assert.deepEqual(discover.result.supportedVersions, ['2026-07-28']);
  assert.deepEqual(list.result.tools.map((t) => t.name), ['make_lut', 'preview_lut']);
  assert.equal(call.result.resultType, 'complete');
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /was not found/);
});

test('older protocol: initialize handshake', () => {
  const [hello, list] = talk(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  );
  assert.equal(hello.result.protocolVersion, '2025-06-18');
  assert.equal(list.result.tools.length, 2);
});

test('protocol errors use the codes from the specification', () => {
  const [version, missing, method] = talk(
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { ..._meta, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'prompts/list', params: { _meta } },
  );
  assert.equal(version.error.code, -32022);
  assert.equal(missing.error.code, -32602);
  assert.equal(method.error.code, -32601);
});

test('nothing in the tool can reach the network', () => {
  const files = ['server', 'skills'].flatMap(function walk(d) {
    return fs.readdirSync(path.join(root, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : /\.m?js$/.test(e.name) ? [`${d}/${e.name}`] : []));
  });
  assert.ok(files.length > 8);
  const allowed = new Set(['node:fs', 'node:os', 'node:path', 'node:process', 'node:zlib', 'node:url', 'node:child_process']);
  for (const f of files) {
    const code = fs.readFileSync(path.join(root, f), 'utf8');
    for (const [, name] of code.matchAll(/(?:from|import|import\()\s*['"]([^'"]+)['"]/g)) assert.ok(name.startsWith('.') || allowed.has(name), `${f} imports ${name}`);
    assert.doesNotMatch(code, /\bfetch\s*\(|WebSocket|XMLHttpRequest|EventSource|sendBeacon|\brequire\s*\(|NSURL(Session|Connection|Request|Download)|URLWithString|ContentsOfURL|doShellScript/, f);
  }
});
