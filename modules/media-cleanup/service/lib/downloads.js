// Downloads: qBittorrent torrents with progress/speed/ETA, plus whether Radarr/Sonarr imported
// each finished download (download completion and library import are separate states).

const n = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d);
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

// qBittorrent state → simple phase.
const PHASE = {
  downloading: 'downloading', forcedDL: 'downloading', metaDL: 'getting info', forcedMetaDL: 'getting info',
  stalledDL: 'stalled', queuedDL: 'queued', checkingDL: 'checking', checkingUP: 'checking', checkingResumeData: 'checking',
  allocating: 'checking', moving: 'moving', uploading: 'seeding', forcedUP: 'seeding', stalledUP: 'complete', queuedUP: 'complete',
  pausedDL: 'paused', stoppedDL: 'paused', pausedUP: 'complete', stoppedUP: 'complete', error: 'error', missingFiles: 'error',
};
const isStopped = (s) => /^(stopped|paused)/.test(s);

// Radarr/Sonarr queue state for a finished download.
function importFrom(q) {
  const msg = (q.statusMessages ?? []).flatMap((m) => m.messages ?? [m.title]).filter(Boolean).join(' ') || q.errorMessage || '';
  if (/failed/i.test(q.trackedDownloadState ?? '')) return { state: 'failed', message: msg };
  if (q.trackedDownloadState === 'importing') return { state: 'importing', message: msg };
  if (q.trackedDownloadState === 'imported') return { state: 'imported', message: '' };
  if (q.trackedDownloadStatus === 'warning' || q.trackedDownloadStatus === 'error' || /blocked/i.test(q.trackedDownloadState ?? '')) return { state: 'blocked', message: msg };
  return { state: 'waiting', message: msg };
}

export function createDownloads(up, { cacheMs = 15000, now = () => Date.now() } = {}) {
  let arr = null, arrAt = 0, api = null;

  // Categories, queues and recent import history of Radarr and Sonarr (cached briefly).
  async function arrState() {
    if (arr && now() - arrAt < cacheMs) return arr;
    const out = { categories: new Map(), queue: new Map(), imported: new Map(), errors: [] };
    await Promise.all([['radarr', 'movieCategory'], ['sonarr', 'tvCategory']].filter(([app]) => up.has(app)).map(async ([app, field]) => {
      try {
        const [clients, queue, history] = await Promise.all([
          up.request(app, '/api/v3/downloadclient'),
          up.request(app, '/api/v3/queue?pageSize=500'),
          up.request(app, '/api/v3/history?pageSize=500&eventType=3&sortKey=date&sortDirection=descending'), // 3 = imported
        ]);
        for (const c of clients ?? []) if (c.enable && /qbittorrent/i.test(c.implementation)) {
          const cat = c.fields?.find((f) => f.name === field)?.value;
          if (cat) out.categories.set(cat, app);
        }
        for (const q of queue?.records ?? []) if (q.downloadId) out.queue.set(q.downloadId.toLowerCase(), { app, ...importFrom(q) });
        for (const h of history?.records ?? []) if (h.downloadId && !out.imported.has(h.downloadId.toLowerCase())) out.imported.set(h.downloadId.toLowerCase(), { app, at: h.date });
      } catch (e) { out.errors.push(`${app}: ${e.message}`); }
    }));
    arrAt = now();
    return (arr = out);
  }

  function item(t, a) {
    const state = String(t.state ?? 'unknown');
    const hash = String(t.hash).toLowerCase();
    const done = n(t.progress) >= 1;
    const app = a.queue.get(hash)?.app ?? a.imported.get(hash)?.app ?? a.categories.get(t.category) ?? null;
    let imp = null;
    if (done && app) {
      if (a.imported.has(hash) && !a.queue.has(hash)) imp = { state: 'imported', message: '', at: a.imported.get(hash).at };
      else if (a.queue.has(hash)) { const q = a.queue.get(hash); imp = { state: q.state, message: q.message }; }
      else imp = { state: 'not imported', message: `${app === 'radarr' ? 'Radarr' : 'Sonarr'} has no record of importing it` };
    }
    const eta = n(t.eta, null);
    return {
      hash, name: String(t.name ?? 'Download'), state, phase: PHASE[state] ?? 'unknown', done,
      progress: Math.min(1, n(t.progress)), size: n(t.size), downloaded: n(t.completed, n(t.downloaded)),
      down: n(t.dlspeed), up: n(t.upspeed), eta: eta !== null && eta < 8640000 && !done ? eta : null,
      ratio: n(t.ratio), seeds: n(t.num_seeds), peers: n(t.num_leechs), category: String(t.category ?? ''),
      addedAt: n(t.added_on) ? new Date(t.added_on * 1000).toISOString() : null,
      completedAt: n(t.completion_on) > 0 ? new Date(t.completion_on * 1000).toISOString() : null,
      app, import: imp, stopped: isStopped(state), savePath: String(t.save_path ?? ''),
    };
  }

  async function list() {
    if (!up.has('qb')) throw fail('qBittorrent is not set up (Media cleanup → Settings)', 409);
    const [torrents, transfer, a] = await Promise.all([up.request('qb', '/api/v2/torrents/info'), up.request('qb', '/api/v2/transfer/info'), arrState()]);
    const items = (torrents ?? []).map((t) => item(t, a)).sort((x, y) => (x.done - y.done) || (y.addedAt ?? '').localeCompare(x.addedAt ?? ''));
    return {
      items, warnings: a.errors,
      transfer: { down: n(transfer?.dl_info_speed), up: n(transfer?.up_info_speed), connection: transfer?.connection_status ?? 'unknown' },
    };
  }

  // qBittorrent 5 (Web API 2.11+) renamed pause/resume to stop/start.
  async function verbs() {
    if (!api) {
      const v = String(await up.request('qb', '/api/v2/app/webapiVersion', { text: true })).trim().split('.').map(Number);
      api = v[0] > 2 || (v[0] === 2 && v[1] >= 11) ? { pause: 'stop', resume: 'start' } : { pause: 'pause', resume: 'resume' };
    }
    return api;
  }

  // Only torrents that exist right now; hashes are checked against the current list.
  async function act(hash, action, { deleteFiles = false } = {}) {
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(hash)) throw fail('Bad download id');
    if (!['pause', 'resume', 'remove'].includes(action)) throw fail('Unknown action');
    const t = (await up.request('qb', '/api/v2/torrents/info')).find((x) => String(x.hash).toLowerCase() === hash);
    if (!t) throw fail('That download no longer exists (refresh)', 404);
    const body = new URLSearchParams({ hashes: hash });
    if (action === 'remove') {
      body.set('deleteFiles', deleteFiles ? 'true' : 'false');
      await up.request('qb', '/api/v2/torrents/delete', { method: 'POST', body, text: true });
    } else await up.request('qb', `/api/v2/torrents/${(await verbs())[action]}`, { method: 'POST', body, text: true });
    arr = null;
    return { name: t.name, savePath: t.save_path, size: n(t.size) };
  }

  return { list, act };
}

const label = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

// Prometheus: totals plus one series per download that needs attention (alerts fire on time held).
export function downloadMetrics(d) {
  const out = [
    '# HELP media_download_speed_bytes Current qBittorrent transfer speed.', '# TYPE media_download_speed_bytes gauge',
    `media_download_speed_bytes{direction="down"} ${d.transfer.down}`, `media_download_speed_bytes{direction="up"} ${d.transfer.up}`,
    '# HELP media_downloads Downloads by phase.', '# TYPE media_downloads gauge',
  ];
  const phases = {};
  for (const i of d.items) phases[i.phase] = (phases[i.phase] ?? 0) + 1;
  for (const [p, c] of Object.entries(phases)) out.push(`media_downloads{phase="${label(p)}"} ${c}`);
  const each = (name, help, pick) => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    for (const i of d.items.filter(pick)) out.push(`${name}{name="${label(i.name)}",hash="${i.hash}"} 1`);
  };
  each('media_download_stalled', 'Unfinished and not getting data (no peers or no metadata).', (i) => !i.done && ['stalled', 'getting info'].includes(i.phase));
  each('media_download_error', 'qBittorrent reports an error or missing files.', (i) => i.phase === 'error');
  each('media_download_not_imported', 'Finished, managed by Radarr/Sonarr, but not imported into the library.', (i) => i.import && !['imported', 'importing'].includes(i.import.state));
  return out.join('\n') + '\n';
}
