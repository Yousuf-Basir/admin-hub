import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validate, createSettings, scan, metrics, dashboard } from '../lib/disk.js';
import { createApp } from '../server.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'disk-usage-'));
const base = JSON.parse(fs.readFileSync(new URL('../dashboard-base.json', import.meta.url), 'utf8'));
const cats = (categories) => validate({ categories });

test('settings validation: names, colours, absolute non-overlapping folders', () => {
  const s = cats([{ name: 'Media', color: '#22C55E', paths: ['/srv/media/', '/srv/media'] }]);
  assert.deepEqual(s.categories[0], { name: 'Media', color: '#22c55e', paths: ['/srv/media'] });
  assert.throws(() => cats([{ name: 'A', color: '#000000', paths: ['/x'] }, { name: 'B', color: '#000000', paths: ['/x/y'] }]), /overlaps/);
  assert.throws(() => cats([{ name: 'A', color: 'green', paths: ['/x'] }]), /colour/);
  assert.throws(() => cats([{ name: 'A', color: '#000000', paths: ['relative'] }]), /absolute/);
  assert.throws(() => cats([{ name: 'A', color: '#000000', paths: ['/'] }]), /absolute/);
  assert.throws(() => cats([{ name: 'Other', color: '#000000', paths: ['/x'] }]), /reserved/);
  assert.throws(() => cats([{ name: 'a"b', color: '#000000', paths: ['/x'] }]), /quotes/);
  assert.throws(() => validate({ scanMinutes: 1 }), /5 to 1440/);
  assert.throws(() => validate({ network: { interface: 'eth0; rm', speedMbps: 1000 } }), /interface/);
});

test('scan sums categories with one du, counts hardlinks once, and reports missing folders', async () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'srv/dl'), { recursive: true });
  fs.mkdirSync(path.join(root, 'srv/lib'), { recursive: true });
  fs.mkdirSync(path.join(root, 'proj'), { recursive: true });
  fs.writeFileSync(path.join(root, 'srv/dl/a.bin'), Buffer.alloc(1 << 20, 1));
  fs.linkSync(path.join(root, 'srv/dl/a.bin'), path.join(root, 'srv/lib/a.bin'));
  fs.writeFileSync(path.join(root, 'proj/b.bin'), Buffer.alloc(1 << 19, 1));
  const s = cats([{ name: 'Media', color: '#22c55e', paths: ['/srv/dl', '/srv/lib'] }, { name: 'Projects', color: '#4f46e5', paths: ['/proj', '/nope'] }]);
  const r = await scan(s, { hostRoot: root });
  assert.ok(r.sizes.Media >= 1 << 20 && r.sizes.Media < (1 << 20) + 65536, `hardlink counted once: ${r.sizes.Media}`);
  assert.ok(r.sizes.Projects >= 1 << 19);
  assert.deepEqual(r.missing, ['/nope']);
  const m = metrics(r);
  assert.match(m, /host_disk_category_allocated_bytes\{category="Media"\} \d+/);
  assert.match(m, /host_disk_scan_timestamp_seconds \d+/);
});

test('dashboard follows the settings: slices, colours and network interface', () => {
  const s = validate({ categories: [{ name: 'Media', color: '#22c55e', paths: ['/m'] }], otherColor: '#eab308', freeColor: '#ffffff', network: { interface: 'ens3', speedMbps: 100 } });
  const d = dashboard(s, base);
  const [pie, cpu, ram, net] = d.panels;
  assert.deepEqual(d.panels.map((p) => p.id), [4, 1, 2, 3]);
  assert.deepEqual(d.panels.map((p) => p.gridPos.y), [0, 13, 13, 13]);
  assert.match(cpu.targets[0].expr, /irate\(node_cpu_seconds_total\{job="node-fast",mode!~"idle\|iowait"/);
  assert.match(ram.targets[0].expr, /node_memory_Shmem_bytes\{job="node-fast"\}/);
  assert.deepEqual(pie.targets.map((t) => t.legendFormat), ['Media', 'Other', 'Free space']);
  assert.deepEqual(pie.fieldConfig.overrides.map((o) => o.properties[0].value.fixedColor), ['#22c55e', '#eab308', '#ffffff']);
  assert.ok(net.targets.every((t) => t.expr.startsWith('irate(') && t.expr.includes('device="ens3",job="node-fast"')));
  assert.equal(net.fieldConfig.defaults.max, 100e6);
  assert.equal(d.uid, 'system-storage');
  assert.deepEqual(d.links.map((l) => [l.title, l.url]), [['Hosted apps', '/d/hosted-apps'], ['Media Manager', '/a/yousufbasir-mediacleanup-app'], ['Disk usage settings', '/a/yousufbasir-diskusage-app']]);
  assert.equal(pie.links[0].title, 'Media Manager');
  const off = dashboard(validate({}), base, new Set(['media-cleanup']));
  assert.deepEqual(off.links.map((l) => l.title), ['Hosted apps', 'Disk usage settings']); // no links to a module turned off
});

function caller(handler, token) {
  return (method, url, { tok = token, body } = {}) => new Promise((resolve) => {
    const req = Object.assign((async function* () { if (body) yield Buffer.from(JSON.stringify(body)); })(), { method, url, headers: { 'x-module-token': tok, 'content-type': 'application/json' } });
    const res = { writeHead(s, h) { this.s = s; this.h = h; }, end(b) { resolve({ status: this.s, body: this.h['Content-Type'].startsWith('application/json') ? JSON.parse(b) : b }); } };
    handler(req, res);
  });
}

test('API: token required for settings, saving rewrites the dashboard and rescans; metrics stay internal-open', async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'host/data/x'), { recursive: true });
  let scans = 0;
  const runScan = async (s) => { scans++; return { sizes: Object.fromEntries(s.categories.map((c) => [c.name, 42])), missing: [], at: Date.now(), durationMs: 1 }; };
  const T = 'k'.repeat(48);
  const app = createApp({ token: T, settings: createSettings(path.join(dir, 'settings.json')), base, hostRoot: path.join(dir, 'host'), dashboardFile: path.join(dir, 'dash.json'), runScan, log: {} });
  const call = caller(app, T);
  assert.equal((await call('GET', '/api/settings', { tok: 'x' })).status, 401);
  const put = await call('PUT', '/api/settings', { body: { categories: [{ name: 'Data', color: '#123456', paths: ['/data'] }] } });
  assert.equal(put.status, 200);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(scans >= 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'dash.json'), 'utf8')).panels[0].targets[0].legendFormat, 'Data');
  assert.match((await call('GET', '/metrics', { tok: '' })).body, /category="Data"\} 42/);
  assert.deepEqual((await call('GET', '/api/folders?path=/data')).body.folders, ['x']);
  assert.equal((await call('GET', '/api/folders?path=/../../etc')).body.path, '/etc', 'paths stay inside the host root');
  assert.equal((await call('PUT', '/api/settings', { body: { categories: [{ name: 'A', color: 'red', paths: ['/a'] }] } })).status, 400);
  app.stop();
});

test('scan reads BSD du output (macOS: KiB, one line per folder)', async () => {
  const root = tmp();
  for (const d of ['Applications', 'opt/homebrew']) fs.mkdirSync(path.join(root, d), { recursive: true });
  const du = path.join(root, 'fake-du');
  // Prints "<KiB>\t<path>" per folder argument, like `du -x -s -k` on macOS.
  fs.writeFileSync(du, '#!/bin/sh\nfor a in "$@"; do case "$a" in -*) ;; *) printf "2048\\t%s\\n" "$a" ;; esac; done\n', { mode: 0o755 });
  const s = cats([{ name: 'Applications', color: '#3b82f6', paths: ['/Applications'] }, { name: 'Homebrew', color: '#a855f7', paths: ['/opt/homebrew'] }]);
  const r = await scan(s, { hostRoot: root, du, platform: 'darwin' });
  assert.deepEqual(r.sizes, { Applications: 2048 * 1024, Homebrew: 2048 * 1024 });
});
