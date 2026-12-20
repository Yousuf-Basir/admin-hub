import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { inodeKey } from './fsguard.js';

// ---------------------------------------------------------------------------
// Sources: everything the media stack knows about, read through its APIs.
// ---------------------------------------------------------------------------

async function history(up, app) {
  const out = [];
  for (let page = 1; page < 1000; page++) {
    const data = await up.request(app, `/api/v3/history?page=${page}&pageSize=1000&sortKey=date&sortDirection=descending`);
    if (!Array.isArray(data?.records) || !Number.isFinite(data.totalRecords)) throw new Error(`${app} history format not recognised`);
    out.push(...data.records);
    if (!data.records.length || out.length >= data.totalRecords) return out;
  }
  throw new Error(`${app} history is too long to read`);
}

export async function loadSources(up) {
  // Apps that are not set up count as empty.
  const on = (app, fn, empty) => ((up.has?.(app) ?? true) ? fn() : empty);
  const [movies, series, torrents, jf, libraries, radarrHistory, sonarrHistory] = await Promise.all([
    on('radarr', () => up.request('radarr', '/api/v3/movie'), []),
    on('sonarr', () => up.request('sonarr', '/api/v3/series'), []),
    on('qb', () => up.request('qb', '/api/v2/torrents/info'), []),
    on('jellyfin', () => up.request('jellyfin', '/Items?Recursive=true&IncludeItemTypes=Movie,Series&Fields=Path,ProviderIds,ProductionYear'), { Items: [] }),
    on('jellyfin', () => up.request('jellyfin', '/Library/VirtualFolders'), []),
    on('radarr', () => history(up, 'radarr'), []),
    on('sonarr', () => history(up, 'sonarr'), []),
  ]);
  if (![movies, series, torrents, jf?.Items, libraries].every(Array.isArray)) throw new Error('A media app returned an unrecognised response');
  await Promise.all(series.map(async (s) => {
    [s._episodes, s._files] = await Promise.all([
      up.request('sonarr', `/api/v3/episode?seriesId=${s.id}`),
      up.request('sonarr', `/api/v3/episodefile?seriesId=${s.id}`),
    ]);
  }));
  await Promise.all(torrents.map(async (t) => {
    t._files = await up.request('qb', `/api/v2/torrents/files?hash=${encodeURIComponent(t.hash)}`);
  }));
  return { movies, series, torrents, jellyfin: jf.Items, libraries, histories: { radarr: radarrHistory, sonarr: sonarrHistory } };
}

// ---------------------------------------------------------------------------
// Inventory: entities from every source, grouped into titles.
// Two entities belong to the same title when they share a file (hardlink),
// one's folder contains the other's, their provider IDs match, or the
// manager's history says it grabbed that torrent.
// ---------------------------------------------------------------------------

const providers = (ids = {}) => Object.fromEntries(Object.entries(ids).map(([k, v]) => [k.toLowerCase(), String(v)]));
const num = (v) => (Number.isInteger(v) && v > 0 ? v : null);

export async function buildInventory(src, fsg) {
  const entities = [];
  const add = (e) => { e.blocked ??= []; e.files ??= []; entities.push(e); return e; };
  const scan = async (e, p) => { try { e.files.push(...await fsg.tree(p)); } catch (err) { e.blocked.push(err.message); } };
  const hostOrNull = (p) => { try { return fsg.host(p); } catch { return null; } };

  for (const m of src.movies) {
    const e = add({ kind: 'radarr', key: `radarr:${m.id}`, type: 'movie', id: m.id, title: m.title, year: m.year, path: hostOrNull(m.path), tmdbId: num(m.tmdbId), record: m });
    if (!e.path || !fsg.deletable(e.path)) e.blocked.push(`Radarr folder is outside the media library: ${m.path}`);
    else await scan(e, e.path);
  }

  for (const s of src.series) {
    const e = add({ kind: 'sonarr', key: `sonarr:${s.id}`, type: 'series', id: s.id, title: s.title, year: s.year, path: hostOrNull(s.path), tvdbId: num(s.tvdbId), tmdbId: num(s.tmdbId), record: s, episodes: s._episodes ?? [], episodeFiles: s._files ?? [] });
    if (!e.path || !fsg.deletable(e.path)) e.blocked.push(`Sonarr folder is outside the media library: ${s.path}`);
    else await scan(e, e.path);
  }

  const libraryRoots = src.libraries.flatMap((l) => l.Locations ?? []).map(hostOrNull).filter(Boolean);
  const jfMoviePaths = src.jellyfin.filter((i) => i.Type === 'Movie' && i.Path).map((i) => hostOrNull(i.Path));
  for (const i of src.jellyfin) {
    const p = i.Path ? hostOrNull(i.Path) : null;
    let root = p;
    // A movie in its own folder owns that folder (subtitles, artwork); a folder shared with other movies does not.
    if (i.Type === 'Movie' && p) {
      const dir = path.dirname(p);
      const shared = jfMoviePaths.some((o) => o !== p && o && fsg.within(o, dir));
      if (!libraryRoots.includes(dir) && !shared) root = dir;
    }
    const e = add({ kind: 'jellyfin', key: `jellyfin:${i.Id}`, type: i.Type === 'Series' ? 'series' : 'movie', jellyfinId: i.Id, title: i.Name, year: i.ProductionYear, path: root, providerIds: providers(i.ProviderIds) });
    if (!root || !fsg.deletable(root)) e.blocked.push(`Jellyfin item is outside the media library: ${i.Path ?? '(no path)'}`);
    else await scan(e, root);
  }

  for (const t of src.torrents) {
    const hash = t.hash.toLowerCase();
    const e = add({ kind: 'torrent', key: `torrent:${hash}`, type: 'download', hash, title: t.name, record: t, path: null, listed: [] });
    try {
      e.listed = (t._files ?? []).map((f) => fsg.host(path.posix.join(t.save_path, f.name)));
      const content = t.content_path ? fsg.host(t.content_path) : null;
      if (content && fsg.deletable(content)) {
        e.path = content;
        await scan(e, content);
        if (e.listed.some((p) => !fsg.within(p, content))) e.blocked.push(`Download "${t.name}" has files outside its own folder`);
      } else {
        // No own folder (files placed directly in a category folder): take exactly the listed files.
        for (const p of e.listed) await scan(e, p);
      }
    } catch (err) { e.blocked.push(err.message); }
  }

  // Leftovers: anything in the media folders that no app knows about.
  const claimed = entities.flatMap((e) => [e.path, ...e.files.map((f) => f.path), ...(e.listed ?? [])]).filter(Boolean);
  for (const dir of fsg.allowed) {
    for (const child of await fsg.children(dir)) {
      if (claimed.some((c) => fsg.within(c, child) || fsg.within(child, c))) continue;
      const e = { kind: 'leftover', key: `leftover:${fsg.display(child)}`, type: 'leftover', title: path.basename(child), path: child, blocked: [], files: [] };
      await scan(e, child);
      if (e.files.length) add(e);
    }
  }

  // SSHFS can assign different inode numbers to two names for one remote file.
  // Only adjust allocation, never grouping, path checks or deletion identities.
  if (process.platform === 'linux') {
    try {
      const snapshot = JSON.parse(await readFile('/run/admin-hub-media/allocation.json', 'utf8'));
      const age = Date.now() - snapshot.created;
      if (snapshot.root === fsg.root && age >= 0 && age < 120000) {
        applyAllocation(entities.flatMap(e => e.files), fsg.root, snapshot.rows);
      }
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn('Media allocation snapshot unavailable');
    }
  }
  return group(entities, src, fsg);
}

function group(entities, src, fsg) {
  const byKey = new Map(entities.map((e) => [e.key, e]));
  const parent = new Map(entities.map((e) => [e.key, e.key]));
  const find = (k) => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
  const union = (a, b) => { if (byKey.has(a) && byKey.has(b)) parent.set(find(a), find(b)); };

  const byInode = new Map();
  for (const e of entities) for (const f of e.files) {
    const k = inodeKey(f);
    if (byInode.has(k)) union(byInode.get(k), e.key); else byInode.set(k, e.key);
  }
  const managers = entities.filter((e) => e.kind === 'radarr' || e.kind === 'sonarr');
  for (const j of entities.filter((e) => e.kind === 'jellyfin')) {
    for (const m of managers) {
      if (m.type !== j.type) continue;
      const samePlace = j.path && m.path && (fsg.within(j.path, m.path) || fsg.within(m.path, j.path));
      const sameIds = m.kind === 'radarr'
        ? m.tmdbId && j.providerIds.tmdb === String(m.tmdbId)
        : (m.tvdbId && j.providerIds.tvdb === String(m.tvdbId)) || (m.tmdbId && j.providerIds.tmdb === String(m.tmdbId));
      if (samePlace || sameIds) union(j.key, m.key);
    }
  }
  for (const r of src.histories.radarr) if (r.downloadId && r.movieId) union(`radarr:${r.movieId}`, `torrent:${r.downloadId.toLowerCase()}`);
  for (const r of src.histories.sonarr) if (r.downloadId && r.seriesId) union(`sonarr:${r.seriesId}`, `torrent:${r.downloadId.toLowerCase()}`);

  const groups = new Map();
  for (const e of entities) {
    const root = find(e.key);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(e);
  }

  const items = [];
  for (const members of groups.values()) {
    const pick = (kind) => members.filter((e) => e.kind === kind);
    const mgr = [...pick('radarr'), ...pick('sonarr')];
    const jf = pick('jellyfin');
    const torrents = pick('torrent');
    const leftovers = pick('leftover');
    const primary = mgr[0] ?? jf[0] ?? torrents[0] ?? leftovers[0];
    const blocked = [...new Set(members.flatMap((e) => e.blocked))];
    const titles = mgr.length ? mgr : jf;
    if (new Set(titles.map((e) => `${e.type}:${e.title}:${e.year ?? ''}`)).size > 1) {
      blocked.push(`These titles share downloaded files, so they can only be deleted together: ${titles.map((e) => e.title).join(', ')}. Deleting shared titles is not supported yet.`);
    }
    if (mgr.length && jf.some((j) => j.type !== mgr[0].type)) blocked.push('Movie and series records point at the same files');
    const files = [...new Map(members.flatMap((e) => e.files).map((f) => [f.path, f])).values()].sort((a, b) => a.path.localeCompare(b.path));
    const { sizeBytes, reclaimableBytes } = measure(files);
    items.push({
      id: primary.key,
      type: primary.type === 'download' && jf.length ? jf[0].type : primary.type,
      title: primary.title,
      year: primary.year ?? null,
      sizeBytes,
      reclaimableBytes,
      sources: {
        radarr: pick('radarr').length > 0,
        sonarr: pick('sonarr').length > 0,
        jellyfin: jf.length > 0,
        downloads: torrents.length,
        leftovers: leftovers.length,
      },
      blocked,
      members,
      files,
    });
  }
  items.sort((a, b) => b.reclaimableBytes - a.reclaimableBytes || a.title.localeCompare(b.title));
  return items;
}

// Unique allocated bytes of a file set, and how much of it would actually be
// freed: an inode is only freed when every one of its names is in the set.
export function applyAllocation(files, root, rows) {
  const index = new Map(rows.map(([name, ...stat]) => [name, stat]));
  for (const f of files) {
    const stat = index.get(path.relative(root, f.path));
    if (!stat || stat.length !== 6 || !stat.every(Number.isSafeInteger)) continue;
    const [size, modified, dev, ino, nlink, blocks] = stat;
    if (size !== f.size || modified !== Math.floor(f.mtimeMs / 1000) || nlink < 1 || blocks < 0) continue;
    f.allocationKey = `remote:${dev}:${ino}`;
    f.blocks = blocks;
    f.nlink = nlink;
  }
}

export const allocationKey = f => f.allocationKey ?? inodeKey(f);

export function measure(files) {
  const inodes = new Map();
  for (const f of files) {
    const k = allocationKey(f);
    const v = inodes.get(k) ?? { bytes: f.blocks * 512, nlink: f.nlink, names: 0 };
    v.names++;
    inodes.set(k, v);
  }
  let sizeBytes = 0, reclaimableBytes = 0;
  for (const v of inodes.values()) {
    sizeBytes += v.bytes;
    if (v.names >= v.nlink) reclaimableBytes += v.bytes;
  }
  return { sizeBytes, reclaimableBytes };
}

export const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function publicItem(item, fsg) {
  const { members, files, ...rest } = item;
  return rest;
}
