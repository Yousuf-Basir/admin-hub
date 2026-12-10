// Host processes: PM2, Docker and systemd, found at run time (a machine may have none of them).
// PM2, systemctl and ss run on the host through nsenter (container has pid: host + privileged);
// Docker uses its API socket, which also works with Docker Desktop on a Mac.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';

const STD_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

// Run a program on the host (PID 1's namespaces). Arguments are passed as a list, never through a shell.
export function hostExec(bin, args, { pathDirs = STD_PATH, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('nsenter', ['-t', '1', '-m', '-u', '-i', '-n', '-p', '--', bin, ...args],
      { env: { PATH: pathDirs, HOME: '/root', LANG: 'C.UTF-8' }, timeout, maxBuffer: 32 << 20 },
      (err, stdout, stderr) => (err ? reject(Object.assign(new Error((stderr || err.message).trim().split('\n').pop()), { status: 502 })) : resolve(stdout)));
  });
}

// Where a tool lives on the host (login shell, so nvm/bun/etc. PATHs count); null if missing.
async function which(exec, name) {
  try { return (await exec('sh', ['-lc', `command -v ${name}`])).trim().split('\n')[0] || null; } catch { return null; }
}

export function dockerApi(method, p, { socket = '/var/run/docker.sock', timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socket, path: p, method, timeout }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        if (res.statusCode >= 400) return reject(Object.assign(new Error(`Docker: ${(() => { try { return JSON.parse(body).message; } catch { return body || res.statusCode; } })()}`), { status: 502 }));
        try { resolve(body ? JSON.parse(body) : null); } catch { resolve(body); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Docker API timed out')));
    req.on('error', reject);
    req.end();
  });
}

export function parsePm2(json) {
  return JSON.parse(json).map((p) => {
    const e = p.pm2_env ?? {};
    return {
      kind: 'pm2', id: String(p.pm_id), name: p.name, state: e.status, ok: e.status === 'online', failed: e.status === 'errored',
      restarts: e.restart_time ?? 0, since: e.status === 'online' ? e.pm_uptime : null,
      memory: p.monit?.memory ?? null, cpu: p.monit?.cpu ?? null, pid: p.pid || null, detail: e.pm_cwd ?? '',
    };
  });
}

export function parseDocker(list, own) {
  return list.map((c) => {
    const name = (c.Names?.[0] ?? c.Id).replace(/^\//, '');
    const project = c.Labels?.['com.docker.compose.project'] ?? '';
    const exitCode = Number(/^Exited \((\d+)\)/.exec(c.Status ?? '')?.[1] ?? 0);
    return {
      kind: 'docker', id: c.Id, name, state: c.State, ok: c.State === 'running' && !/unhealthy/.test(c.Status),
      failed: c.State === 'restarting' || /unhealthy/.test(c.Status) || (c.State === 'exited' && exitCode !== 0),
      restarts: null, since: null, memory: null, cpu: null, detail: [project && `compose ${project}`, c.Status].filter(Boolean).join(' · '),
      ports: (c.Ports ?? []).filter((p) => p.PublicPort).map((p) => p.PublicPort),
      protected: Boolean(own && project === own), // the hub itself: no Stop from its own page
    };
  });
}

// Services the owner added (unit file under /etc/systemd/system) plus any failed service.
export function parseSystemd(text) {
  const out = [], seen = new Set();
  for (const block of text.split(/\n\s*\n/)) {
    const u = Object.fromEntries(block.split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    if (!u.Id || seen.has(u.Id)) continue;
    seen.add(u.Id);
    if (!(u.FragmentPath ?? '').startsWith('/etc/systemd/system/') && u.ActiveState !== 'failed') continue;
    out.push({
      kind: 'systemd', id: u.Id, name: u.Id.replace(/\.service$/, ''), state: `${u.ActiveState}${u.SubState ? ` (${u.SubState})` : ''}`,
      ok: u.ActiveState === 'active', failed: u.ActiveState === 'failed', restarts: Number(u.NRestarts ?? 0),
      since: null, memory: null, cpu: null, pid: Number(u.MainPID) || null, detail: u.Description ?? '',
      protected: /^(docker|containerd|ssh|sshd|systemd-.*)\.service$/.test(u.Id), // stopping these locks you out
    });
  }
  return out;
}

// `ss -ltnpH` → port → listening pid.
export function parseSs(text) {
  const ports = new Map();
  for (const line of text.split('\n')) {
    const cols = line.trim().split(/\s+/);
    const port = Number(/:(\d+)$/.exec(cols[3] ?? '')?.[1]);
    const pid = Number(/pid=(\d+)/.exec(line)?.[1]);
    if (port && pid && !ports.has(port)) ports.set(port, pid);
  }
  return ports;
}

const ppid = (pid, proc) => { try { return Number(fs.readFileSync(`${proc}/${pid}/stat`, 'utf8').replace(/^.*\)\s+\S+\s+/, '').split(' ')[0]); } catch { return 0; } };
const cgroup = (pid, proc) => { try { return fs.readFileSync(`${proc}/${pid}/cgroup`, 'utf8'); } catch { return ''; } };
const comm = (pid, proc) => { try { return fs.readFileSync(`${proc}/${pid}/comm`, 'utf8').trim(); } catch { return null; } };

// Which process serves a local port: Docker published port, else the listening pid's PM2 app
// (pid or a parent), else its systemd unit.
export function ownerOfPort(port, { processes, listeners, proc = '/proc' }) {
  const docker = processes.find((p) => p.kind === 'docker' && p.ports?.includes(port));
  if (docker) return docker;
  const pid = listeners.get(port);
  if (!pid) return null;
  const pm2 = new Map(processes.filter((p) => p.kind === 'pm2' && p.pid).map((p) => [p.pid, p]));
  for (let p = pid, i = 0; p > 1 && i < 20; p = ppid(p, proc), i++) if (pm2.has(p)) return pm2.get(p);
  const cg = cgroup(pid, proc);
  const container = /docker-([0-9a-f]{12,})\.scope/.exec(cg)?.[1]; // e.g. host-network containers
  if (container) { const c = processes.find((p) => p.kind === 'docker' && p.id.startsWith(container)); if (c) return c; }
  const unit = /\/([^/]+\.service)$/m.exec(cg)?.[1];
  const known = processes.find((p) => p.kind === 'systemd' && p.id === unit);
  if (known) return known;
  if (unit) return { kind: 'systemd', id: unit, name: unit.replace(/\.service$/, ''), ok: true, state: 'active' };
  return { kind: 'process', id: String(pid), name: `${comm(pid, proc) ?? 'pid'} (pid ${pid})`, ok: true, state: 'running' };
}

// Unit files the owner added (/etc/systemd/system, seen through PID 1's root); not aliases or templates.
function ownUnits(proc) {
  const dir = `${proc}/1/root/etc/systemd/system`;
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile() && /^[\w.-]+\.service$/.test(d.name)).map((d) => d.name); } catch { return []; }
}

// dockerOnly: macOS (Docker runs in a Linux VM whose systemd/PM2 are not the Mac's), so list containers only.
export function createHost({ exec = hostExec, docker = dockerApi, dockerSocket = '/var/run/docker.sock', own = '', proc = '/proc', dockerOnly = false } = {}) {
  let tools = { checkedAt: 0 };
  async function detect() {
    if (Date.now() - tools.checkedAt < 10 * 60000) return tools;
    const [pm2, systemctl, ss] = dockerOnly ? [null, null, null] : await Promise.all(['pm2', 'systemctl', 'ss'].map((n) => which(exec, n)));
    return (tools = { pm2, systemctl, ss, docker: (() => { try { return fs.statSync(dockerSocket).isSocket(); } catch { return false; } })(), checkedAt: Date.now() });
  }
  const pm2Path = (t) => `${path.dirname(t.pm2)}:${STD_PATH}`; // PM2's `env node` finds the node next to it

  async function list() {
    const t = await detect();
    const errors = {};
    const part = (name, fn) => fn().catch((e) => { errors[name] = e.message; return []; });
    const [pm2, dock, sysd, listeners] = await Promise.all([
      t.pm2 ? part('pm2', async () => parsePm2(await exec(t.pm2, ['jlist'], { pathDirs: pm2Path(t) }))) : [],
      t.docker ? part('docker', async () => parseDocker(await docker('GET', '/containers/json?all=1'), own)) : [],
      // '*.service' only matches loaded units; a stopped custom service gets unloaded, so name those files too.
      t.systemctl ? part('systemd', async () => parseSystemd(await exec(t.systemctl, ['show', '--property=Id,Description,ActiveState,SubState,FragmentPath,NRestarts,MainPID', '*.service', ...ownUnits(proc)]))) : [],
      t.ss ? exec(t.ss, ['-ltnpH']).then(parseSs, () => new Map()) : new Map(),
    ]);
    const processes = [...pm2, ...dock, ...sysd];
    return { available: { pm2: Boolean(t.pm2), docker: t.docker, systemd: Boolean(t.systemctl) }, errors, processes, owner: (port) => ownerOfPort(port, { processes, listeners, proc }) };
  }

  // Only start/stop/restart of a process that exists right now; ids come from the current list.
  async function act(kind, id, action, current) {
    if (!['start', 'stop', 'restart'].includes(action)) throw Object.assign(new Error('Unknown action'), { status: 400 });
    const p = current.find((x) => x.kind === kind && x.id === id);
    if (!p) throw Object.assign(new Error('No such process (refresh the page)'), { status: 404 });
    if (p.protected && action === 'stop') throw Object.assign(new Error(`${p.name} cannot be stopped from here`), { status: 403 });
    const t = await detect();
    if (kind === 'pm2') await exec(t.pm2, [action, p.id], { pathDirs: pm2Path(t) });
    else if (kind === 'systemd') await exec(t.systemctl, [action, p.id]);
    else await docker('POST', `/containers/${encodeURIComponent(p.id)}/${action}`, { timeout: 90000 });
    return p;
  }
  // Fixed PM2 commands for project actions (stop/delete/save), with PM2's own node on PATH.
  async function pm2(args) {
    const t = await detect();
    if (!t.pm2) throw Object.assign(new Error('PM2 is not installed'), { status: 502 });
    return exec(t.pm2, args, { pathDirs: pm2Path(t) });
  }
  return { list, act, pm2 };
}
