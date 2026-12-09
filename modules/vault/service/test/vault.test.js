import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openVault } from '../lib/store.js';
import { createApp } from '../server.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-'));
const SYNTH = 'synthetic-secret-0123456789';

test('values are encrypted at rest; titles, tags and field names are searchable', () => {
  const dir = tmp();
  const file = path.join(dir, 'v.sqlite');
  const v = openVault({ file, key: randomBytes(32) });
  const e = v.add({ title: 'Example API', tags: ['Work', 'api'], fields: [{ label: 'User', value: 'demo', secret: false }, { label: 'API key', value: SYNTH }] }, 'tester');
  v.add({ title: 'Other site', fields: [{ label: 'Password', value: 'x' }] }, 'tester');
  v.close();
  const raw = fs.readFileSync(file);
  assert.ok(!raw.includes(SYNTH), 'secret value not in the database file');
  const v2 = openVault({ file, key: fs.existsSync(file) && randomBytes(32) });
  assert.throws(() => v2.get(e.id), /Unsupported state|auth/i, 'a wrong key cannot decrypt');
  v2.close();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('CRUD, search and audit', () => {
  const v = openVault({ file: path.join(tmp(), 'v.sqlite'), key: randomBytes(32) });
  const a = v.add({ title: 'Cloudflare', tags: ['dns'], fields: [{ label: 'API token', value: SYNTH }] }, 'me');
  v.add({ title: 'Zoho mail', fields: [{ label: 'App password', value: 'p' }] }, 'me');
  assert.deepEqual(v.search('cloud').map((e) => e.title), ['Cloudflare']);
  assert.deepEqual(v.search('dns token').map((e) => e.title), ['Cloudflare'], 'tags and field names match');
  assert.deepEqual(v.search('password').map((e) => e.title), ['Zoho mail']);
  assert.equal(v.search(SYNTH).length, 0, 'values are not searchable');
  assert.ok(!JSON.stringify(v.search('')).includes(SYNTH), 'search results carry no values');
  assert.equal(v.get(a.id).fields[0].value, SYNTH);
  const u = v.update(a.id, { title: 'Cloudflare DNS' }, 'me');
  assert.equal(u.title, 'Cloudflare DNS');
  assert.equal(v.get(a.id).fields[0].value, SYNTH, 'fields kept when not given');
  v.update(a.id, { fields: [{ label: 'API token', value: 'new' }, { label: 'Zone', value: 'z', secret: false }] }, 'me');
  assert.deepEqual(v.get(a.id).fields, [{ label: 'API token', value: 'new', secret: true }, { label: 'Zone', value: 'z', secret: false }]);
  v.remove(a.id, 'me');
  assert.throws(() => v.get(a.id), /No entry/);
  const actions = v.audit().map((r) => r.action).reverse();
  assert.deepEqual(actions, ['add', 'add', 'view', 'update', 'view', 'update', 'view', 'delete']);
  assert.ok(!JSON.stringify(v.audit()).includes(SYNTH) && !JSON.stringify(v.audit()).includes('new'), 'audit has no values');
  assert.throws(() => v.add({ title: '', fields: [{ label: 'a', value: 'b' }] }), /Title/);
  assert.throws(() => v.add({ title: 't', fields: [] }), /fields/);
  assert.throws(() => v.add({ title: 't', fields: [{ label: 'a', value: ' ' }] }), /no value/);
});

function caller(handler, token) {
  return (method, url, { tok = token, body, user = 'tester' } = {}) => new Promise((resolve) => {
    const req = Object.assign((async function* () { if (body) yield Buffer.from(JSON.stringify(body)); })(), { method, url, headers: { 'x-vault-token': tok, 'content-type': 'application/json', 'x-grafana-user': user } });
    const res = { status: 0, headers: {}, writeHead(s, h) { this.status = s; this.headers = h; }, end(b) { resolve({ status: this.status, headers: this.headers, body: JSON.parse(b) }); } };
    handler(req, res);
  });
}

test('HTTP API needs the token, never caches, and audits the Grafana user', async () => {
  const v = openVault({ file: path.join(tmp(), 'v.sqlite'), key: randomBytes(32) });
  const T = 'k'.repeat(48);
  const call = caller(createApp({ token: T, vault: v, log: {} }), T);
  assert.equal((await call('GET', '/api/entries', { tok: 'nope' })).status, 401);
  const made = await call('POST', '/api/entries', { body: { title: 'Server', fields: [{ label: 'Password', value: SYNTH }] } });
  assert.equal(made.status, 201);
  const list = await call('GET', '/api/entries?q=serv');
  assert.equal(list.body.entries.length, 1);
  assert.ok(!JSON.stringify(list.body).includes(SYNTH));
  const one = await call('GET', `/api/entries/${made.body.entry.id}`);
  assert.equal(one.body.entry.fields[0].value, SYNTH);
  assert.equal(one.headers['Cache-Control'], 'no-store');
  assert.equal((await call('PUT', `/api/entries/${made.body.entry.id}`, { body: { title: '' } })).status, 400);
  assert.equal((await call('DELETE', `/api/entries/${made.body.entry.id}`)).status, 200);
  assert.equal((await call('GET', `/api/entries/${made.body.entry.id}`)).status, 404);
  assert.ok(v.audit().every((r) => r.actor === 'grafana:tester'));
});

test('MCP server speaks JSON-RPC over stdio and performs CRUD', async () => {
  const dir = tmp();
  const keyFile = path.join(dir, 'key');
  fs.writeFileSync(keyFile, randomBytes(32).toString('base64'));
  const db = path.join(dir, 'v.sqlite');
  const child = spawn(process.execPath, [new URL('../mcp.js', import.meta.url).pathname], { env: { PATH: process.env.PATH, VAULT_DB: db, VAULT_KEY_FILE: keyFile }, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); pending.get(m.id)?.(m); } });
  let n = 0;
  const rpc = (method, params) => new Promise((r) => { const id = ++n; pending.set(id, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const tool = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); return { ...r.result, data: r.result.isError ? null : JSON.parse(r.result.content[0].text) }; };
  try {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'yousuf-vault');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    assert.deepEqual((await rpc('tools/list')).result.tools.map((t) => t.name), ['search', 'get', 'add', 'update', 'delete']);
    const added = (await tool('add', { title: 'Synthetic', fields: [{ label: 'Token', value: SYNTH }] })).data.entry;
    assert.ok(!JSON.stringify((await tool('search', { query: 'synth' })).data).includes(SYNTH));
    assert.equal((await tool('get', { id: added.id })).data.entry.fields[0].value, SYNTH);
    assert.equal((await tool('update', { id: added.id, tags: ['x'] })).data.entry.tags[0], 'x');
    assert.equal((await tool('get', { id: 'missing' })).isError, true);
    await tool('delete', { id: added.id });
    assert.equal((await tool('search', {})).data.entries.length, 0);
  } finally { child.stdin.end(); await new Promise((r) => child.on('exit', r)); }
  const audit = new DatabaseSync(db).prepare('SELECT actor, action FROM audit').all();
  assert.ok(audit.length && audit.every((r) => r.actor === 't'), 'without a setting, the client name from initialize is recorded');
});

test('MCP audit name: --agent wins over the client name; VAULT_AGENT works too', async () => {
  const dir = tmp();
  const keyFile = path.join(dir, 'key');
  fs.writeFileSync(keyFile, randomBytes(32).toString('base64'));
  const db = path.join(dir, 'v.sqlite');
  const run = (args, env = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [new URL('../mcp.js', import.meta.url).pathname, ...args], { env: { PATH: process.env.PATH, VAULT_DB: db, VAULT_KEY_FILE: keyFile, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; if (out.split('\n').filter(Boolean).length >= 2) child.stdin.end(); });
    child.on('exit', resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '1' } } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search', arguments: {} } }) + '\n');
  });
  await run(['--agent', 'codex']);
  await run([], { VAULT_AGENT: 'hermes' });
  await run([]);
  const actors = new DatabaseSync(db).prepare('SELECT actor FROM audit ORDER BY rowid').all().map((r) => r.actor);
  assert.deepEqual(actors, ['codex', 'hermes', 'claude-code']);
});
