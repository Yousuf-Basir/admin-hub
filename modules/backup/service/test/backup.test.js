import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { buildArchive, encrypt, decrypt } from '../lib/archive.js';
import { createSettings, nextRun } from '../lib/settings.js';
import { createApp } from '../server.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'backup-test-'));
const PASS = 'synthetic passphrase 123';

// A tiny hub: a live WAL SQLite database, module files and secrets with different owners.
function hub() {
  const h = tmp();
  for (const d of ['data/vault', 'data/media-cleanup', 'data/prometheus', 'data/runtime/x', 'data/backup', 'secrets/modules']) fs.mkdirSync(path.join(h, d), { recursive: true });
  const db = new DatabaseSync(path.join(h, 'data/vault/vault.sqlite'));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('kept-in-wal')");
  fs.writeFileSync(path.join(h, 'data/media-cleanup/settings.json'), '{"roots":[]}');
  fs.writeFileSync(path.join(h, 'secrets/vault_key'), 'synthetic-key', { mode: 0o400 });
  fs.chownSync(path.join(h, 'data/media-cleanup/settings.json'), 1000, 1000);
  fs.writeFileSync(path.join(h, 'data/prometheus/big'), 'skip me');
  fs.writeFileSync(path.join(h, 'data/backup/settings.json'), 'skip me');
  return { h, db };
}

test('archive: consistent SQLite copy (WAL folded in), owners and modes kept, skipped folders left out, encrypted', () => {
  const { h, db } = hub();
  const { archive, summary } = buildArchive(h, tmp());
  db.close();
  assert.equal(summary.databases, 1);
  const blob = encrypt(archive, PASS);
  assert.ok(!blob.includes(Buffer.from('synthetic-key')), 'nothing readable in the encrypted file');
  assert.throws(() => decrypt(blob, 'wrong passphrase'), /Wrong passphrase/);
  const out = tmp();
  const r = spawnSync('tar', ['-xzf', '-', '--numeric-owner', '-p', '-C', out], { input: decrypt(blob, PASS) });
  assert.equal(r.status, 0);
  const copy = new DatabaseSync(path.join(out, 'data/vault/vault.sqlite'));
  assert.equal(copy.prepare('SELECT v FROM t').get().v, 'kept-in-wal');
  copy.close();
  assert.equal(fs.statSync(path.join(out, 'secrets/vault_key')).mode & 0o777, 0o400);
  assert.equal(fs.statSync(path.join(out, 'data/media-cleanup/settings.json')).uid, 1000);
  for (const skipped of ['data/prometheus', 'data/runtime', 'data/backup']) assert.equal(fs.existsSync(path.join(out, skipped)), false, skipped);
});

test('schedule: 04:00 Asia/Dhaka is 22:00 UTC the day before', () => {
  assert.equal(new Date(nextRun('04:00', 'Asia/Dhaka', Date.parse('2026-12-09T10:00:00Z'))).toISOString(), '2026-12-09T22:00:00.000Z');
  assert.equal(new Date(nextRun('04:00', 'Asia/Dhaka', Date.parse('2026-12-09T21:59:00Z'))).toISOString(), '2026-12-09T22:00:00.000Z');
  assert.equal(new Date(nextRun('04:00', 'Asia/Dhaka', Date.parse('2026-12-09T22:00:00Z'))).toISOString(), '2026-12-10T22:00:00.000Z');
  assert.equal(new Date(nextRun('02:30', 'Europe/London', Date.parse('2026-07-01T00:00:00Z'))).toISOString(), '2026-07-01T01:30:00.000Z', 'daylight saving handled');
});

// Fake Google: OAuth token endpoint + the Drive calls used, storing files in memory.
function fakeGoogle() {
  const files = new Map(); let n = 0; const calls = [];
  const res = (status, body, headers = {}) => ({ ok: status < 400, status, headers: new Headers(headers), json: async () => body });
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url); const m = opts.method ?? 'GET';
    calls.push(`${m} ${u.hostname}${u.pathname}`);
    if (u.pathname === '/token') {
      const p = new URLSearchParams(opts.body);
      if (p.get('grant_type') === 'authorization_code') {
        const idt = ['x', Buffer.from(JSON.stringify({ email: 'owner@example.test' })).toString('base64url'), 'y'].join('.');
        return res(200, { access_token: 'at', expires_in: 3600, refresh_token: 'rt-synthetic', scope: 'openid https://www.googleapis.com/auth/drive.file', id_token: idt });
      }
      return res(200, { access_token: 'at', expires_in: 3600 });
    }
    if (u.pathname === '/revoke') return res(200, {});
    if (u.pathname === '/drive/v3/files' && m === 'GET') {
      const q = u.searchParams.get('q');
      if (q.includes('folder')) return res(200, { files: [...files.values()].filter((f) => f.folder && q.includes(`'${f.name}'`)) });
      const parent = q.match(/'([^']+)' in parents/)[1];
      return res(200, { files: [...files.values()].filter((f) => f.parent === parent).sort((a, b) => b.createdTime.localeCompare(a.createdTime)) });
    }
    if (u.pathname === '/drive/v3/files' && m === 'POST') { const b = JSON.parse(opts.body); const id = `f${++n}`; files.set(id, { id, name: b.name, folder: true, createdTime: String(n).padStart(6, '0') }); return res(200, { id }); }
    if (u.pathname.startsWith('/drive/v3/files/') && m === 'DELETE') { files.delete(u.pathname.split('/').pop()); return res(204, {}); }
    if (u.pathname.startsWith('/drive/v3/files/')) { const f = files.get(u.pathname.split('/')[4]); return f ? res(200, { id: f.id, trashed: false }) : res(404, {}); }
    if (u.pathname === '/upload/drive/v3/files' && m === 'POST') { const b = JSON.parse(opts.body); return res(200, {}, { location: `https://upload.test/put?name=${encodeURIComponent(b.name)}&parent=${b.parents[0]}` }); }
    if (u.hostname === 'upload.test') {
      const id = `f${++n}`; const body = Buffer.from(opts.body);
      const f = { id, name: u.searchParams.get('name'), parent: u.searchParams.get('parent'), size: String(body.length), createdTime: String(n).padStart(6, '0'), md5Checksum: fakeGoogle.corrupt ? 'bad' : createHash('md5').update(body).digest('hex'), body };
      files.set(id, f); return res(200, f);
    }
    throw new Error(`unexpected ${m} ${url}`);
  };
  return { files, calls, fetchImpl };
}

function caller(handler, token) {
  return (method, url, { tok = token, body, user = 'admin' } = {}) => new Promise((resolve) => {
    const req = Object.assign((async function* () { if (body) yield Buffer.from(JSON.stringify(body)); })(), { method, url, headers: { 'x-module-token': tok, 'content-type': 'application/json', 'x-grafana-user': user } });
    const res = { writeHead(s, h) { this.s = s; this.h = h; }, end(b) { resolve({ status: this.s, headers: this.h, body: this.h['Content-Type'].startsWith('application/json') ? JSON.parse(b) : b }); } };
    handler(req, res);
  });
}

test('connect Google, back up, keep only the newest 2, restore the newest with the passphrase', async () => {
  const { h, db } = hub(); db.close();
  const g = fakeGoogle();
  const dir = tmp(); const T = 't'.repeat(48);
  let clock = Date.parse('2026-12-09T10:00:00Z');
  const app = createApp({ token: T, settings: createSettings(path.join(dir, 's.json')), historyFile: path.join(dir, 'h.json'), hubDir: h, rootUrl: 'https://grafana.example.test/', tmpDir: tmp(), fetchImpl: g.fetchImpl, log: {}, now: () => clock });
  const call = caller(app, T);
  assert.equal((await call('GET', '/api/status', { tok: 'x' })).status, 401);
  const st = await call('GET', '/api/status');
  assert.equal(st.body.redirectUri, 'https://grafana.example.test/api/plugin-proxy/yousufbasir-backup-app/api/oauth/callback');
  assert.equal((await call('POST', '/api/oauth/start')).status, 400, 'needs the OAuth client first');
  await call('PUT', '/api/settings', { body: { clientId: 'cid.apps.googleusercontent.com', clientSecret: 'synthetic-secret', passphrase: PASS, keep: 2 } });
  const view = (await call('GET', '/api/status')).body.settings;
  assert.ok(!JSON.stringify(view).includes('synthetic'), 'secrets never sent to the page');
  const start = await call('POST', '/api/oauth/start');
  const auth = new URL(start.body.url);
  assert.equal(auth.searchParams.get('scope'), 'openid email https://www.googleapis.com/auth/drive.file');
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  const state = auth.searchParams.get('state');
  const wrongUser = await call('GET', `/api/oauth/callback?code=c&state=${state}`, { user: 'someone-else' });
  assert.match(wrongUser.headers.Location, /error=/, 'a callback from another Grafana user is refused');
  const again = new URL((await call('POST', '/api/oauth/start')).body.url).searchParams.get('state');
  const cb = await call('GET', `/api/oauth/callback?code=c&state=${again}`);
  assert.equal(cb.status, 302);
  assert.match(cb.headers.Location, /^https:\/\/grafana\.example\.test\/a\/yousufbasir-backup-app\?connected=owner%40example\.test$/);
  assert.equal((await call('GET', '/api/status')).body.settings.google.email, 'owner@example.test');

  const results = [];
  for (let i = 0; i < 3; i++) { clock += 86400000; results.push(await app.runBackup('test')); }
  assert.ok(results.every((r) => r.ok), JSON.stringify(results));
  const left = [...g.files.values()].filter((f) => !f.folder);
  assert.equal(left.length, 2, 'only the latest and the previous backup remain');
  assert.deepEqual(left.map((f) => f.name).sort(), [results[1].name, results[2].name].sort());

  fakeGoogle.corrupt = true;
  clock += 86400000;
  const bad = await app.runBackup('test');
  fakeGoogle.corrupt = false;
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Upload check failed/);
  assert.ok([...g.files.values()].some((f) => f.name === results[2].name), 'a failed upload never deletes the good backups');

  const newest = [...g.files.values()].find((f) => f.name === results[2].name);
  const restoreDir = tmp(); fs.writeFileSync(path.join(restoreDir, 'compose.yaml'), 'name: x\n');
  const bfile = path.join(tmp(), newest.name); fs.writeFileSync(bfile, newest.body);
  const r = spawnSync(process.execPath, [new URL('../restore.mjs', import.meta.url).pathname, bfile, '--state', restoreDir, '--env', path.join(restoreDir, 'hub.env')], { env: { ...process.env, BACKUP_PASSPHRASE: PASS } });
  assert.equal(r.status, 0, String(r.stderr));
  assert.equal(fs.readFileSync(path.join(restoreDir, 'secrets/vault_key'), 'utf8'), 'synthetic-key');
  const r2 = spawnSync(process.execPath, [new URL('../restore.mjs', import.meta.url).pathname, bfile, '--state', restoreDir, '--env', path.join(restoreDir, 'hub.env')], { env: { ...process.env, BACKUP_PASSPHRASE: PASS } });
  assert.notEqual(r2.status, 0, 'refuses to overwrite an existing vault without --force');

  const metrics = await call('GET', '/metrics', { tok: '' });
  assert.match(metrics.body, /backup_configured 1/);
  assert.match(metrics.body, /backup_last_run_ok 0/);
  await call('POST', '/api/disconnect');
  assert.ok(g.calls.some((c) => c.includes('/revoke')));
  app.stop();
});

test('restore.mjs: unpacks data/ and secrets/ with owners, writes hub.env only when missing, refuses an existing vault', () => {
  const { h, db } = hub();
  db.close();
  const env = path.join(tmp(), 'hub.env');
  fs.writeFileSync(env, 'GRAFANA_PORT=3040\n');
  const { archive } = buildArchive(h, tmp(), { envFile: env });
  const file = path.join(tmp(), 'b.ahb');
  fs.writeFileSync(file, encrypt(archive, PASS));
  const state = tmp(), newEnv = path.join(tmp(), 'etc/hub.env');
  const run = (...extra) => spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../restore.mjs'), file, '--state', state, '--env', newEnv, ...extra],
    { env: { ...process.env, BACKUP_PASSPHRASE: PASS }, encoding: 'utf8' });
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  const vault = new DatabaseSync(path.join(state, 'data/vault/vault.sqlite'));
  assert.equal(vault.prepare('SELECT v FROM t').get().v, 'kept-in-wal');
  vault.close();
  assert.equal(fs.statSync(path.join(state, 'data/media-cleanup/settings.json')).uid, 1000);
  assert.equal(fs.readFileSync(path.join(state, 'secrets/vault_key'), 'utf8'), 'synthetic-key');
  assert.ok(!fs.existsSync(path.join(state, 'etc')));
  assert.equal(fs.readFileSync(newEnv, 'utf8'), 'GRAFANA_PORT=3040\n');
  assert.match(run().stderr, /already has a vault/);
  fs.writeFileSync(newEnv, 'GRAFANA_PORT=4000\n');
  const again = run('--force');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /Kept this machine/);
  assert.equal(fs.readFileSync(newEnv, 'utf8'), 'GRAFANA_PORT=4000\n');
  const wrong = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../restore.mjs'), file, '--state', tmp(), '--env', path.join(tmp(), 'hub.env')], { env: { ...process.env, BACKUP_PASSPHRASE: 'nope' }, encoding: 'utf8' });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /Wrong passphrase/);
  const old = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../restore.mjs'), file, tmp()], { encoding: 'utf8' });
  assert.equal(old.status, 2); // a target folder as 2nd argument (old usage) is refused, not ignored
});
