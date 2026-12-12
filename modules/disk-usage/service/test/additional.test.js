import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { createApp } from '../server.js';
import { createSettings } from '../lib/disk.js';

const base = JSON.parse(fs.readFileSync(new URL('../dashboard-base.json', import.meta.url)));
test('approved disks persist and appear as rings in the existing panel; failed samples expire', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-rings-'));
  const config = path.join(dir, 'settings.json'), dashboardFile = path.join(dir, 'dashboard.json');
  const settings = createSettings(config);
  let available = true;
  const app = createApp({ token: 'fixture', settings, base, dashboardFile, sources: { secondary: { mount: '/' } }, log: {},
    readDisk: async () => { if (!available) throw Error('offline'); return { used: 123, available: 877 }; }, runScan: async () => ({ sizes: {}, at: Date.now() }) });
  const server = http.createServer(app).listen(0, '127.0.0.1');
  t.after(() => { app.stop(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await once(server, 'listening');
  const call = (route, options) => fetch(`http://127.0.0.1:${server.address().port}${route}`, options);
  const save = (source) => call('/api/settings', { method: 'PUT', headers: { 'X-Module-Token': 'fixture', 'Content-Type': 'application/json' }, body: JSON.stringify({ additionalDisks: [{ source, name: 'Secondary disk', color: '#a855f7' }] }) });
  assert.equal((await save('unknown')).status, 400);
  assert.equal((await save('secondary')).status, 200);
  assert.equal(createSettings(config).get().additionalDisks[0].source, 'secondary');
  const d = JSON.parse(fs.readFileSync(dashboardFile));
  assert.equal(d.panels.length, 4);
  assert.equal(d.panels[0].type, 'yousufbasir-diskrings-panel');
  assert.equal(d.panels[0].options.rings[0].name, 'Secondary disk');
  assert.equal((await call('/api/disk-sources')).status, 401);
  assert.deepEqual(await (await call('/api/disk-sources', { headers: { 'X-Module-Token': 'fixture' } })).json(), { sources: ['secondary'] });
  await app.pollDisks();
  assert.match(await (await call('/metrics')).text(), /hub_additional_disk_used_bytes\{source="secondary"\} 123/);
  available = false;
  await app.pollDisks();
  assert.doesNotMatch(await (await call('/metrics')).text(), /source="secondary"/);
});
