import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSettings } from '../lib/settings.js';
import { createUpstream } from '../lib/upstream.js';
import { createFsGuard } from '../lib/fsguard.js';
import { createApp } from '../server.js';
import { caller, fixture } from './helpers.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mc-settings-'));

test('settings keep secrets server-side, keep them when left empty, and validate folders', () => {
  const file = path.join(tmp(), 'settings.json');
  const s = createSettings(file);
  assert.deepEqual(s.get().roots, []);
  s.save({ roots: ['media/movies/', '/torrents'], apps: { radarr: { url: 'http://radarr:7878/', apiKey: 'synthetic-key' }, qbittorrent: { url: 'http://qb:8080', username: 'u', password: 'synthetic-pw' } } });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const view = s.view();
  assert.deepEqual(view.roots, ['media/movies', 'torrents']);
  assert.equal(view.apps.radarr.url, 'http://radarr:7878');
  assert.equal(view.apps.radarr.apiKeySet, true);
  assert.equal(view.apps.qbittorrent.passwordSet, true);
  assert.ok(!JSON.stringify(view).includes('synthetic'), 'no secret in the page view');
  s.save({ apps: { radarr: { url: 'http://radarr:7878', apiKey: '' } } });
  assert.equal(createSettings(file).get().apps.radarr.apiKey, 'synthetic-key', 'empty key keeps the stored one');
  s.save({ apps: { radarr: { clear: true } } });
  assert.equal(createSettings(file).get().apps.radarr.apiKey, undefined);
  assert.throws(() => s.save({ roots: ['media', 'media/movies'] }), /inside/);
  assert.throws(() => s.save({ roots: ['../etc'] }), /Invalid/);
  assert.throws(() => s.save({ apps: { sonarr: { url: 'ftp://x' } } }), /http/);
});

test('apps that are not set up are skipped instead of failing', async () => {
  const up = createUpstream({ settings: () => ({ apps: { radarr: { url: '' } } }) });
  assert.equal(up.has('radarr'), false);
  await assert.rejects(up.request('radarr', '/api/v3/movie'), /not set up/);
  const results = await up.test();
  assert.deepEqual(Object.values(results).map((r) => r.ok), [null, null, null, null, null]);
});

test('settings API: page view, folder picker inside the media folder, and an empty list until folders are chosen', async () => {
  const fx = await fixture();
  const s = createSettings(path.join(tmp(), 'settings.json'));
  const rebuild = () => ({ fsg: createFsGuard({ mediaRoot: fx.root, roots: s.get().roots }), up: createUpstream({ settings: s.get }) });
  const T = 't'.repeat(40);
  const call = caller(createApp({ token: T, ...rebuild(), settings: s, rebuild, mediaDir: fx.root, log: {} }), T);
  assert.equal((await call('GET', '/api/items')).body.needsSetup, true);
  const folders = await call('GET', '/api/settings/folders?path=torrents');
  assert.deepEqual(folders.body.folders, ['movies', 'movies-app', 'tv']);
  assert.equal((await call('GET', '/api/settings/folders?path=../..')).status, 400);
  const saved = await call('PUT', '/api/settings', { body: { roots: ['media/movies'] } });
  assert.equal(saved.status, 200);
  const list = await call('GET', '/api/items');
  assert.equal(list.status, 200);
  assert.equal(list.body.needsSetup, undefined);
  assert.equal((await call('PUT', '/api/settings', { body: { roots: ['../x'] } })).status, 400);
});
