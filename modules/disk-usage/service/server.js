// Disk usage module: categories settings API (via Grafana's Admin proxy),
// scheduled `du` scans of the host, Prometheus metrics, and the generated home dashboard.
import http from 'node:http';
import * as fs from 'node:fs';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { createSettings, scan, metrics, dashboard } from './lib/disk.js';
import { loadSources, readFilesystem } from './lib/additional.js';
import { loadQuotaSources, readQuota, quotaMetrics } from './lib/quota.js';

export function createApp({ token, settings, base, hostRoot = '/host', dashboardFile, runScan = scan, log = console, sources = {}, readDisk = readFilesystem, quotaSources = {}, getQuota = readQuota, quotaPollMs = 5 * 60000 }) {
  const expected = Buffer.from(token);
  let last = null, lastError = null, scanning = null, again = false, timer = null;
  let sampling, diskTimer, samples = new Map();
  let pollingQuota, quotaTimer;
  const quotaSamples = new Map();

  function pollQuota() {
    if (pollingQuota) return pollingQuota;
    const active = settings.get().quotaSources.filter((id) => Object.hasOwn(quotaSources, id));
    pollingQuota = Promise.all(active.map(async (id) => {
      try {
        const s = await getQuota(quotaSources[id]);
        if (s?.account || Object.keys(s?.windows ?? {}).length) quotaSamples.set(id, s);
      } catch { /* keep the last known reading until it expires */ }
    })).finally(() => { pollingQuota = null; });
    return pollingQuota;
  }

  function pollDisks() {
    if (sampling) return sampling;
    const active = settings.get().additionalDisks.filter(({ source }) => Object.hasOwn(sources, source));
    sampling = Promise.all(active.map(async ({ source }) => {
      try { return [source, await readDisk(sources[source])]; }
      catch { return [source, null]; }
    })).then((rows) => { samples = new Map(rows); }).finally(() => { sampling = null; });
    return sampling;
  }

  function diskMetrics() {
    return settings.get().additionalDisks.flatMap(({ source }) => {
      const value = samples.get(source);
      return value ? [`hub_additional_disk_used_bytes{source="${source}"} ${value.used}\n`,
        `hub_additional_disk_available_bytes{source="${source}"} ${value.available}\n`] : [];
    }).join('');
  }

  function writeDashboard() {
    if (!dashboardFile) return;
    const text = JSON.stringify(dashboard(settings.get(), base, new Set((process.env.DISABLED_MODULES ?? '').split(',').map((x) => x.trim()).filter(Boolean)), quotaSources), null, 2);
    fs.writeFileSync(`${dashboardFile}.tmp`, text);
    fs.renameSync(`${dashboardFile}.tmp`, dashboardFile);
  }

  // One scan at a time; a request during a scan queues exactly one more.
  function rescan() {
    if (scanning) { again = true; return scanning; }
    scanning = runScan(settings.get(), { hostRoot })
      .then((r) => { last = r; lastError = null; log.info?.(`scan done in ${Math.round(r.durationMs / 1000)}s`); })
      .catch((e) => { lastError = e.message; log.error?.(`scan failed: ${e.message}`); })
      .finally(() => { scanning = null; if (again) { again = false; rescan(); } });
    return scanning;
  }
  function schedule() {
    clearInterval(timer);
    timer = setInterval(rescan, settings.get().scanMinutes * 60000);
    timer.unref?.();
  }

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
      // Internal endpoints: loopback only (never proxied by Grafana).
      if (req.method === 'GET' && route === '/metrics') return send(res, 200, metrics(last) + diskMetrics() + quotaMetrics(settings.get().quotaSources, quotaSamples), 'text/plain; version=0.0.4');
      if (req.method === 'POST' && route === '/internal/rescan') { rescan(); return send(res, 202, { queued: true }); }

      const given = Buffer.from(String(req.headers['x-module-token'] ?? ''));
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return send(res, 401, { error: 'Not authorised' });
      if (req.method === 'GET' && route === '/api/settings') return send(res, 200, { settings: settings.get() });
      if (req.method === 'GET' && route === '/api/disk-sources') return send(res, 200, { sources: Object.keys(sources).sort() });
      if (req.method === 'GET' && route === '/api/quota-sources') return send(res, 200, { sources: Object.entries(quotaSources).map(([id, s]) => ({ id, name: s.label })) });
      if (req.method === 'PUT' && route === '/api/settings') {
        const body = await readJson(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: 'Settings must be an object' });
        if (Array.isArray(body.additionalDisks) && body.additionalDisks.some((disk) => typeof disk?.source !== 'string' || !Object.hasOwn(sources, disk.source))) {
          return send(res, 400, { error: 'Select an approved source for each additional disk' });
        }
        const previous = settings.get();
        if (Array.isArray(body.quotaSources) && body.quotaSources.some((id) => typeof id !== 'string' || !Object.hasOwn(quotaSources, id))) {
          return send(res, 400, { error: 'Select approved AI quota sources' });
        }
        const s = settings.save({ additionalDisks: previous.additionalDisks, quotaSources: previous.quotaSources, ...body });
        writeDashboard(); schedule(); rescan();
        if (sampling) sampling.then(pollDisks); else pollDisks();
        if (JSON.stringify(previous.quotaSources) !== JSON.stringify(s.quotaSources)) {
          if (pollingQuota) pollingQuota.then(pollQuota); else pollQuota();
        }
        log.info?.(`settings changed by ${req.headers['x-grafana-user'] ?? 'unknown'}`);
        return send(res, 200, { settings: s });
      }
      if (req.method === 'GET' && route === '/api/status') {
        return send(res, 200, { scanning: Boolean(scanning), last: last && { sizes: last.sizes, missing: last.missing, warnings: last.warnings ?? [], at: new Date(last.at).toISOString(), durationMs: last.durationMs }, error: lastError });
      }
      if (req.method === 'POST' && route === '/api/scan') { rescan(); return send(res, 202, { scanning: true }); }
      // Folder picker over the host filesystem (read-only, folders only).
      if (req.method === 'GET' && route === '/api/folders') {
        const rel = path.posix.normalize('/' + String(url.searchParams.get('path') ?? '/')).replace(/\/+$/, '') || '/';
        let entries = [];
        try { entries = await fs.promises.readdir(path.join(hostRoot, rel), { withFileTypes: true }); } catch (e) { if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(e.code)) throw e; }
        return send(res, 200, { path: rel, folders: entries.filter((d) => d.isDirectory()).map((d) => d.name).sort() });
      }
      return send(res, 404, { error: 'Not found' });
    } catch (e) {
      const status = e.status ?? 500;
      if (status >= 500) log.error?.(e.message);
      return send(res, status, { error: e.status ? e.message : 'Disk usage error' });
    }
  };
  handler.start = () => { writeDashboard(); schedule(); rescan(); pollDisks(); pollQuota(); diskTimer = setInterval(pollDisks, 30000); diskTimer.unref?.(); quotaTimer = setInterval(pollQuota, quotaPollMs); quotaTimer.unref?.(); };
  handler.rescan = rescan;
  handler.pollDisks = pollDisks;
  handler.stop = () => { clearInterval(timer); clearInterval(diskTimer); clearInterval(quotaTimer); };
  return handler;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const token = fs.readFileSync(process.env.TOKEN_FILE ?? '/run/hub-secrets/modules/disk-usage.token', 'utf8').trim();
  if (token.length < 32) throw new Error('Service token is missing or too short');
  const base = JSON.parse(fs.readFileSync(new URL('./dashboard-base.json', import.meta.url), 'utf8'));
  const app = createApp({
    token,
    settings: createSettings(process.env.SETTINGS_FILE ?? '/data/settings.json'),
    sources: loadSources(process.env.DISK_SOURCES_FILE),
    quotaSources: loadQuotaSources(process.env.AI_QUOTA_SOURCES_FILE),
    getQuota: (source) => readQuota(source, { vaultOrigin: process.env.AI_QUOTA_VAULT_ORIGIN,
      vaultToken: () => fs.promises.readFile(process.env.AI_QUOTA_VAULT_TOKEN_FILE, 'utf8').then((v) => v.trim()) }),
    base,
    hostRoot: process.env.HOST_ROOT ?? '/',
    dashboardFile: process.env.DASHBOARD_FILE ?? '/dashboards/system-storage.json',
  });
  const server = http.createServer(app);
  const host = process.env.HOST ?? '127.0.0.1', port = Number(process.env.PORT ?? 3044);
  server.listen(port, host, () => { console.log(`disk-usage listening on ${host}:${port}`); app.start(); });
}
