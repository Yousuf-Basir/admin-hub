// Hosted apps module: settings API (via Grafana's Admin proxy), scheduled checks,
// Prometheus metrics and the Hosted apps dashboard.
import http from 'node:http';
import * as fs from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { discover, sitePorts, createSettings, listApps, probe, metrics, processMetrics, dashboard } from './lib/apps.js';
import { createHost } from './lib/host.js';

export function createApp({ token, settings, nginxDir = '/etc/nginx', dashboardFile, check = probe, host = null, auditFile = null, log = console }) {
  const expected = Buffer.from(token);
  let results = new Map(), checking = null, timer = null, lastAt = null;
  let procs = null, procTimer = null; // { available, errors, processes, owner, at }

  // PM2 / Docker / systemd state, every minute (local and cheap; sites are checked on their own interval).
  async function refreshProcesses() {
    if (!host) return null;
    try { procs = { ...(await host.list()), at: new Date().toISOString() }; } catch (e) { log.error?.(`process list failed: ${e.message}`); }
    return procs;
  }
  const backendOf = (url, ports) => (ports ?? []).map((port) => {
    const p = procs?.owner(port);
    return { port, kind: p?.kind ?? null, name: p?.name ?? null, state: p?.state ?? null, ok: p ? Boolean(p.ok) : false };
  });
  function audit(entry) {
    if (!auditFile) return;
    try { fs.appendFileSync(auditFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 }); } catch (e) { log.error?.(`audit write failed: ${e.message}`); }
  }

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
      const url = new URL(req.url, 'http://local');
      const route = url.pathname.replace(/\/+$/, '');
      // Internal: reachable only on the hub's Docker network (never published).
      if (req.method === 'GET' && route === '/metrics') return send(res, 200, metrics([...results.values()]) + (procs ? processMetrics(procs.processes) : ''), 'text/plain; version=0.0.4');

      const given = Buffer.from(String(req.headers['x-module-token'] ?? ''));
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return send(res, 401, { error: 'Not authorised' });
      if (req.method === 'GET' && route === '/api/status') {
        const ports = sitePorts(nginxDir);
        return send(res, 200, { settings: settings.get(), checkedAt: lastAt, apps: apps().map((a) => ({ ...a, result: a.hidden ? null : results.get(a.url) ?? null, backend: backendOf(a.url, ports.get(a.url)) })) });
      }
      if (req.method === 'GET' && route === '/api/processes') {
        if (url.searchParams.get('refresh')) await refreshProcesses();
        if (!procs) await refreshProcesses();
        return send(res, 200, procs ? { available: procs.available, errors: procs.errors, at: procs.at, processes: procs.processes.map(({ pid, ports, ...p }) => p) } : { available: {}, errors: {}, at: null, processes: [] });
      }
      const m = /^\/api\/processes\/(pm2|docker|systemd)\/([^/]+)\/(start|stop|restart)$/.exec(route);
      if (req.method === 'POST' && m) {
        if (!host) return send(res, 404, { error: 'Process control is off' });
        const [, kind, id, action] = m;
        const user = req.headers['x-grafana-user'] ?? 'unknown';
        const current = (await refreshProcesses())?.processes ?? [];
        try {
          const p = await host.act(kind, decodeURIComponent(id), action, current);
          audit({ user, kind, name: p.name, action, ok: true });
          log.info?.(`${action} ${kind} ${p.name} by ${user}`);
        } catch (e) {
          audit({ user, kind, id: decodeURIComponent(id), action, ok: false, error: e.message });
          throw e.status ? e : Object.assign(e, { status: 502 });
        }
        await refreshProcesses();
        return send(res, 200, { ok: true });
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
    schedule();
    if (host) { refreshProcesses(); procTimer = setInterval(refreshProcesses, 60000); procTimer.unref?.(); }
    return run();
  };
  handler.stop = () => { clearInterval(timer); clearInterval(procTimer); };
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
    // Process view/control needs the container's root access to the host (see compose.yaml). HOST_CONTROL=off disables it.
    // HOST_CONTROL: on (PM2, Docker, systemd) | docker (containers only, e.g. macOS) | off.
    host: process.env.HOST_CONTROL === 'off' ? null : createHost({ own: process.env.HUB_PROJECT ?? 'admin-hub', dockerOnly: process.env.HOST_CONTROL === 'docker' }),
    auditFile: process.env.AUDIT_FILE ?? '/data/actions.jsonl',
  });
  const host = process.env.HOST ?? '0.0.0.0', port = Number(process.env.PORT ?? 3046);
  http.createServer(app).listen(port, host, () => { console.log(`hosted-apps listening on ${host}:${port}`); app.start(); });
}
