import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createApp } from '../server.js';
import { createSettings, createState } from '../lib/settings.js';
import { createHost } from '../lib/host.js';

const TOKEN = 'x'.repeat(40);
async function setup(clock) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dc-srv-')));
  const chrome = path.join(dir, 'root/.config/chrome');
  fs.mkdirSync(path.join(chrome, 'scoped_dirOLD'), { recursive: true });
  const t = (Date.now() - 10 * 86400000) / 1000; fs.utimesSync(path.join(chrome, 'scoped_dirOLD'), t, t);
  const settings = createSettings(path.join(dir, 'settings.json'));
  settings.save({ timezone: 'Asia/Dhaka', rules: [{ id: 'chrome', kind: 'old-files', enabled: true, params: { folder: chrome, pattern: 'scoped_dir*', olderThanDays: 2 } }, { id: 'node-modules', kind: 'node-modules', params: { roots: [path.join(dir, 'projects')] } }] });
  // Only the chrome rule may act in this test: every other kind sees an empty machine.
  const host = Object.assign(createHost(), {
    homes: async () => [path.join(dir, 'root')], runningExes: async () => [], runningCwds: async () => [], processArgs: async () => '',
    docker: async (m, p) => (p.startsWith('/system/df') ? { BuildCache: [] } : []),
    exec: ((orig) => (bin, args, o) => (['journalctl', 'apt-get', 'uv'].includes(bin) ? Promise.resolve({ stdout: '', code: 1 }) : orig(bin, args, o)))(createHost().exec),
  });
  const app = createApp({ token: TOKEN, settings, state: createState(path.join(dir, 'state.json')), host, auditFile: path.join(dir, 'runs.jsonl'), log: {}, clock });
  const server = http.createServer(app).listen(0);
  await new Promise((r) => server.once('listening', r));
  const call = (method, p, body, token = TOKEN) => new Promise((resolve, reject) => {
    const req = http.request({ port: server.address().port, path: p, method, headers: { 'X-Module-Token': token, 'Content-Type': 'application/json' } }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b.startsWith('{') ? JSON.parse(b) : b }));
    });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  return { dir, chrome, app, server, call };
}

test('API: token required, manual rules need a selection, a run deletes and is logged', async () => {
  const { chrome, app, server, call, dir } = await setup(() => new Date());
  try {
    assert.equal((await call('GET', '/api/status', null, 'wrong')).status, 401);
    const st = await call('GET', '/api/status');
    assert.equal(st.status, 200);
    assert.ok(st.body.kinds['old-files']);
    assert.equal((await call('POST', '/api/run', { ids: ['node-modules'] })).status, 400);
    assert.equal((await call('POST', '/api/run', { ids: ['nope'] })).status, 400);
    const pv = await call('POST', '/api/preview', { ids: ['chrome'] });
    assert.equal(pv.body.previews.chrome.items.length, 1);
    assert.equal((await call('POST', '/api/run', { ids: ['chrome'] })).status, 202);
    await app.idle();
    assert.equal(fs.existsSync(path.join(chrome, 'scoped_dirOLD')), false);
    const h = await call('GET', '/api/history');
    assert.equal(h.body.runs[0].results[0].removedCount, 1);
    assert.equal(fs.readFileSync(path.join(dir, 'runs.jsonl'), 'utf8').trim().split('\n').length, 1);
    assert.match((await call('GET', '/metrics')).body, /disk_cleanup_last_run_ok 1/);
  } finally { app.stop(); server.close(); }
});

test('schedule: runs enabled rules once in the slot, not again the same day', async () => {
  // Relative to today: fixture ages are real file times, so a fixed date would expire.
  const day = new Date().toISOString().slice(0, 10);
  let now = new Date(`${day}T21:01:00Z`); // 03:01 Dhaka
  const { chrome, app, server, call } = await setup(() => now);
  try {
    app.tick(); await app.idle();
    assert.equal(fs.existsSync(path.join(chrome, 'scoped_dirOLD')), false);
    const runs = (await call('GET', '/api/history')).body.runs;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].trigger, 'schedule');
    assert.ok(!runs[0].results.some((r) => r.rule === 'node-modules'));
    now = new Date(`${day}T21:30:00Z`);
    app.tick(); await app.idle();
    assert.equal((await call('GET', '/api/history')).body.runs.length, 1);
  } finally { app.stop(); server.close(); }
});
