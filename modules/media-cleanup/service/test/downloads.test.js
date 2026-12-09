import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDownloads, downloadMetrics } from '../lib/downloads.js';
import { createApp } from '../server.js';

const H = (c) => c.repeat(40);
const torrent = (hash, o) => ({ hash, name: 'T ' + hash[0], state: 'downloading', progress: 0.5, size: 1000, completed: 500, dlspeed: 100, upspeed: 0, eta: 60, ratio: 0, num_seeds: 3, num_leechs: 1, category: '', added_on: 1700000000, completion_on: -1, save_path: '/data/torrents/x', ...o });

// A fake qBittorrent + Radarr + Sonarr.
function fakeUp(state = {}) {
  const calls = [];
  const torrents = state.torrents ?? [
    torrent(H('a'), { name: 'Movie downloading' }),
    torrent(H('b'), { name: 'Movie imported', state: 'stalledUP', progress: 1, category: 'movies', completion_on: 1700000500 }),
    torrent(H('c'), { name: 'Show waiting', state: 'uploading', progress: 1, category: 'tv' }),
    torrent(H('d'), { name: 'Movie lost', state: 'stoppedUP', progress: 1, category: 'movies' }),
    torrent(H('e'), { name: 'Manual', state: 'stalledUP', progress: 1, category: '' }),
    torrent(H('f'), { name: 'No peers', state: 'stalledDL', progress: 0.1, eta: 8640000 }),
    torrent(H('9'), { name: 'Broken', state: 'missingFiles', progress: 0.3 }),
  ];
  return {
    calls, torrents,
    has: (app) => !(state.missing ?? []).includes(app),
    async request(app, route, opts = {}) {
      calls.push([app, opts.method ?? 'GET', route, opts.body?.toString()]);
      const r = route.split('?')[0];
      if (app === 'qb' && r === '/api/v2/torrents/info') return torrents;
      if (app === 'qb' && r === '/api/v2/transfer/info') return { dl_info_speed: 300, up_info_speed: 20, connection_status: 'connected' };
      if (app === 'qb' && r === '/api/v2/app/webapiVersion') return state.webapi ?? '2.11.4';
      if (app === 'qb' && opts.method === 'POST') {
        const hash = new URLSearchParams(opts.body).get('hashes');
        if (r.endsWith('/delete')) torrents.splice(torrents.findIndex((t) => t.hash === hash), 1);
        return 'Ok.';
      }
      if (r === '/api/v3/downloadclient') return [{ enable: true, implementation: 'QBittorrent', fields: [{ name: app === 'radarr' ? 'movieCategory' : 'tvCategory', value: app === 'radarr' ? 'movies' : 'tv' }] }];
      if (app === 'sonarr' && r === '/api/v3/queue') return { records: [{ downloadId: H('c').toUpperCase(), trackedDownloadState: 'importPending', trackedDownloadStatus: 'warning', statusMessages: [{ title: 'x', messages: ['No files found are eligible for import'] }] }] };
      if (r === '/api/v3/queue') return { records: [] };
      if (app === 'radarr' && r === '/api/v3/history') return { records: [{ downloadId: H('b').toUpperCase(), date: '2026-12-01T00:00:00Z' }] };
      if (r === '/api/v3/history') return { records: [] };
      throw new Error('unexpected ' + app + ' ' + route);
    },
  };
}

test('list: phases, progress, and import state kept separate from download completion', async () => {
  const d = await createDownloads(fakeUp()).list();
  const by = Object.fromEntries(d.items.map((i) => [i.name, i]));
  assert.deepEqual(d.transfer, { down: 300, up: 20, connection: 'connected' });
  assert.equal(by['Movie downloading'].phase, 'downloading'); assert.equal(by['Movie downloading'].import, null); assert.equal(by['Movie downloading'].eta, 60);
  assert.equal(by['Movie imported'].import.state, 'imported'); assert.equal(by['Movie imported'].app, 'radarr');
  assert.deepEqual(by['Show waiting'].import, { state: 'blocked', message: 'No files found are eligible for import' });
  assert.equal(by['Show waiting'].phase, 'seeding');
  assert.equal(by['Movie lost'].import.state, 'not imported');
  assert.equal(by['Manual'].import, null); assert.equal(by['Manual'].app, null);   // not Radarr/Sonarr: no import expected
  assert.equal(by['No peers'].phase, 'stalled'); assert.equal(by['No peers'].eta, null); // 8640000 = qBittorrent's "infinite"
  assert.equal(by['Broken'].phase, 'error');
  assert.ok(d.items.findIndex((i) => !i.done) < d.items.findIndex((i) => i.done), 'unfinished first');
  const m = downloadMetrics(d);
  assert.match(m, /^media_download_speed_bytes\{direction="down"\} 300$/m);
  assert.match(m, /^media_download_stalled\{name="No peers",hash="f{40}"\} 1$/m);
  assert.match(m, /^media_download_error\{name="Broken"/m);
  assert.deepEqual([...m.matchAll(/^media_download_not_imported\{name="([^"]+)"/gm)].map((x) => x[1]).sort(), ['Movie lost', 'Show waiting']);
});

test('without Radarr/Sonarr nothing expects an import; without qBittorrent the list explains setup', async () => {
  const d = await createDownloads(fakeUp({ missing: ['radarr', 'sonarr'] })).list();
  assert.ok(d.items.every((i) => i.import === null));
  await assert.rejects(createDownloads(fakeUp({ missing: ['qb'] })).list(), /qBittorrent is not set up/);
});

test('actions: stop/start on qBittorrent 5, pause/resume on 4, remove with or without files, only known hashes', async () => {
  const up = fakeUp();
  const dl = createDownloads(up);
  await dl.act(H('a'), 'pause'); await dl.act(H('a'), 'resume');
  await dl.act(H('e'), 'remove', { deleteFiles: true });
  await dl.act(H('d'), 'remove');
  const posts = up.calls.filter((c) => c[1] === 'POST').map((c) => [c[2], c[3]]);
  assert.deepEqual(posts, [
    ['/api/v2/torrents/stop', `hashes=${H('a')}`], ['/api/v2/torrents/start', `hashes=${H('a')}`],
    ['/api/v2/torrents/delete', `hashes=${H('e')}&deleteFiles=true`], ['/api/v2/torrents/delete', `hashes=${H('d')}&deleteFiles=false`],
  ]);
  const old = fakeUp({ webapi: '2.8.3' });
  await createDownloads(old).act(H('a'), 'pause');
  assert.equal(old.calls.find((c) => c[1] === 'POST')[2], '/api/v2/torrents/pause');
  await assert.rejects(dl.act(H('7'), 'pause'), /no longer exists/);
  await assert.rejects(dl.act('abc&hashes=all', 'pause'), /Bad download id/);
  await assert.rejects(dl.act(H('a'), 'recheck'), /Unknown action/);
});

test('API: token required, remove is audited, /metrics is open on the hub network only', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'downloads-'));
  const auditFile = path.join(dir, 'audit.jsonl');
  const token = 't'.repeat(40);
  const up = fakeUp();
  const server = http.createServer(createApp({ token, up, fsg: {}, auditFile, log: {} }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, p, body, t = token) => fetch(base + p, { method, headers: { 'X-Cleanup-Token': t, 'X-Grafana-User': 'yousuf', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  try {
    assert.equal((await call('GET', '/api/downloads', null, 'nope')).status, 401);
    assert.equal((await (await call('GET', '/api/downloads')).json()).items.length, 7);
    assert.equal((await call('POST', `/api/downloads/${H('e')}/remove`, { deleteFiles: true })).status, 200);
    const log = (await fs.readFile(auditFile, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(log[0].user, 'yousuf'); assert.equal(log[0].download, 'Manual'); assert.equal(log[0].action, 'remove download and files');
    assert.match(await (await fetch(base + '/metrics')).text(), /media_downloads\{phase="downloading"\} 1/);
  } finally { server.close(); }
});
