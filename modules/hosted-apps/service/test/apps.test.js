import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { discover, validate, listApps, probe, metrics, createSettings } from '../lib/apps.js';
import { createApp } from '../server.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-apps-'));

test('discover reads server_name from sites-enabled (symlinks too) and conf.d, skipping comments, _, IPs and www twins', () => {
  const dir = tmp();
  for (const d of ['sites-available', 'sites-enabled', 'conf.d']) fs.mkdirSync(path.join(dir, d));
  fs.writeFileSync(path.join(dir, 'sites-available/a.conf'), `
server { listen 80; server_name a.example.org www.a.example.org; return 301 https://$host$request_uri; }
server { listen 443 ssl; server_name a.example.org; }
# server { server_name commented.example.org; }`);
  fs.symlinkSync(path.join(dir, 'sites-available/a.conf'), path.join(dir, 'sites-enabled/a.conf'));
  fs.symlinkSync(path.join(dir, 'missing.conf'), path.join(dir, 'sites-enabled/dangling.conf'));
  fs.writeFileSync(path.join(dir, 'sites-enabled/default'), 'server { listen 80 default_server; server_name _; }\nserver { listen 80; server_name 10.0.0.1 plain.example.org\n  multi.example.org; }');
  fs.writeFileSync(path.join(dir, 'conf.d/b.conf'), 'server { listen 443 ssl; server_name b.example.org; }');
  fs.writeFileSync(path.join(dir, 'conf.d/b.conf.off'), 'server { server_name off.example.org; }');
  assert.deepEqual(discover(dir), ['http://multi.example.org/', 'http://plain.example.org/', 'https://a.example.org/', 'https://b.example.org/']);
  assert.deepEqual(discover(path.join(dir, 'nope')), []);
});

test('settings reject bad URLs and intervals; list merges nginx and manual apps with names and hidden', () => {
  assert.throws(() => validate({ extra: ['ftp://x.org/'] }), /Only http/);
  assert.throws(() => validate({ extra: ['not a url'] }), /Not a URL/);
  assert.throws(() => validate({ intervalSeconds: 5 }), /interval/);
  const s = validate({ names: { 'https://a.org/': ' Alpha ', 'https://b.org/': '' }, hidden: ['https://b.org/'], extra: ['https://c.org', 'https://a.org/'] });
  assert.deepEqual(listApps(s, ['https://a.org/', 'https://b.org/']), [
    { url: 'https://a.org/', source: 'nginx', name: 'Alpha', hidden: false },
    { url: 'https://b.org/', source: 'nginx', name: 'b.org', hidden: true },
    { url: 'https://c.org/', source: 'manual', name: 'c.org', hidden: false },
  ]);
  const file = path.join(tmp(), 'settings.json');
  const store = createSettings(file);
  assert.equal(store.get().intervalSeconds, 60);
  store.save({ extra: ['https://c.org/'] });
  assert.deepEqual(createSettings(file).get().extra, ['https://c.org/']);
});

test('probe: below 500 is up, 500 and no answer are down; metrics escape labels', async () => {
  const server = http.createServer((req, res) => { res.writeHead(req.url === '/bad' ? 502 : req.url === '/login' ? 302 : 200, { Location: '/x' }); res.end('ok'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const [ok, redirect, bad] = await Promise.all([probe(base + '/'), probe(base + '/login'), probe(base + '/bad')]);
    assert.equal(ok.up, true); assert.equal(ok.status, 200); assert.equal(ok.certExpiry, null);
    assert.equal(redirect.up, true); assert.equal(redirect.status, 302);
    assert.equal(bad.up, false); assert.equal(bad.error, 'HTTP 502');
  } finally { await new Promise((r) => server.close(r)); }
  const closed = await probe(base + '/'); // same port, now closed
  assert.equal(closed.up, false); assert.equal(closed.status, 0); assert.ok(closed.error);
  const m = metrics([{ name: 'A "q"\\b', url: 'https://a.org/', up: true, status: 200, seconds: 0.1234, certExpiry: 1800000000 }]);
  assert.match(m, /^hosted_app_up\{app="A \\"q\\"\\\\b",url="https:\/\/a.org\/"\} 1$/m);
  assert.match(m, /^hosted_app_response_seconds\{.*\} 0.123$/m);
  assert.match(m, /^hosted_app_cert_expiry_timestamp_seconds\{.*\} 1800000000$/m);
});

test('API needs the module token; hidden apps are not checked; settings save re-checks', async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'sites-enabled'));
  fs.writeFileSync(path.join(dir, 'sites-enabled/x.conf'), 'server { listen 443 ssl; server_name a.org b.org; }');
  const checked = [];
  const token = 'x'.repeat(40);
  const app = createApp({ token, settings: createSettings(path.join(dir, 's.json')), nginxDir: dir, check: async (u) => { checked.push(u); return { up: true, status: 200, seconds: 0.1, certExpiry: null, error: null }; }, log: {} });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, p, body, t = token) => fetch(base + p, { method, headers: { 'X-Module-Token': t, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  try {
    assert.equal((await call('GET', '/api/status', null, 'wrong')).status, 401);
    await app.start(); app.stop();
    assert.deepEqual(checked.sort(), ['https://a.org/', 'https://b.org/']);
    checked.length = 0;
    assert.equal((await call('PUT', '/api/settings', { hidden: ['https://b.org/'], names: { 'https://a.org/': 'Alpha' } })).status, 200);
    app.stop();
    assert.deepEqual(checked, ['https://a.org/']);
    const st = await (await call('GET', '/api/status')).json();
    assert.deepEqual(st.apps.map((a) => [a.name, a.hidden, Boolean(a.result)]), [['Alpha', false, true], ['b.org', true, false]]);
    assert.equal((await call('PUT', '/api/settings', { extra: ['javascript:alert(1)'] })).status, 400);
    const m = await (await fetch(base + '/metrics')).text();
    assert.match(m, /hosted_app_up\{app="Alpha"/); assert.doesNotMatch(m, /b\.org/);
  } finally { server.close(); }
});
