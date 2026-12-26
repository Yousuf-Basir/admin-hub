import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createApp } from '../server.js';
import { fixture, fakeStack, caller } from './helpers.js';

const TOKEN = 'x'.repeat(48);

async function waitFor(call, jobId) {
  for (let i = 0; i < 200; i++) {
    const r = await call('GET', `/api/jobs/${jobId}`);
    if (r.body.job.status !== 'running') return r.body.job;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new Error('job did not finish');
}

async function deleteViaApi(call, itemId, selection = { scope: 'all' }) {
  const plan = await call('POST', '/api/plans', { body: { itemId, ...selection } });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const started = await call('POST', `/api/plans/${plan.body.plan.token}/execute`);
  assert.equal(started.status, 202, JSON.stringify(started.body));
  return { plan: plan.body.plan, job: await waitFor(call, started.body.job.id), token: plan.body.plan.token };
}

test('cleanup continues when another app wins the unlink race', async (t) => {
  const { fx, state } = await movieWorld();
  const call = caller(createApp({ token: TOKEN, fsg: fx.fsg, up: fakeStack(state, fx), auditFile: path.join(fx.root, 'audit.jsonl'), log: {} }), TOKEN);
  const promises = (await import('node:fs/promises')).default;
  const unlink = promises.unlink;
  const spy = t.mock.method(promises, 'unlink', async (file) => {
    await unlink(file); // Simulate the upstream deletion.
    await unlink(file);
  }, { times: 1 });
  const { syncBuiltinESMExports } = await import('node:module');
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  const { job } = await deleteViaApi(call, 'radarr:1');
  assert.equal(spy.mock.callCount(), 1);
  assert.equal(job.status, 'complete', JSON.stringify(job));
  assert.deepEqual(state.jfDeleted, ['j1']);
});

async function movieWorld() {
  const fx = await fixture();
  await fx.write('torrents/movies/Film.2020.mkv', 1 << 20);
  await fx.link('torrents/movies/Film.2020.mkv', 'media/movies/Film (2020)/Film (2020).mkv');
  await fx.write('media/movies/Film (2020)/poster.jpg', 4096);
  await fx.link('torrents/movies/Film.2020.mkv', 'torrents/movies-app/stray-copy.mkv');
  await fx.write('media/movies/Other (2001)/Other (2001).mkv', 4096);
  const state = {
    movies: [{ id: 1, title: 'Film', year: 2020, path: '/data/media/movies/Film (2020)', tmdbId: 11 }, { id: 2, title: 'Other', year: 2001, path: '/data/media/movies/Other (2001)', tmdbId: 22 }],
    torrents: [{ hash: 'aa', name: 'Film.2020.mkv', save_path: '/data/torrents/movies', content_path: '/data/torrents/movies/Film.2020.mkv', state: 'stalledUP', progress: 1, size: 1 << 20 }],
    torrentFiles: { aa: [{ name: 'Film.2020.mkv' }] },
    jellyfin: [
      { Id: 'j1', Type: 'Movie', Name: 'Film', Path: '/data/media/movies/Film (2020)/Film (2020).mkv', ProviderIds: { Tmdb: '11' } },
      { Id: 'j2', Type: 'Movie', Name: 'Other', Path: '/data/media/movies/Other (2001)/Other (2001).mkv', ProviderIds: { Tmdb: '22' } },
    ],
    seerr: [{ id: 7, mediaType: 'movie', tmdbId: 11 }, { id: 8, mediaType: 'movie', tmdbId: 22 }],
  };
  return { fx, state };
}

test('deleting a movie removes it from every app and from disk, and leaves other titles alone', async () => {
  const { fx, state } = await movieWorld();
  const up = fakeStack(state, fx);
  const auditFile = path.join(fx.root, 'audit.jsonl');
  const call = caller(createApp({ token: TOKEN, fsg: fx.fsg, up, auditFile, log: {} }), TOKEN);
  const { job, token } = await deleteViaApi(call, 'radarr:1');
  assert.equal(job.status, 'complete', JSON.stringify(job));
  assert.deepEqual(job.steps.map((s) => s.status), job.steps.map(() => 'done'));
  assert.deepEqual(state.movies.map((m) => m.id), [2]);
  assert.deepEqual(state.torrents, []);
  assert.deepEqual(state.jfDeleted, ['j1']);
  assert.deepEqual(state.seerr.map((m) => m.id), [8]);
  for (const rel of ['torrents/movies/Film.2020.mkv', 'media/movies/Film (2020)', 'torrents/movies-app/stray-copy.mkv']) assert.equal(await fx.exists(rel), false, rel);
  assert.equal(await fx.exists('media/movies/Other (2001)/Other (2001).mkv'), true);
  assert.equal(await fx.exists('torrents/movies-app'), true, 'approved root folders are never removed');
  const audit = (await fs.readFile(auditFile, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(audit[0].user, 'tester');
  assert.equal(audit[0].status, 'complete');
  assert.equal((await call('POST', `/api/plans/${token}/execute`)).status, 410, 'a confirmation works only once');
});

test('a title that changed after confirmation is refused before anything is touched', async () => {
  const { fx, state } = await movieWorld();
  const up = fakeStack(state, fx);
  const call = caller(createApp({ token: TOKEN, fsg: fx.fsg, up, log: {} }), TOKEN);
  const plan = await call('POST', '/api/plans', { body: { itemId: 'radarr:1', scope: 'all' } });
  await fx.write('media/movies/Film (2020)/Film (2020).en.srt', 512);
  const started = await call('POST', `/api/plans/${plan.body.plan.token}/execute`);
  const job = await waitFor(call, started.body.job.id);
  assert.equal(job.status, 'refused');
  assert.match(job.errors[0], /changed since/);
  assert.ok(!up.calls.some(([, method]) => method !== 'GET'), 'no change reached the media stack');
  assert.equal(await fx.exists('media/movies/Film (2020)/Film (2020).mkv'), true);
});

test('a failure part-way stops the remaining steps and reports what is left', async () => {
  const { fx, state } = await movieWorld();
  state.fail = { 'qb POST': true };
  const up = fakeStack(state, fx);
  const call = caller(createApp({ token: TOKEN, fsg: fx.fsg, up, log: {} }), TOKEN);
  const { job } = await deleteViaApi(call, 'radarr:1');
  assert.equal(job.status, 'partial');
  assert.deepEqual(job.steps.map((s) => [s.label.split(':')[0], s.status]), [['Radarr', 'done'], ['qBittorrent', 'failed'], ['Check that everything is gone', 'failed']]);
  assert.match(job.steps.at(-1).detail, /download\(s\) in qBittorrent/);
  assert.equal(state.jfDeleted, undefined, 'Jellyfin is not touched after a failure');
  assert.equal(state.seerr.length, 2, 'Seerr is not touched after a failure');
});

test('only one deletion runs at a time', async () => {
  const { fx, state } = await movieWorld();
  const base = fakeStack(state, fx);
  let release;
  const gate = new Promise((r) => { release = r; });
  const up = { calls: base.calls, async request(app, route, opts = {}) { if (app === 'radarr' && opts.method === 'DELETE') await gate; return base.request(app, route, opts); } };
  const call = caller(createApp({ token: TOKEN, fsg: fx.fsg, up, log: {} }), TOKEN);
  const p1 = await call('POST', '/api/plans', { body: { itemId: 'radarr:1', scope: 'all' } });
  const p2 = await call('POST', '/api/plans', { body: { itemId: 'radarr:2', scope: 'all' } });
  const first = await call('POST', `/api/plans/${p1.body.plan.token}/execute`);
  assert.equal((await call('POST', `/api/plans/${p2.body.plan.token}/execute`)).status, 409);
  release();
  assert.equal((await waitFor(call, first.body.job.id)).status, 'complete');
});

test('deleting one episode keeps the series, the other episodes and the Seerr record', async () => {
  const fx = await fixture();
  await fx.write('torrents/tv/Show.S01/e01.mkv', 65536); await fx.write('torrents/tv/Show.S01/e02.mkv', 65536);
  await fx.link('torrents/tv/Show.S01/e01.mkv', 'media/tv/Show/Season 1/Show S01E01.mkv');
  await fx.link('torrents/tv/Show.S01/e02.mkv', 'media/tv/Show/Season 1/Show S01E02.mkv');
  await fx.write('media/tv/Show/Season 1/Show S01E01.en.srt', 1024);
  const state = {
    series: [{ id: 5, title: 'Show', path: '/data/media/tv/Show', tvdbId: 55 }],
    episodes: { 5: [
      { id: 51, seasonNumber: 1, episodeNumber: 1, title: 'One', hasFile: true, episodeFileId: 501, monitored: true },
      { id: 52, seasonNumber: 1, episodeNumber: 2, title: 'Two', hasFile: true, episodeFileId: 502, monitored: true },
    ] },
    episodeFiles: { 5: [{ id: 501, path: '/data/media/tv/Show/Season 1/Show S01E01.mkv' }, { id: 502, path: '/data/media/tv/Show/Season 1/Show S01E02.mkv' }] },
    torrents: [{ hash: 'sp', name: 'Show.S01', save_path: '/data/torrents/tv', content_path: '/data/torrents/tv/Show.S01', state: 'stalledUP', size: 2 }],
    torrentFiles: { sp: [{ name: 'Show.S01/e01.mkv' }, { name: 'Show.S01/e02.mkv' }] },
    jellyfin: [{ Id: 'js', Type: 'Series', Name: 'Show', Path: '/data/media/tv/Show', ProviderIds: { Tvdb: '55' } }],
    jfEpisodes: { js: [
      { Id: 'je1', Name: 'One', ParentIndexNumber: 1, IndexNumber: 1, Path: '/data/media/tv/Show/Season 1/Show S01E01.mkv' },
      { Id: 'je2', Name: 'Two', ParentIndexNumber: 1, IndexNumber: 2, Path: '/data/media/tv/Show/Season 1/Show S01E02.mkv' },
    ] },
    seerr: [{ id: 9, mediaType: 'tv', tvdbId: 55 }],
  };
  const up = fakeStack(state, fx);
  const call = caller(createApp({ token: TOKEN, fsg: fx.fsg, up, log: {} }), TOKEN);
  const { job } = await deleteViaApi(call, 'sonarr:5', { scope: 'episodes', episodes: ['sonarr:51'] });
  assert.equal(job.status, 'complete', JSON.stringify(job.steps));
  assert.deepEqual(state.series.map((s) => s.id), [5]);
  assert.deepEqual(state.episodes[5].map((e) => [e.id, e.monitored, e.hasFile]), [[51, false, false], [52, true, true]]);
  assert.deepEqual(state.torrents, []);
  assert.deepEqual(state.jfDeleted, ['je1']);
  assert.deepEqual(state.seerr.map((m) => m.id), [9]);
  assert.equal(await fx.exists('media/tv/Show/Season 1/Show S01E01.mkv'), false);
  assert.equal(await fx.exists('media/tv/Show/Season 1/Show S01E01.en.srt'), false);
  assert.equal(await fx.exists('media/tv/Show/Season 1/Show S01E02.mkv'), true, 'the kept episode is still in the library');
  assert.equal(await fx.exists('torrents/tv/Show.S01'), false);
  assert.ok(up.calls.some(([app, m, r, json]) => app === 'sonarr' && m === 'PUT' && r === '/api/v3/episode/monitor' && json.monitored === false));
});

test('media only Jellyfin knows about is deleted from disk and the library', async () => {
  const fx = await fixture();
  await fx.write('media/movies/Home Movie/clip.mkv', 4096);
  await fx.write('media/movies/Home Movie/clip.nfo', 100);
  const state = { jellyfin: [{ Id: 'hm', Type: 'Movie', Name: 'Home Movie', Path: '/data/media/movies/Home Movie/clip.mkv', ProviderIds: {} }] };
  const up = fakeStack(state, fx);
  const call = caller(createApp({ token: TOKEN, fsg: fx.fsg, up, log: {} }), TOKEN);
  const { job } = await deleteViaApi(call, 'jellyfin:hm');
  assert.equal(job.status, 'complete', JSON.stringify(job.steps));
  assert.equal(await fx.exists('media/movies/Home Movie'), false);
  assert.deepEqual(state.jfDeleted, ['hm']);
});

test('unknown files are deleted on their own', async () => {
  const fx = await fixture();
  await fx.write('torrents/movies-app/abc/leftover.mkv', 4096);
  const up = fakeStack({}, fx);
  const call = caller(createApp({ token: TOKEN, fsg: fx.fsg, up, log: {} }), TOKEN);
  const items = (await call('GET', '/api/items')).body.items;
  const { job } = await deleteViaApi(call, items[0].id);
  assert.equal(job.status, 'complete');
  assert.equal(await fx.exists('torrents/movies-app/abc'), false);
  assert.ok(!up.calls.some(([, method]) => method !== 'GET'), 'no app was asked to change anything');
});
