// Search and download through Radarr (movies) and Sonarr (series): they search the indexers,
// send the torrent to qBittorrent and import the result into the library (Jellyfin reads it).
// Searching never downloads; every download is an explicit POST.

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const poster = (x) => {
  const p = (x.images ?? []).find((i) => i.coverType === 'poster');
  return p ? (p.remoteUrl ?? p.url ?? null) : null;
};
const int = (v, what) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw fail(`Bad ${what}`);
  return n;
};

// Best fit for a 1080p TV box: 1080p first, then 720p, then 2160p; no remux/disc images;
// a sensible size; most seeders. Returns the guid of the recommended release or null.
export function recommend(releases, { series = false, runtime = 0 } = {}) {
  const ok = releases.filter((r) => !r.rejected && r.protocol !== 'usenet' && (r.seeders ?? 0) > 0);
  const res = (r) => r.quality?.quality?.resolution ?? 0;
  const tier = (r) => ({ 1080: 3, 720: 2, 2160: 1 })[res(r)] ?? 0;
  const gb = (r) => (r.size ?? 0) / 1e9;
  const max = series ? 60 : 15;
  // Too small for its length is usually a bad encode: at least ~10 MB per minute (0.7 GB if the length is unknown).
  const min = series ? 0.3 : runtime ? runtime * 0.01 : 0.7;
  const sane = (r) => !/remux|\biso\b|bdmv|complete\.bluray/i.test(r.title ?? '') && gb(r) >= min && gb(r) <= max;
  const best = ok.filter(sane).sort((a, b) => tier(b) - tier(a) || Math.min(b.seeders, 100) - Math.min(a.seeders, 100) || a.size - b.size)[0];
  return best && tier(best) > 0 ? best.guid : null;
}

export function createSearch(up, { settings, now = () => Date.now() } = {}) {
  const profileName = () => settings?.get().qualityProfile || 'HD-1080p';
  const cache = new Map(); // app → { profiles, roots, at }

  async function setup(app) {
    const c = cache.get(app);
    if (c && now() - c.at < 300000) return c;
    const [profiles, roots] = await Promise.all([up.request(app, '/api/v3/qualityprofile'), up.request(app, '/api/v3/rootfolder')]);
    const v = { profiles, roots, at: now() };
    cache.set(app, v);
    return v;
  }
  async function addOptions(app) {
    const { profiles, roots } = await setup(app);
    const profile = profiles.find((p) => p.name === profileName()) ?? profiles[0];
    if (!profile || !roots[0]) throw fail(`${app === 'radarr' ? 'Radarr' : 'Sonarr'} has no quality profile or root folder set up`, 409);
    return { qualityProfileId: profile.id, rootFolderPath: roots[0].path };
  }

  async function queueIds(app) {
    try {
      const q = await up.request(app, '/api/v3/queue?pageSize=500');
      return new Set((q?.records ?? []).map((r) => (app === 'radarr' ? r.movieId : r.seriesId)).filter(Boolean));
    } catch { return new Set(); }
  }

  function movieCard(m, downloading) {
    return {
      type: 'movie', id: m.tmdbId, title: m.title, year: m.year || null, overview: m.overview ?? '', poster: poster(m), runtime: m.runtime || null,
      status: m.hasFile ? 'in library' : downloading.has(m.id) ? 'downloading' : m.id ? (m.monitored ? 'wanted' : 'not downloaded') : 'not downloaded',
      libraryId: m.id || null, certification: m.certification ?? null, genres: m.genres ?? [],
    };
  }
  function seriesCard(s, downloading, stats = s.statistics) {
    const files = stats?.episodeFileCount ?? 0, total = stats?.totalEpisodeCount ?? 0;
    return {
      type: 'series', id: s.tvdbId, title: s.title, year: s.year || null, overview: s.overview ?? '', poster: poster(s), runtime: s.runtime || null,
      status: downloading.has(s.id) ? 'downloading' : files && files >= total ? 'in library' : files ? 'partly in library' : 'not downloaded',
      libraryId: s.id || null, network: s.network ?? null, genres: s.genres ?? [],
      seasons: (s.seasons ?? []).filter((x) => x.seasonNumber > 0).map((x) => x.seasonNumber),
    };
  }

  async function search(q) {
    const term = String(q ?? '').trim();
    if (term.length < 2) throw fail('Type at least 2 characters');
    if (term.length > 100) throw fail('Search is too long');
    if (!up.has('radarr') && !up.has('sonarr')) throw fail('Connect Radarr or Sonarr in Media Manager → Settings', 409);
    const errors = [];
    const run = async (app) => {
      try {
        const [list, dl, lib] = await Promise.all([
          up.request(app, `/api/v3/${app === 'radarr' ? 'movie' : 'series'}/lookup?term=${encodeURIComponent(term)}`, { timeoutMs: 30000 }), queueIds(app),
          up.request(app, `/api/v3/${app === 'radarr' ? 'movie' : 'series'}`), // lookup lacks hasFile / episode counts
        ]);
        const own = new Map((lib ?? []).map((x) => [x.id, x]));
        return (list ?? []).slice(0, 20).map((x) => (app === 'radarr'
          ? movieCard({ ...x, hasFile: own.get(x.id)?.hasFile ?? x.hasFile }, dl)
          : seriesCard(x, dl, own.get(x.id)?.statistics ?? x.statistics)));
      } catch (e) { errors.push(`${app === 'radarr' ? 'Radarr' : 'Sonarr'}: ${e.message}`); return []; }
    };
    const [movies, series] = await Promise.all([up.has('radarr') ? run('radarr') : [], up.has('sonarr') ? run('sonarr') : []]);
    // Interleave so the best match of each kind is near the top.
    const results = [];
    for (let i = 0; i < Math.max(movies.length, series.length); i++) results.push(...[movies[i], series[i]].filter(Boolean));
    return { results, errors };
  }

  // Library record if present, else the lookup record (id 0 = not in Radarr/Sonarr).
  async function movie(tmdbId) {
    const id = int(tmdbId, 'movie id');
    const lib = (await up.request('radarr', `/api/v3/movie?tmdbId=${id}`)) ?? [];
    return lib[0] ?? (await up.request('radarr', `/api/v3/movie/lookup/tmdb?tmdbId=${id}`));
  }
  async function series(tvdbId) {
    const id = int(tvdbId, 'series id');
    const lib = (await up.request('sonarr', `/api/v3/series?tvdbId=${id}`)) ?? [];
    if (lib[0]) return lib[0];
    const found = ((await up.request('sonarr', `/api/v3/series/lookup?term=tvdb:${id}`)) ?? [])[0];
    if (!found) throw fail('Series not found', 404);
    return found;
  }

  async function detail(type, id) {
    if (type === 'movie') {
      const m = await movie(id);
      const card = movieCard(m, await queueIds('radarr'));
      return { ...card, file: m.movieFile ? { quality: m.movieFile.quality?.quality?.name ?? null, size: m.movieFile.size ?? 0 } : null, profile: profileName() };
    }
    const s = await series(id);
    const card = seriesCard(s, await queueIds('sonarr'));
    let episodes = [];
    if (s.id) episodes = ((await up.request('sonarr', `/api/v3/episode?seriesId=${s.id}`)) ?? []).filter((e) => e.seasonNumber > 0)
      .map((e) => ({ id: e.id, season: e.seasonNumber, number: e.episodeNumber, title: e.title ?? '', airDate: e.airDate ?? null, hasFile: Boolean(e.hasFile), monitored: Boolean(e.monitored) }));
    return { ...card, episodes, profile: profileName() };
  }

  // Make sure the movie is in Radarr. search=true: Radarr picks and downloads the best release.
  async function ensureMovie(id, { monitored, search }) {
    const m = await movie(id);
    if (m.id) {
      if (monitored && !m.monitored) await up.request('radarr', `/api/v3/movie/${m.id}`, { method: 'PUT', json: { ...m, monitored: true } });
      if (search) await up.request('radarr', '/api/v3/command', { method: 'POST', json: { name: 'MoviesSearch', movieIds: [m.id] } });
      return m;
    }
    return up.request('radarr', '/api/v3/movie', { method: 'POST', json: { ...m, ...(await addOptions('radarr')), monitored, minimumAvailability: 'released', addOptions: { searchForMovie: search } } });
  }
  async function ensureSeries(id) {
    const s = await series(id);
    if (s.id) return s;
    // Added with nothing monitored; only what the owner picks is monitored and searched.
    return up.request('sonarr', '/api/v3/series', { method: 'POST', json: { ...s, seasons: (s.seasons ?? []).map((x) => ({ ...x, monitored: false })), ...(await addOptions('sonarr')), monitored: true, seasonFolder: true, addOptions: { monitor: 'none', searchForMissingEpisodes: false } } });
  }

  async function downloadMovie(id) {
    const m = await ensureMovie(id, { monitored: true, search: true });
    return { title: m.title, what: 'best release (Radarr picks)' };
  }

  // seasons: whole seasons; episodeIds: single episodes (series must already be in Sonarr for those).
  async function downloadSeries(id, { seasons = [], episodeIds = [] } = {}) {
    seasons = [...new Set(seasons.map((n) => Number(n)))].filter((n) => Number.isInteger(n) && n > 0);
    episodeIds = [...new Set(episodeIds.map((n) => Number(n)))].filter((n) => Number.isInteger(n) && n > 0);
    if (!seasons.length && !episodeIds.length) throw fail('Pick at least one season or episode');
    const s = await ensureSeries(id);
    const eps = (await up.request('sonarr', `/api/v3/episode?seriesId=${s.id}`)) ?? [];
    const known = new Set(eps.map((e) => e.id));
    if (episodeIds.some((e) => !known.has(e))) throw fail('Unknown episode for this series (refresh)');
    if (seasons.length) {
      const full = await up.request('sonarr', `/api/v3/series/${s.id}`);
      full.seasons = full.seasons.map((x) => (seasons.includes(x.seasonNumber) ? { ...x, monitored: true } : x));
      await up.request('sonarr', `/api/v3/series/${s.id}`, { method: 'PUT', json: full });
    }
    const pick = [...new Set([...eps.filter((e) => seasons.includes(e.seasonNumber)).map((e) => e.id), ...episodeIds])];
    if (pick.length) await up.request('sonarr', '/api/v3/episode/monitor', { method: 'PUT', json: { episodeIds: pick, monitored: true } });
    for (const n of seasons) await up.request('sonarr', '/api/v3/command', { method: 'POST', json: { name: 'SeasonSearch', seriesId: s.id, seasonNumber: n } });
    const single = episodeIds.filter((e) => !seasons.includes(eps.find((x) => x.id === e)?.seasonNumber));
    if (single.length) await up.request('sonarr', '/api/v3/command', { method: 'POST', json: { name: 'EpisodeSearch', episodeIds: single } });
    return { title: s.title, what: [seasons.length ? `season ${seasons.join(', ')}` : null, single.length ? `${single.length} episode(s)` : null].filter(Boolean).join(' + ') };
  }

  // Interactive search: every release the indexers return, with Radarr/Sonarr's verdict.
  async function releases(type, id, { season } = {}) {
    let route, runtime = 0;
    if (type === 'movie') { const m = await ensureMovie(id, { monitored: false, search: false }); route = `/api/v3/release?movieId=${m.id}`; runtime = m.runtime ?? 0; }
    else { const s = await ensureSeries(id); route = `/api/v3/release?seriesId=${s.id}&seasonNumber=${int(season, 'season')}`; }
    const list = (await up.request(type === 'movie' ? 'radarr' : 'sonarr', route, { timeoutMs: 110000 })) ?? [];
    const rec = recommend(list, { series: type === 'series', runtime });
    return {
      recommended: rec,
      releases: list.filter((r) => r.protocol !== 'usenet').map((r) => ({
        guid: r.guid, indexerId: r.indexerId, title: r.title, indexer: r.indexer, size: r.size ?? 0, seeders: r.seeders ?? 0, leechers: r.leechers ?? 0,
        quality: r.quality?.quality?.name ?? '', resolution: r.quality?.quality?.resolution ?? 0, age: r.ageHours ?? (r.age ?? 0) * 24,
        languages: (r.languages ?? []).map((l) => l.name), rejected: Boolean(r.rejected), reasons: r.rejections ?? [], fullSeason: Boolean(r.fullSeason),
      })).sort((a, b) => (a.guid === rec ? -1 : b.guid === rec ? 1 : 0) || a.rejected - b.rejected || b.seeders - a.seeders),
    };
  }

  // Grab one release from the last interactive search; Radarr/Sonarr track and import it.
  async function grab(type, id, { guid, indexerId }) {
    if (typeof guid !== 'string' || !guid || guid.length > 2000) throw fail('Pick a release');
    const app = type === 'movie' ? 'radarr' : 'sonarr';
    const t = type === 'movie' ? await movie(id) : await series(id);
    if (!t.id) throw fail('Search for releases first', 409);
    if (type === 'movie' && !t.monitored) await up.request('radarr', `/api/v3/movie/${t.id}`, { method: 'PUT', json: { ...t, monitored: true } });
    await up.request(app, '/api/v3/release', { method: 'POST', json: { guid, indexerId: int(indexerId, 'indexer') }, timeoutMs: 60000 });
    return { title: t.title, what: 'chosen release' };
  }

  async function profiles() {
    const out = {};
    for (const app of ['radarr', 'sonarr']) if (up.has(app)) out[app] = (await setup(app)).profiles.map((p) => p.name);
    return { current: profileName(), ...out };
  }

  return { search, detail, downloadMovie, downloadSeries, releases, grab, profiles };
}
