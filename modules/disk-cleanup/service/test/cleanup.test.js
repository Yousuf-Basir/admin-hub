import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHost, checkFolder } from '../lib/host.js';
import { KINDS, preview, execute } from '../lib/rules.js';
import { validate, dueSlot, nextRun, localParts } from '../lib/settings.js';

const DAY = 86400000;
function tmp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dc-test-'))); }
function write(p, bytes = 8192, ageDays = 0) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(bytes, 1));
  if (ageDays) { const t = (Date.now() - ageDays * DAY) / 1000; fs.utimesSync(p, t, t); }
}
function age(p, days) { const t = (Date.now() - days * DAY) / 1000; fs.utimesSync(p, t, t); }
// TEST_PLATFORM=darwin runs the macOS code paths (BSD-compatible du/find flags, Node deletes) on Linux too.
const PLATFORM = process.env.TEST_PLATFORM || process.platform;
function hostFor(root, extra = {}) {
  const h = createHost({ platform: PLATFORM });
  return Object.assign(h, { homes: async () => [path.join(root, 'root'), path.join(root, 'home/bob')], runningExes: async () => [], runningCwds: async () => [], processArgs: async () => '' }, extra);
}
const rule = (kind, params = {}, id = kind) => ({ id, kind, name: KINDS[kind].label, enabled: true, params: KINDS[kind].validate({ ...KINDS[kind].defaults, ...params }) });

test('folder guard refuses system, project and media folders', () => {
  for (const p of ['/', '/root', '/etc/nginx', '/root/projects/x', '/srv/media-data/movies', '/var/lib/docker/x', 'relative', '/root/../etc', '/x']) assert.ok(checkFolder(p), p);
  assert.equal(checkFolder('/root/.config/google-chrome-headless'), null);
});

test('remove() only deletes inside its folder and never through a symlink', async () => {
  const root = tmp(), h = hostFor(root);
  write(path.join(root, 'keep/file'));
  write(path.join(root, 'box/a/file'));
  fs.symlinkSync(path.join(root, 'keep'), path.join(root, 'box/link'));
  await assert.rejects(h.remove(path.join(root, 'keep'), path.join(root, 'box')), /Refusing/);
  await assert.rejects(h.remove(path.join(root, 'box'), path.join(root, 'box')), /Refusing/);
  await assert.rejects(h.remove(path.join(root, 'box/../keep'), path.join(root, 'box')), /Refusing/);
  await assert.rejects(h.remove(path.join(root, 'box/link'), path.join(root, 'box')), /resolves/);
  await assert.rejects(h.remove('/etc', '/'), /Refusing/);
  assert.equal(await h.remove(path.join(root, 'box/a'), path.join(root, 'box')), true);
  assert.equal(fs.existsSync(path.join(root, 'box/a')), false);
  assert.equal(fs.existsSync(path.join(root, 'keep/file')), true);
});

test('codex: keeps the current release and any release in use', async () => {
  const root = tmp();
  const rel = path.join(root, 'root/.codex/packages/daemon/releases');
  for (const v of ['1.0', '1.1', '1.2', '0.9']) write(path.join(rel, v, 'bin/codex'), 65536);
  fs.symlinkSync(path.join(rel, '1.2'), path.join(root, 'root/.codex/packages/daemon/current'));
  write(path.join(root, 'home/bob/.codex/packages/standalone/releases/2.0/bin'), 4096); // no current pointer → untouched
  const h = hostFor(root, { runningExes: async () => [path.join(rel, '0.9/bin/codex')] });
  const r = rule('codex-releases');
  const pv = await preview(h, r);
  assert.deepEqual(pv.items.map((i) => path.basename(i.path)).sort(), ['1.0', '1.1']);
  assert.ok(pv.bytes >= 2 * 65536);
  const res = await execute(h, r);
  assert.equal(res.ok, true);
  assert.deepEqual(fs.readdirSync(rel).sort(), ['0.9', '1.2']);
  assert.ok(fs.existsSync(path.join(root, 'home/bob/.codex/packages/standalone/releases/2.0')));
});

test('hermes tools: deletes only old versions of tools facts.json knows', async () => {
  const root = tmp(), dir = path.join(root, 'root/.hermes/tools');
  for (const d of ['node-26.7.0-linux-x64', 'node-26.1.0-linux-x64', 'python-3.14.7', 'python-3.13.0', 'fetch-abc123', 'nodejs-extra-1']) write(path.join(dir, d, 'x'));
  fs.writeFileSync(path.join(dir, 'facts.json'), JSON.stringify({ packages: { node: { entry: 'node-26.7.0-linux-x64' }, python: { entry: 'python-3.14.7' } } }));
  const h = hostFor(root);
  await execute(h, rule('hermes-tools'));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['facts.json', 'fetch-abc123', 'node-26.7.0-linux-x64', 'nodejs-extra-1', 'python-3.14.7']);
});

test('old files: only matching entries older than the limit', async () => {
  const root = tmp(), dir = path.join(root, 'root/.config/chrome');
  write(path.join(dir, 'scoped_dirOLD/a')); age(path.join(dir, 'scoped_dirOLD'), 10);
  write(path.join(dir, 'scoped_dirNEW/a'));
  write(path.join(dir, 'Default/a')); age(path.join(dir, 'Default'), 10);
  const r = rule('old-files', { folder: dir, pattern: 'scoped_dir*', olderThanDays: 3 }, 'chrome');
  const h = hostFor(root);
  assert.deepEqual((await preview(h, r)).items.map((i) => i.label), ['scoped_dirOLD/']);
  await execute(h, r);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['Default', 'scoped_dirNEW']);
  assert.throws(() => KINDS['old-files'].validate({ folder: '/root/projects/app', pattern: '*', olderThanDays: 1 }), /never touches/);
  assert.throws(() => KINDS['old-files'].validate({ folder: dir, pattern: '../x', olderThanDays: 1 }), /pattern/);
});

test('npm cache and pm2 logs act only above their limits', async () => {
  const root = tmp(), h = hostFor(root);
  write(path.join(root, 'root/.npm/_cacache/big'), 3 * 1048576);
  write(path.join(root, 'home/bob/.npm/_cacache/small'), 4096);
  await execute(h, rule('npm-cache', { maxMB: 10 }));
  assert.ok(fs.existsSync(path.join(root, 'root/.npm/_cacache/big')));
  await execute(h, rule('npm-cache', { maxMB: 10 }));
  const r = rule('npm-cache'); r.params.maxMB = 1; // below validation minimum, for the test only
  await execute(h, r);
  assert.equal(fs.existsSync(path.join(root, 'root/.npm/_cacache')), false);
  assert.ok(fs.existsSync(path.join(root, 'home/bob/.npm/_cacache/small')));

  write(path.join(root, 'root/.pm2/logs/app-out.log'), 2 * 1048576);
  write(path.join(root, 'root/.pm2/logs/app-error.log'), 4096);
  const pv = await preview(h, rule('pm2-logs', { maxMB: 1 }));
  assert.equal(pv.items.length, 2);
  await execute(h, rule('pm2-logs', { maxMB: 1 }));
  assert.equal(fs.statSync(path.join(root, 'root/.pm2/logs/app-out.log')).size, 0);
  assert.ok(fs.existsSync(path.join(root, 'root/.pm2/logs/app-error.log')));
});

test('node_modules: lists inactive projects only and deletes just the chosen ones', async () => {
  const root = tmp(), projects = path.join(root, 'projects');
  for (const p of ['old-a', 'old-b', 'active']) {
    write(path.join(projects, p, 'package.json'));
    write(path.join(projects, p, 'node_modules/x/index.js'), 16384);
    age(path.join(projects, p, 'package.json'), 100);
  }
  write(path.join(projects, 'active/src/new.js'));
  const h = hostFor(root);
  const r = rule('node-modules', { roots: [projects], inactiveDays: 30 });
  const pv = await preview(h, r);
  assert.deepEqual(pv.items.map((i) => i.label).sort(), ['old-a', 'old-b']);
  const res = await execute(h, r, { only: [path.join(projects, 'old-a/node_modules')] });
  assert.equal(res.ok, true);
  assert.equal(fs.existsSync(path.join(projects, 'old-a/node_modules')), false);
  assert.ok(fs.existsSync(path.join(projects, 'old-b/node_modules')));
  assert.ok(fs.existsSync(path.join(projects, 'old-a/package.json')));
  const none = await execute(h, r, { only: [] });
  assert.equal(none.removed.length, 0);
  assert.ok(fs.existsSync(path.join(projects, 'old-b/node_modules')));
});

test('docker images: unused and old only; untag by name, never force', async () => {
  const now = Date.now(), calls = [];
  const images = [
    { Id: 'sha256:aaa', RepoTags: ['old:1', 'old:latest'], Created: (now - 30 * DAY) / 1000, Size: 100 },
    { Id: 'sha256:bbb', RepoTags: ['used:1'], Created: (now - 30 * DAY) / 1000, Size: 200 },
    { Id: 'sha256:ccc', RepoTags: ['fresh:1'], Created: (now - 1 * DAY) / 1000, Size: 300 },
    { Id: 'sha256:ddd', RepoTags: ['<none>:<none>'], Created: (now - 30 * DAY) / 1000, Size: 400 },
  ];
  const docker = async (m, p) => {
    calls.push(`${m} ${p}`);
    if (p === '/images/json') return images;
    if (p.startsWith('/containers/json')) return [{ ImageID: 'sha256:bbb' }];
    return [];
  };
  const h = hostFor(tmp(), { docker, availBytes: async () => 0 });
  const r = rule('docker-images', { olderThanDays: 7 });
  const pv = await preview(h, r, now);
  assert.equal(pv.bytes, 500);
  await execute(h, r, { now });
  assert.deepEqual(calls.filter((c) => c.startsWith('DELETE')), ['DELETE /images/old%3A1', 'DELETE /images/old%3Alatest', 'DELETE /images/sha256%3Addd']);
});

test('settings: defaults, validation, new kinds appear switched off, manual rules never scheduled', () => {
  const s = validate({});
  assert.ok(s.timezone); // host time zone by default
  assert.ok(s.rules.find((r) => r.id === 'docker-images').enabled);
  assert.equal(s.rules.find((r) => r.id === 'node-modules').enabled, false);
  const partial = validate({ rules: [{ id: 'journal', kind: 'journal', enabled: true, params: { maxMB: 100 } }] });
  assert.equal(partial.rules.length, Object.keys(KINDS).length - 1); // every single-instance kind present
  assert.equal(partial.rules.find((r) => r.kind === 'docker-images').enabled, false);
  assert.equal(validate({ rules: [{ id: 'nm', kind: 'node-modules', enabled: true }] }).rules[0].enabled, false);
  assert.throws(() => validate({ schedule: { time: '25:00' } }), /Time/);
  assert.throws(() => validate({ timezone: 'Mars/Base' }), /time zone/);
  assert.throws(() => validate({ rules: [{ id: 'a', kind: 'journal' }, { id: 'a', kind: 'apt-cache' }] }), /repeated/);
  assert.throws(() => validate({ rules: [{ id: 'x', kind: 'rm-rf' }] }), /Unknown/);
});

test('schedule: due once per local day in its time zone, next run computed', () => {
  const s = validate({ schedule: { frequency: 'daily', time: '03:00' }, timezone: 'Asia/Dhaka' });
  const at = new Date('2026-12-10T21:05:00Z'); // 03:05 on Dec 11 in Dhaka
  assert.equal(localParts(at, 'Asia/Dhaka').time, '03:05');
  assert.equal(dueSlot(s, at, null), '2026-12-11');
  assert.equal(dueSlot(s, at, '2026-12-11'), null);
  assert.equal(dueSlot(s, new Date('2026-12-10T20:55:00Z'), null), null); // 02:55
  assert.equal(dueSlot(s, new Date('2026-12-11T01:00:00Z'), null), null); // 07:00, too late
  assert.equal(nextRun(s, new Date('2026-12-10T12:00:00Z')), '2026-12-10T21:00:00.000Z');
  const w = validate({ schedule: { frequency: 'weekly', weekday: 'fri', time: '03:00' }, timezone: 'Asia/Dhaka' });
  assert.equal(dueSlot(w, at, null), '2026-12-11'); // Dec 11 2026 is a Friday
  assert.equal(dueSlot({ ...w, schedule: { ...w.schedule, weekday: 'mon' } }, at, null), null);
  assert.equal(nextRun(validate({ schedule: { frequency: 'off' } })), null);
});

test('claude: keeps the version ~/.local/bin/claude points to', async () => {
  const root = tmp(), v = path.join(root, 'root/.local/share/claude/versions');
  for (const n of ['2.1.296', '2.1.322']) write(path.join(v, n), 65536);
  fs.mkdirSync(path.join(root, 'root/.local/bin'), { recursive: true });
  fs.symlinkSync(path.join(v, '2.1.322'), path.join(root, 'root/.local/bin/claude'));
  write(path.join(root, 'home/bob/.local/share/claude/versions/1.0'), 4096); // no pointer → kept
  await execute(hostFor(root), rule('claude-versions'));
  assert.deepEqual(fs.readdirSync(v), ['2.1.322']);
  assert.ok(fs.existsSync(path.join(root, 'home/bob/.local/share/claude/versions/1.0')));
});

test('browser cache: clears only cache folders over the limit, keeps logins, skips a running browser', async () => {
  const root = tmp(), b = path.join(root, 'browsers');
  for (const prof of ['play', 'open']) {
    write(path.join(b, prof, 'Local State'), 100);
    write(path.join(b, prof, 'Default/Cookies'), 4096);
    write(path.join(b, prof, 'Default/Cache/data'), 12 * 1048576);
    write(path.join(b, prof, 'Default/Code Cache/js'), 1048576);
  }
  write(path.join(b, 'small/Local State'), 100);
  write(path.join(b, 'small/Default/Cache/data'), 4096);
  write(path.join(b, 'notes/readme.txt'), 100);
  const h = hostFor(root, { processArgs: async () => `chrome --user-data-dir=${path.join(b, 'open')} ` });
  const r = rule('browser-cache', { roots: [b], maxMB: 10 });
  const pv = await preview(h, r);
  assert.deepEqual(pv.items.map((i) => i.label).sort(), ['play/Default/Cache', 'play/Default/Code Cache']);
  assert.match(pv.note, /1 profile/);
  await execute(h, r);
  assert.equal(fs.existsSync(path.join(b, 'play/Default/Cache')), false);
  assert.ok(fs.existsSync(path.join(b, 'play/Default/Cookies')));
  assert.ok(fs.existsSync(path.join(b, 'open/Default/Cache/data')));
  assert.ok(fs.existsSync(path.join(b, 'small/Default/Cache/data')));
});

test('bun cache: deleted only over the limit', async () => {
  const root = tmp(), h = hostFor(root);
  write(path.join(root, 'root/.bun/install/cache/pkg'), 12 * 1048576);
  write(path.join(root, 'root/.bun/bin/bun'), 4096);
  await execute(h, rule('bun-cache', { maxMB: 20 }));
  assert.ok(fs.existsSync(path.join(root, 'root/.bun/install/cache/pkg')));
  await execute(h, rule('bun-cache', { maxMB: 10 }));
  assert.equal(fs.existsSync(path.join(root, 'root/.bun/install/cache')), false);
  assert.ok(fs.existsSync(path.join(root, 'root/.bun/bin/bun')));
});

test('Next.js builds: inactive projects only, running apps skipped', async () => {
  const root = tmp(), projects = path.join(root, 'projects');
  for (const p of ['old', 'running', 'active']) {
    write(path.join(projects, p, 'package.json')); age(path.join(projects, p, 'package.json'), 100);
    write(path.join(projects, p, '.next/server/page.js'), 16384);
  }
  write(path.join(projects, 'active/app/page.tsx'));
  const h = hostFor(root, { runningCwds: async () => [path.join(projects, 'running')] });
  const r = rule('next-builds', { roots: [projects], inactiveDays: 30 });
  const pv = await preview(h, r);
  assert.deepEqual(pv.items.map((i) => i.label), ['old']);
  assert.match(pv.note, /1 inactive project/);
  await execute(h, r, { only: pv.items.map((i) => i.path) });
  assert.equal(fs.existsSync(path.join(projects, 'old/.next')), false);
  assert.ok(fs.existsSync(path.join(projects, 'old/package.json')));
  assert.ok(fs.existsSync(path.join(projects, 'running/.next')));
});

test('docker volumes: only unused ones; anonymous on schedule, named only when ticked', async () => {
  const now = Date.now(), calls = [], hex = (c) => c.repeat(64);
  const old = new Date(now - 30 * DAY).toISOString(), fresh = new Date(now - DAY).toISOString();
  const df = { Volumes: [
    { Name: hex('a'), CreatedAt: old, UsageData: { RefCount: 0, Size: 100 } },
    { Name: hex('b'), CreatedAt: fresh, UsageData: { RefCount: 0, Size: 200 } },
    { Name: hex('c'), CreatedAt: old, UsageData: { RefCount: 1, Size: 300 } },
    { Name: hex('d'), CreatedAt: old, UsageData: { RefCount: 0, Size: 350 } }, // a stopped container still mounts it
    { Name: 'shop_db', CreatedAt: old, Labels: { 'com.docker.compose.project': 'shop' }, UsageData: { RefCount: 0, Size: 400 } },
    { Name: 'app_data', CreatedAt: old, UsageData: { RefCount: 1, Size: 500 } },
  ] };
  const docker = async (m, p) => {
    calls.push(`${m} ${p}`);
    if (p.startsWith('/system/df')) return df;
    if (p.startsWith('/containers/json')) return [{ Mounts: [{ Type: 'volume', Name: hex('d') }] }];
    return null;
  };
  const h = hostFor(tmp(), { docker, availBytes: async () => 0 });
  const anon = rule('docker-volumes-anon', { olderThanDays: 7 });
  assert.deepEqual((await preview(h, anon, now)).items.map((i) => i.id), [hex('a')]);
  await execute(h, anon, { now });
  const named = rule('docker-volumes');
  const pv = await preview(h, named, now);
  assert.deepEqual(pv.items.map((i) => i.label), ['shop_db']);
  assert.equal(KINDS['docker-volumes'].manual, true);
  await execute(h, named, { now, only: [] });
  await execute(h, named, { now, only: ['shop_db'] });
  assert.deepEqual(calls.filter((c) => c.startsWith('DELETE')), [`DELETE /volumes/${hex('a')}`, 'DELETE /volumes/shop_db']);
});

test('HOST_CONTROL=docker runs only Docker rules; off runs none', async () => {
  const root = tmp();
  const h = hostFor(root, { mode: 'docker', docker: async (m, p) => (p.startsWith('/images') || p.startsWith('/containers') ? [] : { Volumes: [], BuildCache: [] }) });
  assert.match((await preview(h, rule('npm-cache'))).error, /Only Docker rules/);
  assert.equal((await preview(h, rule('docker-images'))).error, undefined);
  const off = hostFor(root, { mode: 'off' });
  assert.match((await preview(off, rule('docker-images'))).error, /off/);
  const r = await execute(off, rule('npm-cache'));
  assert.equal(r.removed.length, 0);
  assert.ok(r.skipped);
  // Linux-only rules say so on macOS
  const mac = hostFor(root, { platform: 'darwin' });
  assert.match((await preview(mac, rule('journal'))).error, /Not on macOS/);
  assert.equal((await preview(mac, rule('npm-cache'))).error, undefined);
});
