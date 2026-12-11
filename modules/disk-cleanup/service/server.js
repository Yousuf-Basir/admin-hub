// Disk cleanup module: rules + schedule (via Grafana's Admin proxy), previews, runs, audit log, Prometheus metrics.
import http from 'node:http';
import * as fs from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { KINDS, preview, execute } from './lib/rules.js';
import { createSettings, createState, dueSlot, nextRun } from './lib/settings.js';
import { createHost, findDockerSocket } from './lib/host.js';

export function createApp({ token, settings, state, host, auditFile = null, log = console, clock = () => new Date() }) {
  const expected = Buffer.from(token);
  const previews = new Map(); // rule id → preview
  let running = null, tick = null, previewing = null;

  function audit(entry) {
    if (!auditFile) return;
    try { fs.appendFileSync(auditFile, JSON.stringify(entry) + '\n', { mode: 0o600 }); } catch (e) { log.error?.(`audit write failed: ${e.message}`); }
  }
  const ruleById = (id) => settings.get().rules.find((r) => r.id === id);

  async function refreshPreviews(ids) {
    const rules = settings.get().rules.filter((r) => !ids || ids.includes(r.id));
    for (const r of rules) previews.set(r.id, await preview(host, r, clock().getTime()));
  }
  function previewAll(ids) {
    if (previewing && !ids) return previewing;
    const p = refreshPreviews(ids).catch((e) => log.error?.(`preview failed: ${e.message}`));
    if (!ids) previewing = p.finally(() => { previewing = null; });
    return p;
  }

  // One run at a time. `only` = { ruleId: [paths] } for manual rules.
  function start(ids, { user, trigger, only = {} }) {
    if (running) throw Object.assign(new Error('A cleanup is already running'), { status: 409 });
    const rules = ids.map(ruleById).filter(Boolean);
    const run = { id: clock().toISOString(), trigger, user, startedAt: clock().toISOString(), current: null, results: [] };
    running = run;
    (async () => {
      for (const r of rules) {
        run.current = r.id;
        let res;
        try { res = await execute(host, r, { now: clock().getTime(), only: only[r.id] ?? (KINDS[r.kind].manual ? [] : null) }); } catch (e) { res = { rule: r.id, name: r.name, ok: false, freedBytes: 0, plannedBytes: 0, removed: [], errors: [e.message] }; }
        run.results.push(res);
        log.info?.(`${r.id}: freed ${Math.round(res.freedBytes / 1048576)} MiB, ${res.removed.length} removed, ${res.errors.length} errors`);
      }
      run.current = null;
      run.finishedAt = clock().toISOString();
      run.freedBytes = run.results.reduce((a, r) => a + r.freedBytes, 0);
      run.ok = run.results.every((r) => r.ok);
      audit(run);
      const s = state.get();
      const summary = { ...run, results: run.results.map((r) => ({ ...r, removed: r.removed.slice(0, 50), removedCount: r.removed.length })) };
      state.save({ ...s, freedTotal: (s.freedTotal ?? 0) + run.freedBytes, runs: [summary, ...(s.runs ?? [])].slice(0, 30) });
    })().catch((e) => log.error?.(`run failed: ${e.message}`)).finally(() => { running = null; previewAll(); });
    return run;
  }

  function onTick() {
    const s = settings.get(), st = state.get();
    const slot = dueSlot(s, clock(), st.lastScheduled);
    if (!slot || running) return;
    state.save({ ...st, lastScheduled: slot });
    const ids = s.rules.filter((r) => r.enabled && !KINDS[r.kind].manual).map((r) => r.id);
    log.info?.(`scheduled run (${slot}): ${ids.join(', ')}`);
    start(ids, { user: 'schedule', trigger: 'schedule' });
  }

  function metrics() {
    const st = state.get(), last = st.runs?.[0];
    const esc = (x) => String(x).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const lines = [
      '# HELP disk_cleanup_reclaimable_bytes What each rule would free now (last preview).',
      '# TYPE disk_cleanup_reclaimable_bytes gauge',
      ...settings.get().rules.filter((r) => previews.has(r.id)).map((r) => `disk_cleanup_reclaimable_bytes{rule="${esc(r.id)}",name="${esc(r.name)}"} ${previews.get(r.id).bytes ?? 0}`),
      '# HELP disk_cleanup_freed_bytes_total Disk space freed by all runs.',
      '# TYPE disk_cleanup_freed_bytes_total counter',
      `disk_cleanup_freed_bytes_total ${st.freedTotal ?? 0}`,
    ];
    if (last) {
      lines.push('# HELP disk_cleanup_last_run_timestamp_seconds When the last run finished.', '# TYPE disk_cleanup_last_run_timestamp_seconds gauge',
        `disk_cleanup_last_run_timestamp_seconds ${Math.floor(Date.parse(last.finishedAt) / 1000)}`,
        '# HELP disk_cleanup_last_run_ok 1 if every rule in the last run succeeded.', '# TYPE disk_cleanup_last_run_ok gauge',
        `disk_cleanup_last_run_ok ${last.ok ? 1 : 0}`,
        '# HELP disk_cleanup_last_run_freed_bytes Space freed by the last run.', '# TYPE disk_cleanup_last_run_freed_bytes gauge',
        `disk_cleanup_last_run_freed_bytes ${last.freedBytes}`);
    }
    return lines.join('\n') + '\n';
  }

  const send = (res, status, body, type = 'application/json') => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  async function readJson(req) {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw Object.assign(new Error('JSON body required'), { status: 415 });
    let size = 0; const chunks = [];
    for await (const c of req) { size += c.length; if (size > 262144) throw Object.assign(new Error('Request too large'), { status: 413 }); chunks.push(c); }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
  }
  const kindsInfo = () => Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [k, { label: v.label, description: v.description, params: v.params, defaults: v.defaults, manual: Boolean(v.manual), multiple: Boolean(v.multiple) }]));

  const handler = async (req, res) => {
    try {
      const url = new URL(req.url, 'http://local');
      const route = url.pathname.replace(/\/+$/, '');
      if (req.method === 'GET' && route === '/metrics') return send(res, 200, metrics(), 'text/plain; version=0.0.4');

      const given = Buffer.from(String(req.headers['x-module-token'] ?? ''));
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return send(res, 401, { error: 'Not authorised' });
      const user = req.headers['x-grafana-user'] ?? 'unknown';

      if (req.method === 'GET' && route === '/api/status') {
        const s = settings.get(), st = state.get();
        return send(res, 200, {
          settings: s, kinds: kindsInfo(), previewing: Boolean(previewing),
          previews: Object.fromEntries(previews), running, lastRun: st.runs?.[0] ?? null,
          nextRun: nextRun(s, clock(), st.lastScheduled), freedTotal: st.freedTotal ?? 0,
        });
      }
      if (req.method === 'GET' && route === '/api/history') return send(res, 200, { runs: state.get().runs ?? [] });
      if (req.method === 'POST' && route === '/api/preview') {
        const { ids } = await readJson(req);
        await previewAll(Array.isArray(ids) ? ids : undefined);
        return send(res, 200, { previews: Object.fromEntries(previews) });
      }
      if (req.method === 'POST' && route === '/api/run') {
        const body = await readJson(req);
        const s = settings.get();
        const ids = Array.isArray(body.ids) ? body.ids : s.rules.filter((r) => r.enabled && !KINDS[r.kind].manual).map((r) => r.id);
        for (const id of ids) if (!ruleById(id)) return send(res, 400, { error: `Unknown rule ${id}` });
        const only = {};
        for (const [id, paths] of Object.entries(body.only ?? {})) {
          if (!ruleById(id) || !Array.isArray(paths) || !paths.every((p) => typeof p === 'string')) return send(res, 400, { error: 'Invalid selection' });
          only[id] = paths;
        }
        for (const id of ids) if (KINDS[ruleById(id).kind].manual && !only[id]?.length) return send(res, 400, { error: `${ruleById(id).name}: choose what to delete first` });
        const run = start(ids, { user, trigger: 'manual', only });
        log.info?.(`run started by ${user}: ${ids.join(', ')}`);
        return send(res, 202, { run });
      }
      if (req.method === 'PUT' && route === '/api/settings') {
        if (running) return send(res, 409, { error: 'Wait for the running cleanup to finish' });
        const s = settings.save(await readJson(req));
        log.info?.(`settings changed by ${user}`);
        for (const id of previews.keys()) if (!s.rules.some((r) => r.id === id)) previews.delete(id);
        previewAll();
        return send(res, 200, { settings: s });
      }
      return send(res, 404, { error: 'Not found' });
    } catch (e) {
      const status = e.status && e.status < 500 ? e.status : 500;
      if (status >= 500) log.error?.(e.message);
      return send(res, status, { error: status < 500 ? e.message : 'Disk cleanup error' });
    }
  };
  handler.start = () => { tick = setInterval(onTick, 30000); tick.unref?.(); onTick(); return previewAll(); };
  handler.stop = () => clearInterval(tick);
  handler.tick = onTick;
  handler.idle = async () => { while (running || previewing) await new Promise((r) => setTimeout(r, 20)); };
  return handler;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const token = fs.readFileSync(process.env.TOKEN_FILE ?? '/run/hub-secrets/modules/disk-cleanup.token', 'utf8').trim();
  if (token.length < 32) throw new Error('Service token is missing or too short');
  const app = createApp({
    token,
    settings: createSettings(process.env.SETTINGS_FILE ?? '/data/settings.json'),
    state: createState(process.env.STATE_FILE ?? '/data/state.json'),
    // macOS: file rules need GNU tools, so only Docker rules run there.
    host: createHost({ mode: process.platform === 'darwin' && (process.env.HOST_CONTROL ?? 'on') === 'on' ? 'docker' : (process.env.HOST_CONTROL ?? 'on'),
      socket: process.env.DOCKER_SOCKET || findDockerSocket() }),
    auditFile: process.env.AUDIT_FILE ?? '/data/runs.jsonl',
  });
  const host = process.env.HOST ?? '127.0.0.1', port = Number(process.env.PORT ?? 3047);
  http.createServer(app).listen(port, host, () => { console.log(`disk-cleanup listening on ${host}:${port}`); app.start(); });
}
