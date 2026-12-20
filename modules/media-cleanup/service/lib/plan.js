import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { inodeKey } from './fsguard.js';
import { allocationKey, measure, fingerprint } from './inventory.js';

const VIDEO = /\.(mkv|mp4|avi|m4v|mov|wmv|mpg|mpeg|ts|m2ts|webm|iso)$/i;
export const PLAN_TTL_MS = 5 * 60 * 1000;

// Episodes that currently have a file, from Sonarr when it manages the series,
// otherwise from Jellyfin. Keys are what the browser sends back as a selection.
export async function seriesEpisodes(item, { up, fsg }) {
  const byPath = new Map(item.files.map((f) => [f.path, f]));
  const sonarr = item.members.find((e) => e.kind === 'sonarr');
  if (sonarr) {
    const files = new Map(sonarr.episodeFiles.map((f) => [f.id, f]));
    return sonarr.episodes
      .filter((e) => e.hasFile && files.has(e.episodeFileId))
      .map((e) => {
        const ef = files.get(e.episodeFileId);
        const p = fsg.host(ef.path);
        return { key: `sonarr:${e.id}`, season: e.seasonNumber, episode: e.episodeNumber, title: e.title, path: p, file: byPath.get(p) ?? null, sonarrEpisodeId: e.id, sonarrFileId: ef.id, seriesId: sonarr.id };
      });
  }
  const jf = item.members.find((e) => e.kind === 'jellyfin' && e.type === 'series');
  if (!jf) return [];
  const data = await up.request('jellyfin', `/Items?ParentId=${encodeURIComponent(jf.jellyfinId)}&Recursive=true&IncludeItemTypes=Episode&Fields=Path`);
  if (!Array.isArray(data?.Items)) throw new Error('Jellyfin episode list not recognised');
  return data.Items.filter((i) => i.Path).map((i) => {
    const p = fsg.host(i.Path);
    return { key: `jellyfin:${i.Id}`, season: i.ParentIndexNumber ?? 0, episode: i.IndexNumber ?? 0, title: i.Name, path: p, file: byPath.get(p) ?? null, jellyfinId: i.Id };
  });
}

export async function itemDetail(item, ctx) {
  const episodes = item.type === 'series' ? await seriesEpisodes(item, ctx) : [];
  const seasons = new Map();
  for (const e of episodes) {
    if (!seasons.has(e.season)) seasons.set(e.season, []);
    seasons.get(e.season).push({ key: e.key, episode: e.episode, title: e.title, sizeBytes: e.file ? e.file.blocks * 512 : 0, onDisk: Boolean(e.file) });
  }
  const downloads = item.members.filter((e) => e.kind === 'torrent').map((t) => ({
    name: t.title, state: t.record.state, progress: t.record.progress, sizeBytes: t.record.size,
  }));
  return {
    seasons: [...seasons].sort((a, b) => a[0] - b[0]).map(([season, eps]) => ({ season, episodes: eps.sort((a, b) => a.episode - b.episode) })),
    downloads,
    files: item.files.map((f) => ({ path: ctx.fsg.display(f.path), sizeBytes: f.blocks * 512, sharedOutside: f.nlink > item.files.filter((g) => allocationKey(g) === allocationKey(f)).length })),
  };
}

export async function seerrMedia(up) {
  if (!(up.has?.('seerr') ?? true)) return [];
  const out = [];
  for (let skip = 0; ;) {
    const data = await up.request('seerr', `/api/v1/media?take=100&skip=${skip}`);
    if (!Array.isArray(data?.results) || !Number.isFinite(data.pageInfo?.results)) throw new Error('Seerr media list not recognised');
    out.push(...data.results);
    skip += data.results.length;
    if (!data.results.length || out.length >= data.pageInfo.results) return out;
  }
}

export function titleIds(item) {
  const ids = { tmdb: new Set(), tvdb: new Set() };
  for (const e of item.members) {
    if (e.tmdbId) ids.tmdb.add(String(e.tmdbId));
    if (e.tvdbId) ids.tvdb.add(String(e.tvdbId));
    if (e.providerIds?.tmdb) ids.tmdb.add(e.providerIds.tmdb);
    if (e.providerIds?.tvdb) ids.tvdb.add(e.providerIds.tvdb);
  }
  return ids;
}

export function seerrMatches(item, media) {
  const ids = titleIds(item);
  const type = item.type === 'series' ? 'tv' : item.type === 'movie' ? 'movie' : null;
  if (!type) return [];
  return media.filter((m) => m.mediaType === type && (ids.tmdb.has(String(m.tmdbId)) || (type === 'tv' && ids.tvdb.has(String(m.tvdbId)))));
}

// Deletion must be permanent: refuse when a recycle bin or qBittorrent's trash mode would keep the bytes.
export async function permanentDeletionProblems(item, up, needs) {
  const problems = [];
  if (needs.torrents) {
    const pref = await up.request('qb', '/api/v2/app/preferences');
    if (pref.torrent_content_remove_option !== 'Delete') problems.push('qBittorrent moves removed downloads to the trash instead of deleting them. Set "When removing content" to Delete in qBittorrent first.');
  }
  for (const app of ['radarr', 'sonarr']) {
    if (!needs[app]) continue;
    const mm = await up.request(app, '/api/v3/config/mediamanagement');
    if (typeof mm.recycleBin !== 'string' || mm.recycleBin.trim()) problems.push(`${app === 'radarr' ? 'Radarr' : 'Sonarr'} has a recycle bin configured, so deleted files would be kept. Clear it first.`);
  }
  return problems;
}

const sidecarsOf = (videoPath, files) => {
  const dir = path.dirname(videoPath);
  const stem = path.basename(videoPath).replace(/\.[^.]+$/, '');
  return files.filter((f) => path.dirname(f.path) === dir && f.path !== videoPath && !VIDEO.test(f.path) && path.basename(f.path).startsWith(stem));
};

const gib = (b) => `${(b / 2 ** 30).toFixed(2)} GiB`;

// Build an exact, reviewable plan. Nothing is changed here.
export async function makePlan(item, selection, ctx) {
  const { up, fsg } = ctx;
  if (item.blocked.length) throw Object.assign(new Error(item.blocked.join(' ')), { status: 409 });
  const scope = selection?.scope === 'episodes' ? 'episodes' : 'all';
  const torrents = item.members.filter((e) => e.kind === 'torrent');
  const radarr = item.members.filter((e) => e.kind === 'radarr');
  const sonarr = item.members.filter((e) => e.kind === 'sonarr');
  const jellyfin = item.members.filter((e) => e.kind === 'jellyfin');
  const warnings = [];
  const actions = { radarrMovies: [], sonarrSeries: [], sonarrEpisodes: null, torrents: [], files: [], jellyfinItems: [], jellyfinSeriesIds: [], jellyfinEpisodePaths: [], seerrMedia: [] };
  let files;
  let selectedEpisodes = [];

  if (scope === 'all') {
    files = item.files;
    actions.radarrMovies = radarr.map((e) => e.id);
    actions.sonarrSeries = sonarr.map((e) => e.id);
    actions.torrents = torrents.map((t) => t.hash);
    actions.jellyfinItems = jellyfin.map((j) => j.jellyfinId);
    actions.seerrMedia = seerrMatches(item, await seerrMedia(up)).map((m) => ({ id: m.id, mediaType: m.mediaType, tmdbId: m.tmdbId, tvdbId: m.tvdbId }));
  } else {
    if (item.type !== 'series') throw Object.assign(new Error('Episode selection only applies to series'), { status: 400 });
    const keys = new Set(Array.isArray(selection.episodes) ? selection.episodes : []);
    const episodes = await seriesEpisodes(item, ctx);
    const picked = episodes.filter((e) => keys.has(e.key));
    if (!picked.length || picked.length !== keys.size) throw Object.assign(new Error('Selected episodes were not found; reload and select again'), { status: 400 });
    // One file can hold several episodes; deleting it removes all of them.
    const paths = new Set(picked.map((e) => e.path));
    selectedEpisodes = episodes.filter((e) => paths.has(e.path));
    const extra = selectedEpisodes.filter((e) => !keys.has(e.key));
    if (extra.length) warnings.push(`These episodes share a file with your selection and are deleted too: ${extra.map((e) => `S${e.season}E${e.episode}`).join(', ')}.`);
    const targets = new Set(selectedEpisodes.filter((e) => e.file).map((e) => inodeKey(e.file)));
    const chosen = new Map();
    for (const f of item.files) if (targets.has(inodeKey(f))) chosen.set(f.path, f);
    for (const e of selectedEpisodes) if (e.file) for (const s of sidecarsOf(e.path, item.files)) chosen.set(s.path, s);
    // A download that holds a deleted episode is removed with its data; otherwise qBittorrent
    // would keep reporting missing files. Episodes you keep stay in the library.
    for (const t of torrents) {
      if (!t.files.some((f) => targets.has(inodeKey(f)))) continue;
      actions.torrents.push(t.hash);
      const others = t.files.filter((f) => !targets.has(inodeKey(f)));
      const onlyCopies = others.filter((f) => !item.files.some((g) => g.path !== f.path && inodeKey(g) === inodeKey(f)));
      for (const f of t.files) chosen.set(f.path, f);
      if (others.length) warnings.push(`Download "${t.title}" also contains episodes you are keeping. It is removed from qBittorrent (stops seeding); the kept episodes stay in your library.`);
      if (onlyCopies.length) warnings.push(`Download "${t.title}" has ${onlyCopies.length} file(s) that exist only in the download and will be deleted: ${onlyCopies.map((f) => path.basename(f.path)).join(', ')}.`);
    }
    files = [...chosen.values()].sort((a, b) => a.path.localeCompare(b.path));
    if (sonarr.length) {
      const sm = selectedEpisodes.filter((e) => e.sonarrFileId);
      actions.sonarrEpisodes = { seriesId: sonarr[0].id, fileIds: [...new Set(sm.map((e) => e.sonarrFileId))], episodeIds: sm.map((e) => e.sonarrEpisodeId) };
    }
    actions.jellyfinEpisodePaths = [...paths];
    actions.jellyfinSeriesIds = jellyfin.filter((j) => j.type === 'series').map((j) => j.jellyfinId);
  }
  actions.files = files.map(({ path: p, dev, ino, size, mtimeMs }) => ({ path: p, dev, ino, size, mtimeMs }));

  const problems = await permanentDeletionProblems(item, up, { torrents: actions.torrents.length > 0, radarr: actions.radarrMovies.length > 0, sonarr: actions.sonarrSeries.length > 0 || Boolean(actions.sonarrEpisodes) });
  if (problems.length) throw Object.assign(new Error(problems.join(' ')), { status: 409 });

  const { reclaimableBytes, sizeBytes } = measure(files);
  if (sizeBytes > reclaimableBytes) warnings.push(`${gib(sizeBytes - reclaimableBytes)} of these files is hardlinked from somewhere else and stays on disk.`);
  if (!files.length && scope === 'all') warnings.push('Nothing of this title is on disk; only its records are removed.');

  const steps = [];
  if (actions.radarrMovies.length) steps.push(`Radarr: remove "${radarr[0].title}" and its files`);
  if (actions.sonarrSeries.length) steps.push(`Sonarr: remove "${sonarr[0].title}" and all its files`);
  if (actions.sonarrEpisodes) steps.push(`Sonarr: delete ${actions.sonarrEpisodes.fileIds.length} episode file(s) and stop monitoring those episodes, so they are not downloaded again`);
  if (actions.torrents.length) steps.push(`qBittorrent: remove ${actions.torrents.length} download(s) with their data`);
  if (files.length) steps.push(`Disk: delete ${files.length} file(s) and empty folders left behind`);
  if (scope === 'all' && jellyfin.length) steps.push('Jellyfin: remove from the library');
  if (scope === 'episodes') steps.push('Jellyfin: remove the deleted episodes from the library');
  if (actions.seerrMedia.length) steps.push(`Seerr: remove ${actions.seerrMedia.length} record(s) and their requests (it can be requested again)`);
  else if (scope === 'all' && (radarr.length || sonarr.length || jellyfin.length)) steps.push('Seerr: refresh availability');
  if (scope === 'episodes') steps.push('Seerr: refresh availability');

  const plan = {
    token: randomUUID(),
    itemId: item.id,
    title: item.title,
    type: item.type,
    scope,
    episodes: selectedEpisodes.map((e) => ({ key: e.key, season: e.season, episode: e.episode, title: e.title })),
    reclaimableBytes,
    sizeBytes,
    steps,
    warnings,
    downloads: torrents.filter((t) => actions.torrents.includes(t.hash)).map((t) => t.title),
    files: files.map((f) => ({ path: fsg.display(f.path), sizeBytes: f.blocks * 512 })),
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + PLAN_TTL_MS).toISOString(),
  };
  return { plan, actions, fingerprint: snapshot(item, scope, selectedEpisodes) };
}

// Identity of everything a plan depends on; execution recomputes it and refuses on any change.
export function snapshot(item, scope, selectedEpisodes = []) {
  return fingerprint({
    id: item.id,
    scope,
    members: item.members.map((e) => e.key).sort(),
    files: item.files.map((f) => [f.path, f.dev, f.ino, f.size, f.mtimeMs]),
    episodes: selectedEpisodes.map((e) => [e.key, e.path]),
  });
}
