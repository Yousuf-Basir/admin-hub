import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { loadSources, buildInventory, measure } from '../lib/inventory.js';
import { makePlan, itemDetail } from '../lib/plan.js';
import { createApp } from '../server.js';
import { fixture, fakeStack, caller } from './helpers.js';

const inventoryOf = async (state, fx) => { const up = fakeStack(state); return { up, items: await buildInventory(await loadSources(up), fx.fsg) }; };

test('a movie, its download, its Jellyfin entry and a stray hardlink form one title; bytes count once', async () => {
  const fx = await fixture();
  await fx.write('torrents/movies/Film.2020.mkv', 1 << 20);
  await fx.link('torrents/movies/Film.2020.mkv', 'media/movies/Film (2020)/Film (2020).mkv');
  await fx.write('media/movies/Film (2020)/Film (2020).en.srt', 4096);
  await fx.link('torrents/movies/Film.2020.mkv', 'torrents/movies-app/old-copy.mkv'); // no app knows this name
  await fx.write('torrents/movies-app/unrelated/thing.mkv', 4096);
  await fs.mkdir(path.join(fx.root, 'torrents/movies-app/empty-dir'));
  const { items } = await inventoryOf({
    movies: [{ id: 1, title: 'Film', year: 2020, path: '/data/media/movies/Film (2020)', tmdbId: 11 }],
    torrents: [{ hash: 'AA', name: 'Film.2020.mkv', save_path: '/data/torrents/movies', content_path: '/data/torrents/movies/Film.2020.mkv', state: 'stalledUP', progress: 1, size: 1 << 20 }],
    torrentFiles: { AA: [{ name: 'Film.2020.mkv' }] },
    jellyfin: [{ Id: 'j1', Type: 'Movie', Name: 'Film', Path: '/data/media/movies/Film (2020)/Film (2020).mkv', ProviderIds: { Tmdb: '11' } }],
  }, fx);
  const film = items.find((i) => i.title === 'Film');
  assert.deepEqual(film.members.map((m) => m.kind).sort(), ['jellyfin', 'leftover', 'radarr', 'torrent']);
  assert.equal(film.files.length, 4);
  const expected = measure(film.files);
  assert.equal(film.sizeBytes, expected.sizeBytes);
  assert.equal(film.reclaimableBytes, film.sizeBytes, 'all three names of the video are in the title, so it is fully freed');
  assert.ok(items.find((i) => i.type === 'leftover' && i.title === 'unrelated'), 'unknown files are listed on their own');
  assert.ok(!items.some((i) => i.title === 'empty-dir'), 'empty folders are not listed');
});

test('titles that share a download are blocked rather than deleted together', async () => {
  const fx = await fixture();
  await fx.write('torrents/movies/Pack/A.mkv'); await fx.write('torrents/movies/Pack/B.mkv');
  const { items } = await inventoryOf({
    movies: [{ id: 1, title: 'A', path: '/data/media/movies/A' }, { id: 2, title: 'B', path: '/data/media/movies/B' }],
    torrents: [{ hash: 'pp', name: 'Pack', save_path: '/data/torrents/movies', content_path: '/data/torrents/movies/Pack', state: 'stalledUP', size: 2 }],
    torrentFiles: { pp: [{ name: 'Pack/A.mkv' }, { name: 'Pack/B.mkv' }] },
    history: { radarr: [{ movieId: 1, downloadId: 'PP' }, { movieId: 2, downloadId: 'PP' }] },
  }, fx);
  const shared = items.find((i) => i.members.some((m) => m.kind === 'torrent'));
  assert.match(shared.blocked.join(' '), /share downloaded files/);
  await assert.rejects(makePlan(shared, { scope: 'all' }, { up: fakeStack({}), fsg: fx.fsg }), /share downloaded files/);
});

test('symlinks inside a title block it', async () => {
  const fx = await fixture();
  await fs.mkdir(path.join(fx.root, 'media/movies/Linked'));
  await fs.symlink('/etc', path.join(fx.root, 'media/movies/Linked/escape'));
  const { items } = await inventoryOf({ movies: [{ id: 3, title: 'Linked', path: '/data/media/movies/Linked' }] }, fx);
  assert.match(items[0].blocked.join(' '), /Symlink refused/);
});

function seriesState() {
  return {
    series: [{ id: 5, title: 'Show', path: '/data/media/tv/Show', tvdbId: 55 }],
    episodes: { 5: [
      { id: 51, seasonNumber: 1, episodeNumber: 1, title: 'One', hasFile: true, episodeFileId: 501 },
      { id: 52, seasonNumber: 1, episodeNumber: 2, title: 'Two', hasFile: true, episodeFileId: 502 },
      { id: 53, seasonNumber: 1, episodeNumber: 3, title: 'Three', hasFile: true, episodeFileId: 503 },
      { id: 54, seasonNumber: 1, episodeNumber: 4, title: 'Four', hasFile: true, episodeFileId: 503 }, // double episode in one file
    ] },
    episodeFiles: { 5: [
      { id: 501, path: '/data/media/tv/Show/Season 1/Show S01E01.mkv' },
      { id: 502, path: '/data/media/tv/Show/Season 1/Show S01E02.mkv' },
      { id: 503, path: '/data/media/tv/Show/Season 1/Show S01E03-E04.mkv' },
    ] },
    torrents: [{ hash: 'sp', name: 'Show.S01', save_path: '/data/torrents/tv', content_path: '/data/torrents/tv/Show.S01', state: 'stalledUP', size: 3 }],
    torrentFiles: { sp: [{ name: 'Show.S01/e01.mkv' }, { name: 'Show.S01/e02.mkv' }, { name: 'Show.S01/sample.mkv' }] },
    jellyfin: [{ Id: 'js', Type: 'Series', Name: 'Show', Path: '/data/media/tv/Show', ProviderIds: { Tvdb: '55' } }],
    seerr: [{ id: 9, mediaType: 'tv', tvdbId: 55, tmdbId: 0 }],
  };
}

async function seriesFixture() {
  const fx = await fixture();
  await fx.write('torrents/tv/Show.S01/e01.mkv', 65536); await fx.write('torrents/tv/Show.S01/e02.mkv', 65536);
  await fx.write('torrents/tv/Show.S01/sample.mkv', 4096);
  await fx.link('torrents/tv/Show.S01/e01.mkv', 'media/tv/Show/Season 1/Show S01E01.mkv');
  await fx.link('torrents/tv/Show.S01/e02.mkv', 'media/tv/Show/Season 1/Show S01E02.mkv');
  await fx.write('media/tv/Show/Season 1/Show S01E01.en.srt', 1024);
  await fx.write('media/tv/Show/Season 1/Show S01E03-E04.mkv', 65536);
  return fx;
}

test('series detail lists seasons and episodes that are on disk', async () => {
  const fx = await seriesFixture();
  const { up, items } = await inventoryOf(seriesState(), fx);
  const show = items.find((i) => i.title === 'Show');
  assert.deepEqual(show.members.map((m) => m.kind).sort(), ['jellyfin', 'sonarr', 'torrent']);
  const d = await itemDetail(show, { up, fsg: fx.fsg });
  assert.deepEqual(d.seasons.map((s) => [s.season, s.episodes.map((e) => e.episode)]), [[1, [1, 2, 3, 4]]]);
});

test('deleting one episode takes its download copy, subtitle and season pack, and keeps the rest of the series', async () => {
  const fx = await seriesFixture();
  const { up, items } = await inventoryOf(seriesState(), fx);
  const show = items.find((i) => i.title === 'Show');
  const { plan, actions } = await makePlan(show, { scope: 'episodes', episodes: ['sonarr:51'] }, { up, fsg: fx.fsg });
  const files = plan.files.map((f) => f.path);
  assert.ok(files.includes('media/tv/Show/Season 1/Show S01E01.mkv'));
  assert.ok(files.includes('media/tv/Show/Season 1/Show S01E01.en.srt'));
  assert.ok(files.includes('torrents/tv/Show.S01/e01.mkv'));
  assert.ok(files.includes('torrents/tv/Show.S01/e02.mkv'), 'season pack is removed with its data');
  assert.ok(!files.includes('media/tv/Show/Season 1/Show S01E02.mkv'), 'kept episode stays in the library');
  assert.deepEqual(actions.sonarrEpisodes, { seriesId: 5, fileIds: [501], episodeIds: [51] });
  assert.deepEqual(actions.torrents, ['sp']);
  assert.deepEqual(actions.sonarrSeries, []);
  assert.deepEqual(actions.seerrMedia, [], 'partial deletes keep the Seerr record');
  assert.match(plan.warnings.join(' '), /also contains episodes you are keeping/);
  assert.match(plan.warnings.join(' '), /exist only in the download.*sample\.mkv/);
  // e02 keeps its library name, so only e01 (+ srt + sample) is actually freed.
  const e02 = 65536;
  assert.ok(plan.sizeBytes - plan.reclaimableBytes >= e02);
});

test('a double-episode file is deleted for both episodes, with a warning', async () => {
  const fx = await seriesFixture();
  const { up, items } = await inventoryOf(seriesState(), fx);
  const { plan, actions } = await makePlan(items.find((i) => i.title === 'Show'), { scope: 'episodes', episodes: ['sonarr:53'] }, { up, fsg: fx.fsg });
  assert.deepEqual(plan.episodes.map((e) => e.episode), [3, 4]);
  assert.deepEqual(actions.sonarrEpisodes.episodeIds, [53, 54]);
  assert.match(plan.warnings.join(' '), /S1E4/);
  assert.deepEqual(actions.torrents, []);
});

test('deleting the whole series removes every record, download and Seerr entry', async () => {
  const fx = await seriesFixture();
  const { up, items } = await inventoryOf(seriesState(), fx);
  const show = items.find((i) => i.title === 'Show');
  const { plan, actions } = await makePlan(show, { scope: 'all' }, { up, fsg: fx.fsg });
  assert.deepEqual(actions.sonarrSeries, [5]);
  assert.deepEqual(actions.torrents, ['sp']);
  assert.deepEqual(actions.jellyfinItems, ['js']);
  assert.deepEqual(actions.seerrMedia.map((m) => m.id), [9]);
  assert.equal(plan.reclaimableBytes, show.sizeBytes);
  assert.equal(plan.files.length, show.files.length);
});

test('a series only Jellyfin knows about can be deleted per episode', async () => {
  const fx = await fixture();
  await fx.write('media/tv/Home Videos/Season 1/HV S01E01.mkv'); await fx.write('media/tv/Home Videos/Season 1/HV S01E02.mkv');
  const state = {
    jellyfin: [{ Id: 'hv', Type: 'Series', Name: 'Home Videos', Path: '/data/media/tv/Home Videos', ProviderIds: {} }],
    jfEpisodes: { hv: [
      { Id: 'e1', Name: 'First', ParentIndexNumber: 1, IndexNumber: 1, Path: '/data/media/tv/Home Videos/Season 1/HV S01E01.mkv' },
      { Id: 'e2', Name: 'Second', ParentIndexNumber: 1, IndexNumber: 2, Path: '/data/media/tv/Home Videos/Season 1/HV S01E02.mkv' },
    ] },
  };
  const { up, items } = await inventoryOf(state, fx);
  const hv = items.find((i) => i.title === 'Home Videos');
  assert.equal(hv.type, 'series');
  const { plan, actions } = await makePlan(hv, { scope: 'episodes', episodes: ['jellyfin:e2'] }, { up, fsg: fx.fsg });
  assert.deepEqual(plan.files.map((f) => f.path), ['media/tv/Home Videos/Season 1/HV S01E02.mkv']);
  assert.equal(actions.sonarrEpisodes, null);
});

test('refuses when deleted files would only be moved to a trash or recycle bin', async () => {
  const fx = await seriesFixture();
  const state = { ...seriesState(), qbRemove: 'MoveToTrash' };
  const { up, items } = await inventoryOf(state, fx);
  await assert.rejects(makePlan(items.find((i) => i.title === 'Show'), { scope: 'all' }, { up, fsg: fx.fsg }), /trash/);
  const state2 = { ...seriesState(), recycleBin: '/data/recycle' };
  const inv2 = await inventoryOf(state2, fx);
  await assert.rejects(makePlan(inv2.items.find((i) => i.title === 'Show'), { scope: 'all' }, { up: inv2.up, fsg: fx.fsg }), /recycle bin/);
});

test('the service requires its token, and listing or previewing never changes anything', async () => {
  const fx = await seriesFixture();
  const up = fakeStack(seriesState());
  const call = caller(createApp({ token: 't'.repeat(40), fsg: fx.fsg, up, log: {} }), 't'.repeat(40));
  assert.equal((await call('GET', '/api/items', { tok: 'wrong' })).status, 401);
  const list = await call('GET', '/api/items');
  assert.equal(list.status, 200);
  assert.ok(list.body.items.every((i) => !('files' in i) && !('members' in i)), 'internal paths and records are not exposed in the list');
  assert.equal((await call('GET', '/api/items/sonarr%3A5')).status, 200);
  assert.equal((await call('POST', '/api/plans', { body: { itemId: 'sonarr:5', scope: 'all' } })).status, 200);
  assert.ok(!up.calls.some(([, method]) => method !== 'GET'), 'nothing but reads reached the media stack');
});
