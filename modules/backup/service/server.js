// Backup module: encrypted daily backups of the hub (data + secrets) to the
// owner's Google Drive. Page API through Grafana's Admin proxy; Google's OAuth
// redirect also arrives through that proxy, so only a signed-in admin can connect.
import http from 'node:http';
import * as fs from 'node:fs';
import os from 'node:os';
import { timingSafeEqual } from 'node:crypto';
import { createSettings, nextRun } from './lib/settings.js';
import { buildArchive, encrypt, md5 } from './lib/archive.js';
import { authUrl, exchangeCode, createDrive, revoke } from './lib/drive.js';

const PAGE = 'a/yousufbasir-backup-app';
const PROXY = 'api/plugin-proxy/yousufbasir-backup-app/api';

export function createApp({ token, settings, hubDir, envFile = null, rootUrl, historyFile, tmpDir = os.tmpdir(), fetchImpl = fetch, log = console, now = Date.now }) {
  const expected = Buffer.from(token);
  const redirectUri = `${rootUrl.replace(/\/+$/, '')}/${PROXY}/oauth/callback`;
  const pending = new Map(); // OAuth state -> { verifier, user, expires }
  let running = null, timer = null, next = null;
  let history = [];
  try { history = JSON.parse(fs.readFileSync(historyFile, 'utf8')); } catch {}
  const record = (r) => {
    history = [r, ...history].slice(0, 20);
    if (historyFile) { fs.writeFileSync(`${historyFile}.tmp`, JSON.stringify(history, null, 2), { mode: 0o600 }); fs.renameSync(`${historyFile}.tmp`, historyFile); }
  };
  const drive = () => {
    const s = settings.get();
    if (!s.google?.refreshToken) throw Object.assign(new Error('Connect Google Drive first'), { status: 409 });
    return createDrive({ clientId: s.clientId, clientSecret: s.clientSecret, refreshToken: s.google.refreshToken, fetchImpl });
  };

  async function runBackup(reason) {
    if (running) return running;
    running = (async () => {
      const started = now();
      const r = { at: new Date(started).toISOString(), reason, ok: false };
      try {
        const s = settings.get();
        if (!s.passphrase) throw new Error('Set a backup passphrase first');
        const d = drive();
        const { archive, summary } = buildArchive(hubDir, tmpDir, { envFile });
        const blob = encrypt(archive, s.passphrase);
        const name = `admin-hub-backup-${new Date(started).toISOString().replace(/[:]/g, '-').replace(/\.\d+Z$/, 'Z')}.ahb`;
        const folderId = await d.folder(s.folderName, s.google.folderId);
        if (folderId !== s.google.folderId) settings.setGoogle({ ...s.google, folderId });
        const up = await d.upload(folderId, name, blob);
        if (up.md5Checksum && up.md5Checksum !== md5(blob)) throw new Error('Upload check failed: Drive has a different file; the old backups were kept');
        // Only after the new backup is safely in Drive: keep the newest `keep`, delete the rest.
        const files = await d.list(folderId);
        const extra = files.filter((f) => f.id !== up.id).slice(Math.max(0, s.keep - 1));
        for (const f of extra) await d.remove(f.id);
        Object.assign(r, { ok: true, name, size: blob.length, files: summary.files, databases: summary.databases, deleted: extra.length, durationMs: now() - started });
        log.info?.(`backup ${name}: ${blob.length} bytes, removed ${extra.length} old`);
      } catch (e) {
        Object.assign(r, { error: e.message, durationMs: now() - started });
        log.error?.(`backup failed: ${e.message}`);
      } finally {
        record(r);
        running = null;
      }
      return r;
    })();
    return running;
  }

  function schedule() {
    clearTimeout(timer);
    const s = settings.get();
    next = nextRun(s.time, s.timezone, now());
    // setTimeout is capped at ~24.8 days; re-check at most hourly so clock or settings changes are picked up.
    timer = setTimeout(() => {
      if (now() >= next - 1000) runBackup('scheduled').finally(schedule); else schedule();
    }, Math.min(next - now(), 3600000));
    timer.unref?.();
  }

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const back = (res, query) => {
    const to = `${rootUrl.replace(/\/+$/, '')}/${PAGE}?${new URLSearchParams(query)}`;
    send(res, 302, `<!doctype html><meta http-equiv="refresh" content="0;url=${to.replace(/"/g, '&quot;')}"><a href="${to.replace(/"/g, '&quot;')}">Back to Backup</a>`, { Location: to, 'Content-Type': 'text/html; charset=utf-8' });
  };
  async function readJson(req) {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw Object.assign(new Error('JSON body required'), { status: 415 });
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 65536) throw Object.assign(new Error('Request too large'), { status: 413 }); chunks.push(c); }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
  }
  const metrics = () => {
    const s = settings.get();
    const lastOk = history.find((h) => h.ok);
    return [
      '# TYPE backup_configured gauge', `backup_configured ${s.google?.refreshToken && s.passphrase ? 1 : 0}`,
      '# TYPE backup_last_success_timestamp_seconds gauge', `backup_last_success_timestamp_seconds ${lastOk ? Math.floor(Date.parse(lastOk.at) / 1000) : 0}`,
      '# TYPE backup_last_run_ok gauge', `backup_last_run_ok ${history[0]?.ok ? 1 : 0}`,
      '# TYPE backup_last_size_bytes gauge', `backup_last_size_bytes ${lastOk?.size ?? 0}`, '',
    ].join('\n');
  };

  const handler = async (req, res) => {
    try {
      const url = new URL(req.url, 'http://local');
      const route = url.pathname.replace(/\/+$/, '');
      if (req.method === 'GET' && route === '/metrics') return send(res, 200, metrics(), { 'Content-Type': 'text/plain; version=0.0.4' });
      const given = Buffer.from(String(req.headers['x-module-token'] ?? ''));
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return send(res, 401, { error: 'Not authorised' });
      const user = String(req.headers['x-grafana-user'] ?? 'unknown');

      if (req.method === 'GET' && route === '/api/status') {
        return send(res, 200, { settings: settings.view(), redirectUri, running: Boolean(running), next: next && new Date(next).toISOString(), history });
      }
      if (req.method === 'PUT' && route === '/api/settings') {
        const view = settings.save(await readJson(req));
        schedule();
        log.info?.(`settings changed by ${user}`);
        return send(res, 200, { settings: view, next: new Date(next).toISOString() });
      }
      if (req.method === 'POST' && route === '/api/oauth/start') {
        const s = settings.get();
        if (!s.clientId || !s.clientSecret) return send(res, 400, { error: 'Save the Google OAuth client ID and secret first' });
        const a = authUrl({ clientId: s.clientId, redirectUri });
        for (const [k, v] of pending) if (v.expires < now()) pending.delete(k);
        pending.set(a.state, { verifier: a.verifier, user, expires: now() + 600000 });
        return send(res, 200, { url: a.url });
      }
      if (req.method === 'GET' && route === '/api/oauth/callback') {
        const state = url.searchParams.get('state') ?? '';
        const p = pending.get(state);
        pending.delete(state);
        if (url.searchParams.get('error')) return back(res, { error: `Google: ${url.searchParams.get('error')}` });
        if (!p || p.expires < now() || p.user !== user) return back(res, { error: 'This sign-in link expired or was started by someone else; try Connect again' });
        try {
          const s = settings.get();
          const g = await exchangeCode({ clientId: s.clientId, clientSecret: s.clientSecret, redirectUri, code: url.searchParams.get('code') ?? '', verifier: p.verifier, fetchImpl });
          if (s.google?.refreshToken) await revoke(s.google.refreshToken, fetchImpl);
          const folderId = await createDrive({ clientId: s.clientId, clientSecret: s.clientSecret, refreshToken: g.refreshToken, fetchImpl }).folder(s.folderName, null);
          settings.setGoogle({ refreshToken: g.refreshToken, email: g.email, folderId, connectedAt: new Date(now()).toISOString() });
          log.info?.(`Google Drive connected (${g.email}) by ${user}`);
          return back(res, { connected: g.email });
        } catch (e) { return back(res, { error: e.message }); }
      }
      if (req.method === 'POST' && route === '/api/disconnect') {
        const s = settings.get();
        if (s.google?.refreshToken) await revoke(s.google.refreshToken, fetchImpl);
        settings.setGoogle(null);
        return send(res, 200, { settings: settings.view() });
      }
      if (req.method === 'POST' && route === '/api/run') {
        if (running) return send(res, 409, { error: 'A backup is already running' });
        runBackup(`manual by ${user}`);
        return send(res, 202, { running: true });
      }
      if (req.method === 'GET' && route === '/api/files') {
        const s = settings.get();
        if (!s.google?.folderId) return send(res, 200, { files: [] });
        return send(res, 200, { files: await drive().list(s.google.folderId), folderId: s.google.folderId });
      }
      return send(res, 404, { error: 'Not found' });
    } catch (e) {
      const status = e.status ?? 500;
      if (status >= 500) log.error?.(e.message);
      return send(res, status, { error: e.status ? e.message : 'Backup error' });
    }
  };
  handler.start = schedule;
  handler.stop = () => clearTimeout(timer);
  handler.runBackup = runBackup;
  return handler;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const token = fs.readFileSync(process.env.TOKEN_FILE ?? '/run/hub-secrets/modules/backup.token', 'utf8').trim();
  if (token.length < 32) throw new Error('Service token is missing or too short');
  const app = createApp({
    token,
    settings: createSettings(process.env.SETTINGS_FILE ?? '/data/settings.json'),
    historyFile: process.env.HISTORY_FILE ?? '/data/history.json',
    hubDir: process.env.HUB_DIR ?? '/var/lib/admin-hub',
    envFile: process.env.HUB_ENV_FILE || null,
    rootUrl: process.env.GRAFANA_ROOT_URL ?? 'http://localhost:3040/',
    tmpDir: process.env.TMPDIR ?? '/tmp',
  });
  const port = Number(process.env.PORT ?? 3045);
  const bind = process.env.HOST ?? '127.0.0.1';
  http.createServer(app).listen(port, bind, () => { console.log(`backup listening on ${bind}:${port}`); app.start(); });
}
