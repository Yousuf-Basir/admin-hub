import { realpathSync } from 'node:fs';
import http from 'node:http';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { createFsGuard } from './lib/fsguard.js';
import { createUpstream } from './lib/upstream.js';
import { createDownloads, downloadMetrics } from './lib/downloads.js';
import { createSearch } from './lib/search.js';
import { loadSources, buildInventory, publicItem } from './lib/inventory.js';
import { itemDetail, makePlan } from './lib/plan.js';
import { executePlan } from './lib/execute.js';
import { createSettings } from './lib/settings.js';

// A typical layout (used by tests); real folders come from Settings.
export const MEDIA_ROOTS = ['media/movies', 'media/tv', 'torrents/movies', 'torrents/tv', 'torrents/movies-app'];

// settings + rebuild are optional (tests pass fsg/up directly). rebuild() returns
// a fresh { fsg, up } after the settings change. afterDelete() runs after each deletion.
export function createApp({ token, fsg, up, auditFile, settings, rebuild, mediaDir, afterDelete, log = console }) {
  const expected = Buffer.from(token);
  const plans = new Map();
  const jobs = new Map();
  let running = null;
  let loading = null;
  let dl = up?.has ? createDownloads(up) : null;
  let finder = up?.has ? createSearch(up, { settings }) : null;

  // One inventory load at a time; concurrent requests share it.
  const inventory = () => (loading ??= loadSources(up).then((src) => buildInventory(src, fsg)).finally(() => { loading = null; }));
  const findItem = async (id) => {
    const item = (await inventory()).find((i) => i.id === id);
    if (!item) throw Object.assign(new Error('This title is no longer in the media stack; reload the list'), { status: 404 });
    return item;
  };

  function prune() {
    const now = Date.now();
    for (const [k, v] of plans) if (Date.parse(v.plan.expiresAt) < now) plans.delete(k);
    for (const [k, v] of jobs) if (v.finishedAt && now - Date.parse(v.finishedAt) > 3600000) jobs.delete(k);
  }

  async function audit(record) {
    if (!auditFile) return;
    try { await fs.appendFile(auditFile, JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n'); } catch (e) { log.error?.(`audit log: ${e.message}`); }
  }

  function startJob(entry, user) {
    const job = { id: randomUUID(), title: entry.plan.title, scope: entry.plan.scope, status: 'running', steps: [], startedAt: new Date().toISOString() };
    jobs.set(job.id, job);
    running = job;
    job.done = (async () => {
      try {
        const receipt = await executePlan(entry, { up, fsg, findItem }, (steps) => { job.steps = steps.map((s) => ({ ...s })); });
        Object.assign(job, receipt);
      } catch (e) {
        // Refused before anything changed (expired, or the title changed since confirmation).
        Object.assign(job, { status: 'refused', errors: [e.message], freedBytes: 0 });
      } finally {
        job.finishedAt = new Date().toISOString();
        running = null;
        if (job.status !== 'refused') Promise.resolve(afterDelete?.()).catch(() => {});
        await audit({ user, job: job.id, title: job.title, scope: job.scope, episodes: entry.plan.episodes.map((e) => e.key), status: job.status, freedBytes: job.freedBytes, errors: job.errors, steps: job.steps.map((s) => [s.label, s.status]) });
        log.info?.(`deletion "${job.title}" by ${user}: ${job.status}`);
      }
    })();
    return job;
  }

  const publicJob = ({ done, ...job }) => job;

  async function readJson(req) {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw Object.assign(new Error('JSON body required'), { status: 415 });
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > 65536) throw Object.assign(new Error('Request too large'), { status: 413 });
      chunks.push(c);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
  }

  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  const handler = async function handler(req, res) {
    try {
      // Internal: Prometheus scrape on the hub network (never published).
      if (req.method === 'GET' && req.url === '/metrics') {
        let text = '';
        if (dl && up.has('qb')) text = await dl.list().then(downloadMetrics, (e) => { log.error?.(`metrics: ${e.message}`); return ''; });
        res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
        return res.end(text);
      }
      const given = Buffer.from(String(req.headers['x-cleanup-token'] ?? ''));
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return send(res, 401, { error: 'Not authorised' });
      const url = new URL(req.url, 'http://local');
      const route = url.pathname.replace(/\/+$/, '');
      const user = String(req.headers['x-grafana-user'] ?? 'unknown');

      if (req.method === 'GET' && route === '/api/health') return send(res, 200, { ok: true });
      if (route === '/api/settings' && settings) {
        if (req.method === 'GET') return send(res, 200, { settings: settings.view(), mediaDir: mediaDir ?? null });
        if (req.method === 'PUT') {
          if (running) return send(res, 409, { error: 'Wait for the running deletion to finish' });
          const view = settings.save(await readJson(req));
          ({ fsg, up } = rebuild());
          dl = createDownloads(up);
          finder = createSearch(up, { settings });
          plans.clear();
          log.info?.(`settings changed by ${user}`);
          return send(res, 200, { settings: view });
        }
      }
      if (req.method === 'POST' && route === '/api/settings/test' && settings) return send(res, 200, { results: await up.test() });
      // Folder picker: sub-folders of the mounted media folder (no symlinks).
      if (req.method === 'GET' && route === '/api/settings/folders' && mediaDir) {
        const rel = String(url.searchParams.get('path') ?? '').replace(/^\/+|\/+$/g, '');
        const abs = path.resolve(mediaDir, rel);
        if (abs !== mediaDir && !abs.startsWith(mediaDir + path.sep)) return send(res, 400, { error: 'Outside the media folder' });
        let entries = [];
        try { entries = await fs.readdir(abs, { withFileTypes: true }); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        return send(res, 200, { path: rel, folders: entries.filter((d) => d.isDirectory()).map((d) => d.name).sort() });
      }
      // Search (read-only) and downloads through Radarr/Sonarr.
      if (finder && req.method === 'GET' && route === '/api/search') return send(res, 200, await finder.search(url.searchParams.get('q')));
      if (finder && req.method === 'GET' && route === '/api/search/profiles') return send(res, 200, await finder.profiles());
      let tm = route.match(/^\/api\/titles\/(movie|series)\/(\d+)(?:\/(releases|download|grab))?$/);
      if (finder && tm) {
        const [, type, id, action] = tm;
        if (req.method === 'GET' && !action) return send(res, 200, await finder.detail(type, id));
        if (req.method === 'GET' && action === 'releases') return send(res, 200, await finder.releases(type, id, { season: url.searchParams.get('season') }));
        if (req.method === 'POST' && (action === 'download' || action === 'grab')) {
          const body = await readJson(req);
          const r = action === 'grab' ? await finder.grab(type, id, body) : type === 'movie' ? await finder.downloadMovie(id) : await finder.downloadSeries(id, body);
          await audit({ user, action: 'download', type, title: r.title, what: r.what, release: action === 'grab' ? String(body.title ?? '').slice(0, 300) : undefined });
          log.info?.(`download ${type} "${r.title}" (${r.what}) by ${user}`);
          return send(res, 200, { ok: true, ...r });
        }
      }
      if (route === '/api/downloads' && req.method === 'GET') {
        if (!dl) return send(res, 409, { error: 'Downloads are not available' });
        return send(res, 200, await dl.list());
      }
      let dm = route.match(/^\/api\/downloads\/([0-9a-f]+)\/(pause|resume|remove)$/);
      if (req.method === 'POST' && dm && dl) {
        const body = await readJson(req);
        const deleteFiles = body.deleteFiles === true;
        const t = await dl.act(dm[1], dm[2], { deleteFiles });
        if (dm[2] === 'remove') {
          await audit({ user, download: t.name, action: deleteFiles ? 'remove download and files' : 'remove download (files kept)', savePath: t.savePath, bytes: deleteFiles ? t.size : 0 });
          if (deleteFiles) Promise.resolve(afterDelete?.()).catch(() => {});
        }
        log.info?.(`${dm[2]} download "${t.name}" by ${user}`);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'GET' && route === '/api/items') {
        if (settings && !settings.get().roots.length) return send(res, 200, { items: [], running: null, needsSetup: true });
        return send(res, 200, { items: (await inventory()).map((i) => publicItem(i)), running: running ? publicJob(running) : null });
      }
      let m = route.match(/^\/api\/items\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        const item = await findItem(decodeURIComponent(m[1]));
        return send(res, 200, { item: publicItem(item), detail: await itemDetail(item, { up, fsg }) });
      }
      if (req.method === 'POST' && route === '/api/plans') {
        const body = await readJson(req);
        if (typeof body.itemId !== 'string') return send(res, 400, { error: 'itemId required' });
        const item = await findItem(body.itemId);
        const selection = { scope: body.scope === 'episodes' ? 'episodes' : 'all', episodes: body.episodes };
        const built = await makePlan(item, selection, { up, fsg });
        prune();
        plans.set(built.plan.token, { ...built, selection, used: false });
        return send(res, 200, { plan: built.plan });
      }
      m = route.match(/^\/api\/plans\/([0-9a-f-]{36})\/execute$/);
      if (req.method === 'POST' && m) {
        const entry = plans.get(m[1]);
        if (!entry || entry.used) return send(res, 410, { error: 'This confirmation was already used or has expired; open it again' });
        if (running) return send(res, 409, { error: `Still deleting "${running.title}"; try again when it finishes` });
        entry.used = true;
        return send(res, 202, { job: publicJob(startJob(entry, user)) });
      }
      m = route.match(/^\/api\/jobs\/([0-9a-f-]{36})$/);
      if (req.method === 'GET' && m) {
        const job = jobs.get(m[1]);
        return job ? send(res, 200, { job: publicJob(job) }) : send(res, 404, { error: 'Unknown deletion' });
      }
      return send(res, 404, { error: 'Not found' });
    } catch (e) {
      const status = e.status ?? 502;
      if (status >= 500) log.error?.(e);
      return send(res, status, { error: e.message });
    }
  };
  handler.jobs = jobs;
  return handler;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const token = (await fs.readFile(process.env.TOKEN_FILE ?? '/run/hub-secrets/modules/media-cleanup.token', 'utf8')).trim();
  if (token.length < 32) throw new Error('Service token is missing or too short');
  const mediaDir = (() => { const d = path.resolve(process.env.MEDIA_DIR ?? '/media'); try { return realpathSync(d); } catch { return d; } })();
  const settings = createSettings(process.env.SETTINGS_FILE ?? '/data/settings.json');
  const rebuild = () => ({
    fsg: createFsGuard({ mediaRoot: mediaDir, dataPrefix: settings.get().appPathPrefix, roots: settings.get().roots }),
    up: createUpstream({ settings: settings.get }),
  });
  // Ask the Disk usage module (if present) to rescan so its chart updates.
  const afterDelete = () => process.env.DISK_USAGE_URL && fetch(`${process.env.DISK_USAGE_URL}/internal/rescan`, { method: 'POST', signal: AbortSignal.timeout(5000) });
  const server = http.createServer(createApp({ token, ...rebuild(), settings, rebuild, mediaDir, afterDelete, auditFile: process.env.AUDIT_FILE }));
  server.requestTimeout = 120000;
  server.listen(Number(process.env.PORT ?? 3041), process.env.HOST ?? '127.0.0.1', () => console.log(`media-cleanup listening on ${process.env.HOST ?? '127.0.0.1'}:${process.env.PORT ?? 3041}`));
}
