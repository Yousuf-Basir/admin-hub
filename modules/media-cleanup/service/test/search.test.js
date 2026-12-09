import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSearch, recommend } from '../lib/search.js';

const img = (u) => [{ coverType: 'poster', remoteUrl: u }];
// A fake Radarr + Sonarr that keeps added titles, like the real ones.
function fakeArr() {
  const calls = [];
  const s = {
    movies: [{ id: 7, tmdbId: 100, title: 'Owned', year: 2001, hasFile: true, monitored: true, movieFile: { size: 5e9, quality: { quality: { name: 'Bluray-1080p' } } }, images: img('p/owned') }],
    series: [],
    episodes: [],
    releases: [
      { guid: 'g-remux', indexerId: 1, title: 'Film.2010.1080p.REMUX', size: 30e9, seeders: 200, protocol: 'torrent', quality: { quality: { name: 'Remux-1080p', resolution: 1080 } } },
      { guid: 'g-4k', indexerId: 1, title: 'Film.2010.2160p', size: 12e9, seeders: 300, protocol: 'torrent', quality: { quality: { name: 'WEBDL-2160p', resolution: 2160 } } },
      { guid: 'g-1080', indexerId: 2, title: 'Film.2010.1080p.WEB', size: 4e9, seeders: 40, protocol: 'torrent', quality: { quality: { name: 'WEBDL-1080p', resolution: 1080 } } },
      { guid: 'g-rej', indexerId: 2, title: 'Film.2010.1080p.x', size: 3e9, seeders: 90, protocol: 'torrent', rejected: true, rejections: ['Not wanted in profile'], quality: { quality: { name: 'HDTV-1080p', resolution: 1080 } } },
    ],
  };
  const seriesLookup = (term) => {
    const all = [{ id: 81, tvdbId: 600, title: 'Half', seasons: [] }, { id: 0, tvdbId: 500, title: 'Show', year: 2020, seasons: [{ seasonNumber: 0 }, { seasonNumber: 1, monitored: true }, { seasonNumber: 2, monitored: true }], images: img('p/show') }];
    const id = /^tvdb:(\d+)$/.exec(term)?.[1];
    return id ? all.filter((x) => x.tvdbId === Number(id)) : all;
  };
  const up = {
    calls, s,
    has: () => true,
    async request(app, route, o = {}) {
      const method = o.method ?? 'GET';
      calls.push([app, method, route, o.json]);
      const [r, qs] = route.split('?');
      const q = new URLSearchParams(qs);
      if (r === '/api/v3/qualityprofile') return [{ id: 1, name: 'Any' }, { id: 4, name: 'HD-1080p' }];
      if (r === '/api/v3/rootfolder') return [{ path: app === 'radarr' ? '/data/media/movies' : '/data/media/tv' }];
      if (r === '/api/v3/queue') return { records: app === 'radarr' ? [{ movieId: 9 }] : [] };
      if (app === 'radarr' && r === '/api/v3/movie/lookup') return [{ id: 0, tmdbId: 200, title: 'New film', year: 2010, images: img('p/new') }, { ...s.movies[0], hasFile: undefined }, { id: 9, tmdbId: 300, title: 'Coming', monitored: true }];
      if (app === 'sonarr' && r === '/api/v3/series/lookup') return seriesLookup(q.get('term'));
      if (app === 'radarr' && r === '/api/v3/movie' && method === 'GET') return q.get('tmdbId') ? s.movies.filter((m) => m.tmdbId === Number(q.get('tmdbId'))) : s.movies;
      if (app === 'radarr' && r === '/api/v3/movie/lookup/tmdb') return { id: 0, tmdbId: Number(q.get('tmdbId')), title: 'New film', year: 2010 };
      if (app === 'radarr' && r === '/api/v3/movie' && method === 'POST') { const m = { ...o.json, id: 50 + s.movies.length }; s.movies.push(m); return m; }
      if (app === 'sonarr' && r === '/api/v3/series' && method === 'GET') return q.get('tvdbId') ? s.series.filter((x) => x.tvdbId === Number(q.get('tvdbId'))) : [{ id: 81, statistics: { episodeFileCount: 8, totalEpisodeCount: 40 } }];
      if (app === 'sonarr' && r === '/api/v3/series' && method === 'POST') {
        const x = { ...o.json, id: 80 }; s.series.push(x);
        s.episodes = [1, 2].flatMap((season) => [1, 2, 3].map((n) => ({ id: season * 10 + n, seasonNumber: season, episodeNumber: n, monitored: false, hasFile: false })));
        return x;
      }
      if (app === 'sonarr' && /^\/api\/v3\/series\/\d+$/.test(r)) { if (method === 'PUT') { s.series[0] = o.json; return o.json; } return structuredClone(s.series[0]); }
      if (app === 'sonarr' && r === '/api/v3/episode') return s.episodes;
      if (r === '/api/v3/release' && method === 'GET') return s.releases;
      if (method === 'POST' || method === 'PUT') return {};
      throw new Error(`unexpected ${app} ${method} ${route}`);
    },
  };
  return up;
}
const settings = { get: () => ({ qualityProfile: 'HD-1080p' }) };
const posts = (up) => up.calls.filter((c) => c[1] !== 'GET').map((c) => [c[0], c[1], c[2], c[3]]);

test('search: movies and series interleaved with library/download status; nothing is changed', async () => {
  const up = fakeArr();
  const r = await createSearch(up, { settings }).search('film');
  assert.deepEqual(r.results.map((x) => [x.type, x.title, x.status]), [
    ['movie', 'New film', 'not downloaded'], ['series', 'Half', 'partly in library'], ['movie', 'Owned', 'in library'], ['series', 'Show', 'not downloaded'], ['movie', 'Coming', 'downloading'],
  ]);
  assert.equal(r.results[0].poster, 'p/new');
  assert.deepEqual(r.results[3].seasons, [1, 2]);
  assert.deepEqual(posts(up), []);
  await assert.rejects(createSearch(up, { settings }).search(' a '), /at least 2/);
});

test('movie download: added to Radarr with the chosen profile and searched; a library movie is just searched', async () => {
  const up = fakeArr();
  const f = createSearch(up, { settings });
  assert.equal((await f.downloadMovie(200)).title, 'New film');
  const [add] = posts(up);
  assert.equal(add[2], '/api/v3/movie');
  assert.deepEqual([add[3].qualityProfileId, add[3].rootFolderPath, add[3].monitored, add[3].addOptions.searchForMovie], [4, '/data/media/movies', true, true]);
  up.calls.length = 0;
  await f.downloadMovie(100);
  assert.deepEqual(posts(up).map((c) => [c[2], c[3]]), [['/api/v3/command', { name: 'MoviesSearch', movieIds: [7] }]]);
  await assert.rejects(f.downloadMovie('1; drop'), /Bad movie id/);
});

test('series download: added with nothing monitored, then only the picked season and episodes', async () => {
  const up = fakeArr();
  const f = createSearch(up, { settings });
  const r = await f.downloadSeries(500, { seasons: [1], episodeIds: [] });
  assert.equal(r.what, 'season 1');
  const p = posts(up);
  assert.equal(p[0][2], '/api/v3/series');
  assert.equal(p[0][3].addOptions.monitor, 'none'); assert.ok(p[0][3].seasons.every((x) => !x.monitored));
  assert.deepEqual(p[1][3].seasons.map((x) => [x.seasonNumber, x.monitored]), [[0, false], [1, true], [2, false]]);
  assert.deepEqual(p[2][3], { episodeIds: [11, 12, 13], monitored: true });
  assert.deepEqual(p[3][3], { name: 'SeasonSearch', seriesId: 80, seasonNumber: 1 });
  up.calls.length = 0;
  assert.equal((await f.downloadSeries(500, { episodeIds: [22] })).what, '1 episode(s)');
  assert.deepEqual(posts(up).map((c) => c[3]), [{ episodeIds: [22], monitored: true }, { name: 'EpisodeSearch', episodeIds: [22] }]);
  await assert.rejects(f.downloadSeries(500, { episodeIds: [999] }), /Unknown episode/);
  await assert.rejects(f.downloadSeries(500, {}), /Pick at least one/);
});

test('choose a release: recommendation fits a 1080p TV box; grab sends exactly that release', async () => {
  const up = fakeArr();
  const f = createSearch(up, { settings });
  const r = await f.releases('movie', 200);
  assert.equal(r.recommended, 'g-1080');                       // not remux, not 4K, not rejected
  assert.equal(r.releases[0].guid, 'g-1080');
  assert.deepEqual(r.releases.find((x) => x.guid === 'g-rej').reasons, ['Not wanted in profile']);
  const add = posts(up)[0];
  assert.deepEqual([add[2], add[3].monitored, add[3].addOptions.searchForMovie], ['/api/v3/movie', false, false]); // added quietly to list releases
  up.calls.length = 0;
  await f.grab('movie', 200, { guid: 'g-1080', indexerId: 2 });
  assert.deepEqual(posts(up).map((c) => [c[2], c[3]?.monitored ?? c[3]]), [['/api/v3/movie/51', true], ['/api/v3/release', { guid: 'g-1080', indexerId: 2 }]]);
  await assert.rejects(f.grab('movie', 200, {}), /Pick a release/);
  assert.equal(recommend([{ guid: 'x', seeders: 0, size: 4e9, protocol: 'torrent', quality: { quality: { resolution: 1080 } } }]), null); // dead torrent
  const short = [{ guid: 's', seeders: 9, size: 0.58e9, protocol: 'torrent', title: 'Short.1080p', quality: { quality: { resolution: 1080 } } }];
  assert.equal(recommend(short), null);                    // 0.58 GB is too small for a feature film...
  assert.equal(recommend(short, { runtime: 15 }), 's');    // ...but fine for a 15-minute film
});
