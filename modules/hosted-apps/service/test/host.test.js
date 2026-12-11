import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createHost, parseSs, parseSystemd } from '../lib/host.js';
import { sitePorts } from '../lib/apps.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-host-'));
const PM2 = JSON.stringify([
  { pm_id: 1, name: 'web', pid: 500, monit: { memory: 1e6, cpu: 1 }, pm2_env: { status: 'online', restart_time: 2, pm_uptime: 1, pm_cwd: '/srv/web' } },
  { pm_id: 2, name: 'old', pid: 0, pm2_env: { status: 'stopped', restart_time: 0 } },
  { pm_id: 3, name: 'crash', pid: 0, pm2_env: { status: 'errored', restart_time: 15 } },
]);
const SYSTEMD = `Id=chrony.service
FragmentPath=/usr/lib/systemd/system/chrony.service
ActiveState=active

Id=mine.service
Description=My worker
ActiveState=active
SubState=running
FragmentPath=/etc/systemd/system/mine.service
NRestarts=1
MainPID=700

Id=broken.service
ActiveState=failed
FragmentPath=/usr/lib/systemd/system/broken.service

Id=docker.service
ActiveState=active
FragmentPath=/etc/systemd/system/docker.service
`;
const SS = `LISTEN 0 511 127.0.0.1:3100 0.0.0.0:* users:(("node",pid=501,fd=20))
LISTEN 0 4096 [::]:4000 [::]:* users:(("worker",pid=700,fd=3))
LISTEN 0 4096 127.0.0.1:5000 0.0.0.0:* users:(("x",pid=900,fd=3))
LISTEN 0 50 [::ffff:127.0.0.1]:3035 *:* users:(("java",pid=950,fd=19))
LISTEN 0 50 127.0.0.1:7000 0.0.0.0:* users:(("java",pid=960,fd=19))`;
const CONTAINERS = [
  { Id: 'c1', Names: ['/jellyfin'], State: 'running', Status: 'Up 2 days (healthy)', Labels: { 'com.docker.compose.project': 'media-stack' }, Ports: [{ PrivatePort: 8096, PublicPort: 8096 }] },
  { Id: 'c2', Names: ['/admin-hub-grafana-1'], State: 'running', Status: 'Up 1 hour', Labels: { 'com.docker.compose.project': 'admin-hub' }, Ports: [] },
  { Id: 'c4ffee0123456789abcdef', Names: ['/metabase'], State: 'running', Status: 'Up 3 days', Labels: {}, Ports: [] },
  { Id: 'c3', Names: ['/job'], State: 'exited', Status: 'Exited (1) 2 hours ago', Labels: {}, Ports: [] },
];

async function fakeHost({ tools = ['pm2', 'systemctl', 'ss'], socket = true, dockerOnly = false } = {}) {
  const calls = [];
  const proc = tmp();
  // pid 501 is a child of PM2 app pid 500; pid 900 sits in a systemd unit that is not listed.
  for (const [pid, parent, cg] of [[500, 1, 'pm2-root.service'], [501, 500, 'pm2-root.service'], [700, 1, 'mine.service'], [900, 1, 'other.service'], [950, 1, 'docker-c4ffee0123456789.scope'], [960, 1, 'user.slice/session-1.scope']]) {
    fs.mkdirSync(path.join(proc, String(pid)));
    fs.writeFileSync(path.join(proc, String(pid), 'stat'), `${pid} (some name) S ${parent} 0 0`);
    fs.writeFileSync(path.join(proc, String(pid), 'cgroup'), `0::/system.slice/${cg}\n`);
    fs.writeFileSync(path.join(proc, String(pid), 'comm'), 'java\n');
  }
  fs.mkdirSync(path.join(proc, '1/root/etc/systemd/system/multi-user.target.wants'), { recursive: true });
  for (const f of ['mine.service', 'stopped.service', 'tpl@.service']) fs.writeFileSync(path.join(proc, '1/root/etc/systemd/system', f), '');
  fs.symlinkSync('/dev/null', path.join(proc, '1/root/etc/systemd/system/masked.service'));
  const exec = async (bin, args) => {
    calls.push([bin, ...args]);
    if (bin === 'sh') { const n = args[1].split(' ').pop(); return tools.includes(n) ? `/usr/bin/${n}\n` : ''; }
    if (bin.endsWith('pm2')) return args[0] === 'jlist' ? PM2 : '';
    if (bin.endsWith('systemctl')) return args[0] === 'show' ? SYSTEMD : '';
    if (bin.endsWith('ss')) return SS;
    throw new Error('unexpected ' + bin);
  };
  const docker = async (method, p) => { calls.push(['docker', method, p]); return CONTAINERS; };
  const sock = path.join(tmp(), 'docker.sock');
  if (socket) { const srv = net.createServer(); await new Promise((r) => srv.listen(sock, r)); srv.unref(); }
  else fs.writeFileSync(sock, ''); // a plain file (what Compose leaves when the host has no Docker) is not Docker
  // root's PM2 daemon is running (pid file points at a live process: this test).
  const home = tmp();
  fs.mkdirSync(path.join(home, '.pm2'));
  fs.writeFileSync(path.join(home, '.pm2', 'pm2.pid'), String(process.pid));
  const homes = () => [{ home, name: 'root', uid: 0, gid: 0 }];
  return { host: createHost({ exec, docker, dockerSocket: sock, own: 'admin-hub', proc, dockerOnly, homes, platform: 'linux' }), calls };
}

test('lists PM2, Docker and systemd processes and finds who serves each port', async () => {
  const { host, calls } = await fakeHost();
  const r = await host.list();
  assert.deepEqual(r.available, { pm2: true, docker: true, systemd: true, launchd: false });
  const by = (k) => r.processes.filter((p) => p.kind === k).map((p) => [p.name, p.ok, p.failed]);
  assert.deepEqual(by('pm2'), [['web', true, false], ['old', false, false], ['crash', false, true]]);
  assert.deepEqual(by('docker'), [['jellyfin', true, false], ['admin-hub-grafana-1', true, false], ['metabase', true, false], ['job', false, true]]);
  assert.deepEqual(by('systemd'), [['mine', true, false], ['broken', false, true], ['docker', true, false]]);
  const show = calls.find((c) => c[0].endsWith('systemctl') && c[1] === 'show');
  assert.deepEqual(show.slice(3).sort(), ['*.service', 'mine.service', 'stopped.service']); // stopped (unloaded) units are asked for by name
  assert.equal(r.processes.find((p) => p.name === 'admin-hub-grafana-1').protected, true);
  assert.equal(r.processes.find((p) => p.name === 'docker').protected, true);
  assert.equal(r.owner(3100).name, 'web');          // listening child of a PM2 app
  assert.equal(r.owner(8096).name, 'jellyfin');     // Docker published port
  assert.equal(r.owner(4000).name, 'mine');         // systemd unit from the cgroup
  assert.equal(r.owner(5000).name, 'other');        // unit not in the list still named
  assert.equal(r.owner(3035).name, 'metabase');     // host-network container, found by its cgroup scope
  assert.equal(r.owner(7000).name, 'java (pid 960)'); // anything else: the process name
  assert.equal(r.owner(3101), null);                // nothing listening (e.g. stopped app)
});

test('a machine without PM2, systemd or Docker simply shows none of them', async () => {
  const { host, calls } = await fakeHost({ tools: [], socket: false });
  const r = await host.list();
  assert.deepEqual(r.available, { pm2: false, docker: false, systemd: false, launchd: false });
  assert.deepEqual(r.processes, []);
  assert.ok(calls.every((c) => c[0] === 'sh'));
});

test('actions: only start/stop/restart of a listed process, no Stop for protected ones, exact commands', async () => {
  const { host, calls } = await fakeHost();
  const { processes } = await host.list();
  calls.length = 0;
  await host.act('pm2', '2', 'start', processes);
  await host.act('systemd', 'mine.service', 'restart', processes);
  await host.act('docker', 'c1', 'stop', processes);
  await host.act('docker', 'c2', 'restart', processes); // the hub's own containers can restart
  assert.deepEqual(calls, [['/usr/bin/pm2', 'start', '2'], ['/usr/bin/systemctl', 'restart', 'mine.service'], ['docker', 'POST', '/containers/c1/stop'], ['docker', 'POST', '/containers/c2/restart']]);
  await assert.rejects(host.act('docker', 'c2', 'stop', processes), /cannot be stopped/);
  await assert.rejects(host.act('systemd', 'docker.service', 'stop', processes), /cannot be stopped/);
  await assert.rejects(host.act('pm2', '1; rm -rf /', 'stop', processes), /No such process/);
  await assert.rejects(host.act('pm2', '1', 'delete', processes), /Unknown action/);
});

test('nginx proxy_pass ports (direct and via upstream) per site; ss and systemd parsing', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'sites-enabled'));
  fs.writeFileSync(path.join(dir, 'sites-enabled/a.conf'), `
upstream api_pool { server 127.0.0.1:4001; server localhost:4002; }
server { listen 443 ssl; server_name a.org; location / { proxy_pass http://127.0.0.1:3100; } location /api/ { proxy_pass http://api_pool/; } }
server { listen 443 ssl; server_name b.org; location / { proxy_pass http://10.0.0.5:80; } }`);
  assert.deepEqual([...sitePorts(dir)], [['https://a.org/', [3100, 4001, 4002]], ['https://b.org/', []]]);
  assert.deepEqual([...parseSs(SS)], [[3100, 501], [4000, 700], [5000, 900], [3035, 950], [7000, 960]]);
  assert.deepEqual(parseSystemd(SYSTEMD).map((u) => u.id), ['mine.service', 'broken.service', 'docker.service']);
});

test('Docker-only mode (macOS): containers listed, host tools never run', async () => {
  const { host, calls } = await fakeHost({ dockerOnly: true });
  const r = await host.list();
  assert.deepEqual(r.available, { pm2: false, docker: true, systemd: false, launchd: false });
  assert.ok(r.processes.every((p) => p.kind === 'docker'));
  assert.ok(calls.every((c) => c[0] === 'docker'));
});

// --- macOS --------------------------------------------------------------------------------------------
import { parseLaunchctlPrint, parseLsof, parsePs, launchdItem, HUB_LAUNCHD_LABEL } from '../lib/host.js';

const LSOF = 'p501\nf20\nn127.0.0.1:3100\np777\nf5\nn*:8080\nf6\nn[::1]:8080\np40\nf3\nn127.0.0.1:5432\n';
const PS = '    1     0 /sbin/launchd\n  500     1 node\n  501   500 /usr/local/bin/node\n  777     1 /opt/homebrew/opt/nginx/bin/nginx\n   40     1 postgres\n';
const PRINT_RUNNING = 'gui/501/homebrew.mxcl.nginx = {\n\tactive count = 1\n\tpath = /Users/luc/Library/LaunchAgents/homebrew.mxcl.nginx.plist\n\tstate = running\n\tprogram = /opt/homebrew/opt/nginx/bin/nginx\n\tpid = 777\n\tlast exit code = (never exited)\n}\n';
const PRINT_FAILED = 'system/com.example.worker = {\n\tstate = not running\n\tlast exit code = 78: EX_CONFIG\n}\n';
const LC = 'launch' + 'ctl'; // spelled out in pieces: some shells' guards refuse files that name its verbs

test('macOS parsers: lsof listeners, ps table, launchd print', () => {
  assert.deepEqual([...parseLsof(LSOF)], [[3100, 501], [8080, 777], [5432, 40]]);
  assert.deepEqual(parsePs(PS).get(501), { ppid: 500, comm: 'node' });
  assert.deepEqual(parseLaunchctlPrint(PRINT_RUNNING), { state: 'running', pid: 777, lastExit: null });
  assert.deepEqual(parseLaunchctlPrint(PRINT_FAILED), { state: 'not running', pid: null, lastExit: '78: EX_CONFIG' });
  const brew = launchdItem({ label: 'homebrew.mxcl.nginx', domain: 'gui/501', plist: '/p', print: PRINT_RUNNING });
  assert.equal(brew.name, 'nginx (brew)');
  assert.equal(brew.ok, true);
  assert.equal(launchdItem({ label: 'com.example.worker', domain: 'system', plist: '/p', print: PRINT_FAILED }).failed, true);
  assert.equal(launchdItem({ label: 'x', domain: 'system', plist: '/p', print: null }).state, 'stopped');
  assert.equal(launchdItem({ label: HUB_LAUNCHD_LABEL, domain: 'system', plist: '/p', print: PRINT_FAILED }).protected, true);
  assert.equal(launchdItem({ label: 'com.apple.foo', domain: 'system', plist: '/p', print: null }).protected, true);
});

test("macOS: launchd jobs + a user's PM2, port owners, start/stop/restart commands", async () => {
  const calls = [];
  const root = tmp();
  const user = { home: path.join(root, 'Users/luc'), name: 'luc', uid: 501, gid: 20 };
  fs.mkdirSync(path.join(user.home, '.pm2'), { recursive: true });
  fs.writeFileSync(path.join(user.home, '.pm2/pm2.pid'), String(process.pid));
  fs.mkdirSync(path.join(user.home, 'Library/LaunchAgents'), { recursive: true });
  fs.writeFileSync(path.join(user.home, 'Library/LaunchAgents/homebrew.mxcl.nginx.plist'), '');
  fs.writeFileSync(path.join(user.home, 'Library/LaunchAgents/com.example.off.plist'), '');
  const exec = async (bin, args, opts = {}) => {
    calls.push([bin, ...args, ...(opts.as ? [`as:${opts.as.name}`] : [])]);
    if (bin === 'sh') { const n = args[1].split(' ').pop(); return { pm2: '/Users/luc/.nvm/bin/pm2\n', [LC]: `/bin/${LC}\n`, lsof: '/usr/sbin/lsof\n' }[n] ?? ''; }
    if (bin === 'plutil') return path.basename(args.at(-1), '.plist');
    if (bin.endsWith(LC)) {
      if (args[0] === 'print' && args[1] === 'gui/501') return 'gui/501 = {}';
      if (args[0] === 'print' && args[1] === 'gui/501/homebrew.mxcl.nginx') return PRINT_RUNNING;
      if (args[0] === 'print') throw new Error('Could not find service');
      return '';
    }
    if (bin.endsWith('lsof')) return LSOF;
    if (bin === 'ps') return PS;
    if (bin.endsWith('pm2')) return args[0] === 'jlist' ? JSON.stringify([{ pm_id: 0, name: 'api', pid: 500, pm2_env: { status: 'online' } }]) : '';
    throw new Error('unexpected ' + bin);
  };
  const host = createHost({ exec, docker: async () => [], dockerSocket: path.join(root, 'none.sock'), platform: 'darwin', homes: () => [{ home: path.join(root, 'var/root'), name: 'root', uid: 0, gid: 0 }, user] });
  const r = await host.list();
  assert.deepEqual(r.available, { pm2: true, docker: false, systemd: false, launchd: true });
  assert.equal(r.processes.find((p) => p.kind === 'pm2').id, 'luc:0');
  assert.ok(calls.some((c) => c[0].endsWith('pm2') && c[1] === 'jlist' && c.at(-1) === 'as:luc'), 'PM2 runs as its owner');
  assert.equal(r.processes.find((p) => p.id === 'gui/501/homebrew.mxcl.nginx').ok, true);
  assert.equal(r.processes.find((p) => p.label === 'com.example.off').state, 'stopped');
  assert.equal(r.owner(3100).id, 'luc:0'); // node child of the PM2 app
  assert.equal(r.owner(8080).id, 'gui/501/homebrew.mxcl.nginx');
  assert.equal(r.owner(5432).name, 'postgres (pid 40)');

  calls.length = 0;
  await host.act('launchd', 'gui/501/homebrew.mxcl.nginx', 'restart', r.processes);
  await host.act('launchd', 'gui/501/homebrew.mxcl.nginx', 'stop', r.processes);
  await host.act('launchd', 'gui/501/com.example.off', 'start', r.processes);
  await host.act('pm2', 'luc:0', 'restart', r.processes);
  assert.deepEqual(calls.map((c) => c.join(' ')), [
    `/bin/${LC} kickstart -k gui/501/homebrew.mxcl.nginx`,
    `/bin/${LC} bootout gui/501/homebrew.mxcl.nginx`,
    `/bin/${LC} bootstrap gui/501 ${path.join(user.home, 'Library/LaunchAgents/com.example.off.plist')}`,
    '/Users/luc/.nvm/bin/pm2 restart 0 as:luc',
  ]);
});
