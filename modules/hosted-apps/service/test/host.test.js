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
  return { host: createHost({ exec, docker, dockerSocket: sock, own: 'admin-hub', proc, dockerOnly }), calls };
}

test('lists PM2, Docker and systemd processes and finds who serves each port', async () => {
  const { host, calls } = await fakeHost();
  const r = await host.list();
  assert.deepEqual(r.available, { pm2: true, docker: true, systemd: true });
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
  assert.deepEqual(r.available, { pm2: false, docker: false, systemd: false });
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
  assert.deepEqual(r.available, { pm2: false, docker: true, systemd: false });
  assert.ok(r.processes.every((p) => p.kind === 'docker'));
  assert.ok(calls.every((c) => c[0] === 'docker'));
});
