import * as fs from 'node:fs/promises';
import path from 'node:path';
import { makePlan, seerrMedia } from './plan.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freeBytes(root) {
  const s = await fs.statfs(root);
  return s.bavail * s.bsize;
}

// What is still present from a plan; empty means everything is gone.
async function leftovers(actions, { up, fsg }) {
  const left = [];
  for (const id of actions.radarrMovies) if (await up.request('radarr', `/api/v3/movie/${id}`, { allow404: true })) left.push('the Radarr movie');
  for (const id of actions.sonarrSeries) if (await up.request('sonarr', `/api/v3/series/${id}`, { allow404: true })) left.push('the Sonarr series');
  for (const id of actions.sonarrEpisodes?.fileIds ?? []) if (await up.request('sonarr', `/api/v3/episodefile/${id}`, { allow404: true })) left.push('a Sonarr episode file');
  if (actions.torrents.length) {
    const n = (await up.request('qb', '/api/v2/torrents/info')).filter((t) => actions.torrents.includes(t.hash.toLowerCase())).length;
    if (n) left.push(`${n} download(s) in qBittorrent`);
  }
  for (const f of actions.files) if (await fsg.exists(f.path)) left.push(`file ${fsg.display(f.path)}`);
  return left;
}

// Run a confirmed plan, reporting each step to onStep for the progress view.
// Throws only before anything is changed. Once work starts, a failure stops
// the remaining steps and returns a 'partial' receipt with a fresh read-back.
export async function executePlan(entry, ctx, onStep = () => {}) {
  const { up, fsg, findItem } = ctx;
  const { plan, actions } = entry;
  if (Date.now() > Date.parse(plan.expiresAt)) throw Object.assign(new Error('This confirmation expired; open it again'), { status: 410 });

  // Rebuild the plan from the live stack and refuse if anything moved since confirmation.
  const item = await findItem(plan.itemId);
  const fresh = await makePlan(item, entry.selection, { up, fsg });
  if (fresh.fingerprint !== entry.fingerprint || JSON.stringify(fresh.actions) !== JSON.stringify(actions)) {
    throw Object.assign(new Error('This title changed since you opened the confirmation; open it again'), { status: 409 });
  }
  for (const f of actions.files) await fsg.safe(f.path);

  const before = await freeBytes(fsg.root);
  const steps = [];
  const errors = [];
  let ok = true;
  async function run(label, fn, { always = false, fatal = true } = {}) {
    if (!ok && !always) return;
    const s = { label, status: 'running' };
    steps.push(s);
    onStep(steps);
    try {
      s.detail = (await fn()) || undefined;
      s.status = 'done';
    } catch (e) {
      s.status = fatal ? 'failed' : 'warning';
      s.detail = e.message;
      if (fatal) { ok = false; errors.push(`${label}: ${e.message}`); }
    }
    onStep(steps);
  }

  for (const id of actions.radarrMovies) {
    await run('Radarr: remove the movie and its files', () => up.request('radarr', `/api/v3/movie/${id}?deleteFiles=true&addImportExclusion=false`, { method: 'DELETE', timeoutMs: 120000 }));
  }
  for (const id of actions.sonarrSeries) {
    await run('Sonarr: remove the series and its files', () => up.request('sonarr', `/api/v3/series/${id}?deleteFiles=true&addImportListExclusion=false`, { method: 'DELETE', timeoutMs: 120000 }));
  }
  if (actions.sonarrEpisodes) {
    const se = actions.sonarrEpisodes;
    await run('Sonarr: stop monitoring these episodes', () => up.request('sonarr', '/api/v3/episode/monitor', { method: 'PUT', json: { episodeIds: se.episodeIds, monitored: false } }));
    if (se.fileIds.length) await run('Sonarr: delete the episode files', () => up.request('sonarr', '/api/v3/episodefile/bulk', { method: 'DELETE', json: { episodeFileIds: se.fileIds }, timeoutMs: 120000 }));
  }
  if (actions.torrents.length) {
    await run(`qBittorrent: remove ${actions.torrents.length} download(s) and their data`, () => up.request('qb', '/api/v2/torrents/delete', { method: 'POST', body: new URLSearchParams({ hashes: actions.torrents.join('|'), deleteFiles: 'true' }) }));
  }
  if (actions.files.length) {
    await run('Disk: delete the remaining files and empty folders', async () => {
      let removed = 0;
      // Only the exact files from the confirmation, and only if they are still the same file.
      for (const f of actions.files) {
        await fsg.safe(f.path);
        let st;
        try { st = await fs.lstat(f.path); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
        if (!st.isFile() || st.dev !== f.dev || st.ino !== f.ino || st.size !== f.size || st.mtimeMs !== f.mtimeMs) throw new Error(`A file changed while deleting, stopped at ${fsg.display(f.path)}`);
        // A download or library app can finish deleting between lstat and unlink.
        try { await fs.unlink(f.path); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
        removed++;
      }
      const dirs = new Set();
      for (const f of actions.files) for (let d = path.dirname(f.path); fsg.deletable(d); d = path.dirname(d)) dirs.add(d);
      for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
        await fsg.safe(d);
        try { await fs.rmdir(d); } catch (e) { if (!['ENOENT', 'ENOTEMPTY', 'ENOTDIR', 'EEXIST'].includes(e.code)) throw e; }
      }
      return removed ? `${removed} file(s) deleted directly` : 'The apps had already removed every file';
    });
  }

  // Always read back, also after a failure, so the receipt says what is really left.
  await run('Check that everything is gone', async () => {
    const deadline = Date.now() + 15000;
    for (;;) {
      const left = await leftovers(actions, ctx);
      if (!left.length) return 'Nothing left on disk or in the download apps';
      if (!ok || Date.now() > deadline) throw new Error(`Still present: ${left.slice(0, 5).join('; ')}`);
      await sleep(1000);
    }
  }, { always: true });

  // Jellyfin: remove library entries, only once their files are confirmed gone
  // (Jellyfin's own delete would otherwise delete files too).
  const jellyfinWork = actions.jellyfinItems.length || actions.jellyfinEpisodePaths.length;
  if (jellyfinWork) {
    await run('Jellyfin: remove from the library', async () => {
      const targets = [];
      if (plan.scope === 'episodes') {
        const gone = new Set(actions.jellyfinEpisodePaths);
        for (const sid of actions.jellyfinSeriesIds) {
          const data = await up.request('jellyfin', `/Items?ParentId=${encodeURIComponent(sid)}&Recursive=true&IncludeItemTypes=Episode&Fields=Path`);
          for (const i of data?.Items ?? []) if (i.Path && gone.has(fsg.host(i.Path))) targets.push(i);
        }
      } else if (actions.jellyfinItems.length) {
        const data = await up.request('jellyfin', `/Items?Ids=${actions.jellyfinItems.map(encodeURIComponent).join(',')}&Fields=Path`);
        targets.push(...(data?.Items ?? []));
      }
      for (const i of targets) {
        if (i.Path && fsg.deletable(fsg.host(i.Path)) && await fsg.exists(fsg.host(i.Path))) throw new Error(`"${i.Name}" still has files on disk, so it was left in Jellyfin`);
        await up.request('jellyfin', `/Items/${encodeURIComponent(i.Id)}`, { method: 'DELETE', allow404: true });
      }
      return targets.length ? `${targets.length} library entr${targets.length === 1 ? 'y' : 'ies'} removed` : 'Already gone from the library';
    });
  }

  if (actions.seerrMedia.length) {
    await run('Seerr: remove the title and its requests', async () => {
      for (const m of actions.seerrMedia) await up.request('seerr', `/api/v1/media/${m.id}`, { method: 'DELETE', allow404: true });
      const ids = new Set(actions.seerrMedia.map((m) => m.id));
      if ((await seerrMedia(up)).some((m) => ids.has(m.id))) throw new Error('Seerr still lists the title');
      return 'Removed; it can be requested again';
    });
  }
  if ((up.has?.('seerr') ?? true) && (plan.scope === 'episodes' || (!actions.seerrMedia.length && jellyfinWork))) {
    await run('Seerr: refresh availability', async () => {
      await up.request('seerr', '/api/v1/settings/jobs/jellyfin-full-scan/run', { method: 'POST' });
      return 'Refresh started';
    }, { fatal: false });
  }

  const after = await freeBytes(fsg.root);
  return {
    status: ok ? 'complete' : 'partial',
    title: plan.title,
    steps,
    errors,
    freedBytes: Math.max(0, after - before),
    finishedAt: new Date().toISOString(),
  };
}
