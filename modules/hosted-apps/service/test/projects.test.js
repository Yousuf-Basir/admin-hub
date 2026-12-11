import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createProjects, createRunner, nginxSites } from '../lib/projects.js';

function tmp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ha-proj-'))); }
function write(p, bytes = 4096) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(bytes, 97)); }
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, stdio: 'pipe' });

// A machine in a temp folder: two projects, a hub, nginx config. systemctl/nginx/kill are recorded, not run.
function setup({ nginxTestFails = false } = {}) {
  const root = tmp(), projects = path.join(root, 'projects'), nginx = path.join(root, 'nginx'), archive = path.join(root, 'archive');
  const app = path.join(projects, 'shop');
  write(path.join(app, 'package.json'), 100);
  write(path.join(app, 'src/index.js'), 100);
  write(path.join(app, 'node_modules/x/index.js'), 1 << 20);
  write(path.join(app, 'server/.venv/lib/site.py'), 1 << 20);
  write(path.join(app, 'server/pyproject.toml'), 100);
  fs.writeFileSync(path.join(app, '.gitignore'), 'node_modules\n.venv\n.env\n');
  git(app, 'init', '-q'); git(app, 'add', '.'); git(app, 'commit', '-qm', 'init');
  fs.writeFileSync(path.join(app, '.env'), 'SECRET=1\n');
  fs.appendFileSync(path.join(app, 'src/index.js'), '// changed\n');
  write(path.join(projects, 'tool/requirements.txt'), 10);
  const hub = path.join(projects, 'hub');
  write(path.join(hub, 'compose.yaml'), 10);
  fs.mkdirSync(path.join(nginx, 'sites-available'), { recursive: true }); fs.mkdirSync(path.join(nginx, 'sites-enabled'));
  fs.writeFileSync(path.join(nginx, 'sites-available/shop.conf'), 'server { server_name shop.example.com; location / { proxy_pass http://127.0.0.1:4100; } }\n');
  fs.symlinkSync(path.join(nginx, 'sites-available/shop.conf'), path.join(nginx, 'sites-enabled/shop.conf'));
  fs.writeFileSync(path.join(nginx, 'sites-available/other.conf'), 'server { server_name other.example.com; root /var/www/other; }\n');
  fs.symlinkSync(path.join(nginx, 'sites-available/other.conf'), path.join(nginx, 'sites-enabled/other.conf'));

  const calls = [];
  const real = createRunner();
  const run = (bin, args, o = {}) => {
    if (['systemctl', 'nginx', 'kill'].includes(bin)) { calls.push(`${bin} ${args.join(' ')}`); return Promise.resolve({ stdout: '', stderr: nginxTestFails ? 'nginx: bad config' : '', code: bin === 'nginx' && nginxTestFails ? 1 : 0 }); }
    if ((bin === 'sh' && args[1]?.startsWith('for p in /proc')) || bin === 'ps' || bin === 'lsof') return Promise.resolve({ stdout: '', stderr: '', code: 0 }); // no other processes
    return real(bin, args, o);
  };
  const pm2Procs = [{ kind: 'pm2', id: '7', name: 'shop-web', state: 'online', ok: true, pid: 999999, detail: app }];
  const host = {
    list: async () => ({ processes: pm2Procs, owner: (port) => (port === 4100 ? pm2Procs[0] : null) }),
    pm2: async (args) => { calls.push(`pm2 ${args.join(' ')}`); },
  };
  const docker = async () => [];
  // TEST_PLATFORM=darwin runs the macOS code paths (BSD-compatible flags, Node deletes) on Linux too.
  const p = createProjects({ run, docker, host, nginxDir: nginx, roots: () => [projects], hubDir: hub, archiveDir: archive, log: {}, platform: process.env.TEST_PLATFORM || process.platform });
  return { root, projects, app, hub, nginx, archive, calls, p };
}

test('scan: top-most projects, dependencies, git state, process and nginx site', async () => {
  const { p, app } = setup();
  const { projects } = await p.scan();
  assert.deepEqual(projects.map((x) => x.name), ['hub', 'shop', 'tool']);
  const shop = projects.find((x) => x.name === 'shop');
  assert.deepEqual(shop.deps.map((d) => d.rel).sort(), ['node_modules', 'server/.venv']);
  assert.ok(shop.depBytes >= 2 << 20);
  assert.equal(shop.git.changed, 1);
  assert.equal(shop.git.remote, null);
  assert.ok(shop.git.localOnly.includes('.env'));
  assert.deepEqual(shop.processes.map((x) => x.name), ['shop-web']);
  assert.deepEqual(shop.sites.map((s) => s.name), ['shop.conf']);
  assert.equal(projects.find((x) => x.name === 'hub').protected, true);
  assert.ok(fs.existsSync(app));
});

test('keep only code: removed from PM2, dependencies deleted, code kept', async () => {
  const { p, app, calls } = setup();
  await p.scan();
  const r = await p.act(app, 'clean');
  assert.equal(r.ok, true, JSON.stringify(r.steps));
  assert.deepEqual(calls, ['pm2 delete 7', 'pm2 save']);
  assert.equal(fs.existsSync(path.join(app, 'node_modules')), false);
  assert.equal(fs.existsSync(path.join(app, 'server/.venv')), false);
  assert.ok(fs.existsSync(path.join(app, 'src/index.js')));
  assert.ok(fs.existsSync(path.join(app, '.env')));
});

test('delete: needs the name, keeps a copy of what exists only here, removes PM2 entry, nginx site and folder', async () => {
  const { p, app, nginx, archive, calls } = setup();
  await assert.rejects(p.act(app, 'delete', { confirm: 'wrong' }), /Type the project name/);
  assert.ok(fs.existsSync(app));
  const r = await p.act(app, 'delete', { confirm: 'shop', sites: [path.join(nginx, 'sites-enabled/shop.conf')] });
  assert.equal(r.ok, true, JSON.stringify(r.steps));
  assert.equal(fs.existsSync(app), false);
  assert.ok(calls.includes('pm2 delete 7') && calls.includes('pm2 save') && calls.includes('nginx -t') && calls.includes((process.env.TEST_PLATFORM || process.platform) === 'darwin' ? 'nginx -s reload' : 'systemctl reload nginx'));
  assert.equal(fs.existsSync(path.join(nginx, 'sites-enabled/shop.conf')), false);
  assert.equal(fs.existsSync(path.join(nginx, 'sites-available/shop.conf')), false);
  assert.ok(fs.existsSync(path.join(nginx, 'sites-enabled/other.conf')));
  const files = fs.readdirSync(archive);
  assert.ok(files.some((f) => f.endsWith('.bundle')), files.join()); // no remote: whole history kept
  assert.ok(files.some((f) => f.endsWith('.patch')));
  assert.ok(files.some((f) => f.startsWith('nginx-shop.conf')));
  const tar = files.find((f) => f.endsWith('-local-files.tar.gz'));
  const listed = execFileSync('tar', ['-tzf', path.join(archive, tar)]).toString();
  assert.match(listed, /\.env/);
  assert.doesNotMatch(listed, /node_modules|\.venv/);
});

test('delete: the hub is refused; a failing nginx -t puts the site back', async () => {
  const s = setup();
  await s.p.scan();
  await assert.rejects(s.p.act(s.hub, 'delete', { confirm: 'hub' }), /admin hub/);
  const f = setup({ nginxTestFails: true });
  await f.p.scan();
  const r = await f.p.act(f.app, 'delete', { confirm: 'shop', keepCopy: false, sites: [path.join(f.nginx, 'sites-enabled/shop.conf')] });
  assert.ok(r.steps.some((x) => !x.ok && /sites restored/.test(x.error)));
  assert.ok(fs.existsSync(path.join(f.nginx, 'sites-enabled/shop.conf')));
  assert.match(fs.readFileSync(path.join(f.nginx, 'sites-available/shop.conf'), 'utf8'), /shop\.example\.com/);
});

test('remove() refuses paths outside the project, symlinks and the hub', async () => {
  const { p, app, hub, root } = setup();
  fs.symlinkSync(hub, path.join(app, 'link'));
  await assert.rejects(p.remove(path.join(app, 'link'), app), /resolves/);
  await assert.rejects(p.remove(hub, path.dirname(hub)), /admin hub/);
  await assert.rejects(p.remove(path.join(root, 'x'), app), /Refusing/);
  await assert.rejects(p.remove(app, app), /Refusing/);
});

test('nginx sites: hosts, proxy ports and roots per file', () => {
  const { nginx } = setup();
  const s = nginxSites(nginx);
  assert.deepEqual(s.map((x) => [x.name, x.hosts, x.ports, x.roots]), [['other.conf', ['other.example.com'], [], ['/var/www/other']], ['shop.conf', ['shop.example.com'], [4100], []]]);
});

test('stop: PM2 stopped (entry kept), nothing deleted', async () => {
  const { p, app, calls } = setup();
  await p.scan();
  const r = await p.act(app, 'stop');
  assert.equal(r.ok, true);
  assert.deepEqual(calls, ['pm2 stop 7', 'pm2 save']);
  assert.ok(fs.existsSync(path.join(app, 'node_modules')));
});
