// Hosted apps module: settings API (via Grafana's Admin proxy), scheduled checks,
// Prometheus metrics and the Hosted apps dashboard.
import http from 'node:http';
import * as fs from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { discover, createSettings, listApps, probe, metrics, dashboard } from './lib/apps.js';

export function createApp({ token, settings, nginxDir = '/etc/nginx', dashboardFile, check = probe, log = console }) {
  const expected = Buffer.from(token);
  let results = new Map(), checking = null, timer = null, lastAt = null;

  const apps = () => listApps(settings.get(), discover(nginxDir));
  function run() {
    if (checking) return checking;
    const list = apps().filter((a) => !a.hidden);
    checking = Promise.all(list.map(async (a) => [a.url, { ...a, ...(await check(a.url)) }]))
      .then((r) => { results = new Map(r); lastAt = new Date().toISOString(); })
      .catch((e) => log.error?.(`check failed: ${e.message}`))
      .finally(() => { checking = null; });
    return checking;
  }
  function schedule() { clearInterval(timer); timer = setInterval(run, settings.get().intervalSeconds * 1000); timer.unref?.(); }

  const send = (res, status, body, type = 'application/json') => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  async function readJson(req) {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw Object.assign(new Error('JSON body required'), { status: 415 });
    let size = 0; const chunks = [];
    for await (const c of req) { size += c.length; if (size > 65536) throw Object.assign(new Error('Request too large'), { status: 413 }); chunks.push(c); }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
  }

  const handler = async (req, res) => {
    try {
      const route = new URL(req.url, 'http://local').pathname.replace(/\/+$/, '');
      // Internal: reachable only on the hub's Docker network (never published).
      if (req.method === 'GET' && route === '/metrics') return send(res, 200, metrics([...results.values()]), 'text/plain; version=0.0.4');

      const given = Buffer.from(String(req.headers['x-module-token'] ?? ''));
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return send(res, 401, { error: 'Not authorised' });
      if (req.method === 'GET' && route === '/api/status') {
        return send(res, 200, { settings: settings.get(), checkedAt: lastAt, apps: apps().map((a) => ({ ...a, result: a.hidden ? null : results.get(a.url) ?? null })) });
      }
      if (req.method === 'PUT' && route === '/api/settings') {
        const s = settings.save(await readJson(req));
        log.info?.(`settings changed by ${req.headers['x-grafana-user'] ?? 'unknown'}`);
        schedule(); await run();
        return send(res, 200, { settings: s });
      }
      if (req.method === 'POST' && route === '/api/check') { await run(); return send(res, 200, { checkedAt: lastAt }); }
      return send(res, 404, { error: 'Not found' });
    } catch (e) {
      const status = e.status ?? 500;
      if (status >= 500) log.error?.(e.message);
      return send(res, status, { error: e.status ? e.message : 'Hosted apps error' });
    }
  };
  handler.start = () => {
    if (dashboardFile) { fs.writeFileSync(`${dashboardFile}.tmp`, JSON.stringify(dashboard(), null, 2)); fs.renameSync(`${dashboardFile}.tmp`, dashboardFile); }
    schedule(); return run();
  };
  handler.stop = () => clearInterval(timer);
  return handler;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const token = fs.readFileSync(process.env.TOKEN_FILE ?? '/run/hub-secrets/modules/hosted-apps.token', 'utf8').trim();
  if (token.length < 32) throw new Error('Service token is missing or too short');
  const app = createApp({
    token,
    settings: createSettings(process.env.SETTINGS_FILE ?? '/data/settings.json'),
    nginxDir: process.env.NGINX_DIR ?? '/etc/nginx',
    dashboardFile: process.env.DASHBOARD_FILE ?? '/dashboards/hosted-apps.json',
  });
  const host = process.env.HOST ?? '0.0.0.0', port = Number(process.env.PORT ?? 3046);
  http.createServer(app).listen(port, host, () => { console.log(`hosted-apps listening on ${host}:${port}`); app.start(); });
}
