import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFsGuard } from '../lib/fsguard.js';
import { MEDIA_ROOTS } from '../server.js';

// A throwaway media tree laid out like /srv/media-data.
export async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'media-cleanup-'));
  for (const r of MEDIA_ROOTS) await fs.mkdir(path.join(root, r), { recursive: true });
  const write = async (rel, bytes = 8192) => { const p = path.join(root, rel); await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, Buffer.alloc(bytes, 1)); return p; };
  const link = async (from, to) => { const p = path.join(root, to); await fs.mkdir(path.dirname(p), { recursive: true }); await fs.link(path.join(root, from), p); };
  const exists = async (rel) => fs.lstat(path.join(root, rel)).then(() => true, () => false);
  return { root, write, link, exists, fsg: createFsGuard({ mediaRoot: root, roots: MEDIA_ROOTS }) };
}

// A fake media stack that behaves like the real apps for the calls we make,
// including deleting files on the fixture disk the way Radarr/Sonarr/qBittorrent do.
export function fakeStack(state, fx) {
  const calls = [];
  const host = (p) => (fx ? path.join(fx.root, p.replace(/^\/data\/?/, '')) : p);
  const rm = (p) => fx && fs.rm(host(p), { recursive: true, force: true });
  const notFound = () => { const e = new Error('HTTP 404'); e.status = 404; throw e; };
  return {
    calls,
    async request(app, route, opts = {}) {
      const method = opts.method ?? 'GET';
      calls.push([app, method, route, opts.json]);
      if (state.fail?.[`${app} ${method}`]) throw new Error(`${app} ${method} ${route.split('?')[0]} failed (HTTP 500)`);
      const r = route.split('?')[0];
      const q = new URLSearchParams(route.split('?')[1] ?? '');
      const maybe = (v) => (v ? v : opts.allow404 ? null : notFound());
      let m;
      if (app === 'radarr' && r === '/api/v3/movie') return state.movies ?? [];
      if (app === 'radarr' && (m = r.match(/^\/api\/v3\/movie\/(\d+)$/))) {
        const movie = (state.movies ?? []).find((x) => x.id === Number(m[1]));
        if (method === 'DELETE') { if (!movie) return notFound(); state.movies = state.movies.filter((x) => x !== movie); if (q.get('deleteFiles') === 'true') await rm(movie.path); return null; }
        return maybe(movie);
      }
      if (app === 'sonarr' && r === '/api/v3/series') return state.series ?? [];
      if (app === 'sonarr' && (m = r.match(/^\/api\/v3\/series\/(\d+)$/))) {
        const s = (state.series ?? []).find((x) => x.id === Number(m[1]));
        if (method === 'DELETE') { if (!s) return notFound(); state.series = state.series.filter((x) => x !== s); if (q.get('deleteFiles') === 'true') await rm(s.path); return null; }
        return maybe(s);
      }
      if (app === 'sonarr' && r === '/api/v3/episode/monitor' && method === 'PUT') {
        for (const e of Object.values(state.episodes ?? {}).flat()) if (opts.json.episodeIds.includes(e.id)) e.monitored = opts.json.monitored;
        return [];
      }
      if (app === 'sonarr' && r === '/api/v3/episodefile/bulk' && method === 'DELETE') {
        for (const [sid, files] of Object.entries(state.episodeFiles ?? {})) {
          for (const f of files.filter((x) => opts.json.episodeFileIds.includes(x.id))) await rm(f.path);
          state.episodeFiles[sid] = files.filter((x) => !opts.json.episodeFileIds.includes(x.id));
          for (const e of state.episodes?.[sid] ?? []) if (opts.json.episodeFileIds.includes(e.episodeFileId)) { e.hasFile = false; e.episodeFileId = 0; }
        }
        return null;
      }
      if (app === 'sonarr' && (m = r.match(/^\/api\/v3\/episodefile\/(\d+)$/))) return maybe(Object.values(state.episodeFiles ?? {}).flat().find((f) => f.id === Number(m[1])));
      if (app === 'sonarr' && r === '/api/v3/episode') return state.episodes?.[q.get('seriesId')] ?? [];
      if (app === 'sonarr' && r === '/api/v3/episodefile') return state.episodeFiles?.[q.get('seriesId')] ?? [];
      if ((app === 'radarr' || app === 'sonarr') && r === '/api/v3/history') return { records: state.history?.[app] ?? [], totalRecords: (state.history?.[app] ?? []).length };
      if ((app === 'radarr' || app === 'sonarr') && r === '/api/v3/config/mediamanagement') return { recycleBin: state.recycleBin ?? '' };
      if (app === 'qb' && r === '/api/v2/torrents/info') return state.torrents ?? [];
      if (app === 'qb' && r === '/api/v2/torrents/files') return state.torrentFiles?.[q.get('hash')] ?? [];
      if (app === 'qb' && r === '/api/v2/app/preferences') return { torrent_content_remove_option: state.qbRemove ?? 'Delete' };
      if (app === 'qb' && r === '/api/v2/torrents/delete') {
        const p = new URLSearchParams(opts.body);
        const hashes = p.get('hashes').split('|');
        for (const t of (state.torrents ?? []).filter((x) => hashes.includes(x.hash.toLowerCase()))) {
          if (p.get('deleteFiles') === 'true') for (const f of state.torrentFiles?.[t.hash] ?? []) await rm(path.posix.join(t.save_path, f.name));
        }
        state.torrents = (state.torrents ?? []).filter((x) => !hashes.includes(x.hash.toLowerCase()));
        return null;
      }
      if (app === 'jellyfin' && r === '/Library/VirtualFolders') return [{ Locations: ['/data/media/movies', '/data/media/tv'] }];
      if (app === 'jellyfin' && (m = r.match(/^\/Items\/([^/]+)$/)) && method === 'DELETE') {
        const id = decodeURIComponent(m[1]);
        state.jellyfin = (state.jellyfin ?? []).filter((i) => i.Id !== id);
        for (const k of Object.keys(state.jfEpisodes ?? {})) state.jfEpisodes[k] = state.jfEpisodes[k].filter((i) => i.Id !== id);
        (state.jfDeleted ??= []).push(id);
        return null;
      }
      if (app === 'jellyfin' && r === '/Items' && q.get('Ids')) return { Items: (state.jellyfin ?? []).filter((i) => q.get('Ids').split(',').includes(i.Id)) };
      if (app === 'jellyfin' && r === '/Items' && q.get('ParentId')) return { Items: state.jfEpisodes?.[q.get('ParentId')] ?? [] };
      if (app === 'jellyfin' && r === '/Items') return { Items: state.jellyfin ?? [] };
      if (app === 'seerr' && r === '/api/v1/media') return { results: state.seerr ?? [], pageInfo: { results: (state.seerr ?? []).length } };
      if (app === 'seerr' && (m = r.match(/^\/api\/v1\/media\/(\d+)$/)) && method === 'DELETE') { state.seerr = (state.seerr ?? []).filter((x) => x.id !== Number(m[1])); return null; }
      if (app === 'seerr' && r.startsWith('/api/v1/settings/jobs/')) return {};
      throw new Error(`unexpected ${app} ${method} ${route}`);
    },
  };
}

// Drive the HTTP handler without a socket.
export function caller(handler, token) {
  return (method, url, { tok = token, body } = {}) => new Promise((resolve) => {
    const req = Object.assign((async function* () { if (body) yield Buffer.from(JSON.stringify(body)); })(), { method, url, headers: { 'x-cleanup-token': tok, 'content-type': 'application/json', 'x-grafana-user': 'tester' } });
    const res = { status: 0, writeHead(s) { this.status = s; }, end(b) { resolve({ status: this.status, body: JSON.parse(b) }); } };
    handler(req, res);
  });
}
