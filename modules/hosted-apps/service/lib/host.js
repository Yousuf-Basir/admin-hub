// Host processes: PM2, Docker, systemd (Linux) and launchd (macOS), found at run time (a machine may have none of them).
// Runs as root, directly on the machine (started by hubd). Programs get argument lists, never a shell with input.
// Docker uses its API socket (Docker Engine, Docker Desktop or Colima).
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const STD_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/homebrew/bin:/opt/homebrew/sbin';
// The hub's own service: never stopped from its own page.
export const HUB_SYSTEMD_UNIT = 'admin-hub.service';
export const HUB_LAUNCHD_LABEL = 'com.admin-hub.hubd';

// Run a program on this machine; `as` runs it as another account ({ uid, gid, home }), e.g. that user's PM2.
export function hostExec(bin, args, { pathDirs = STD_PATH, timeout = 30000, as = null, env = {} } = {}) {
  const home = as?.home ?? os.userInfo().homedir;
  return new Promise((resolve, reject) => {
    execFile(bin, args, {
      env: { PATH: pathDirs, HOME: home, LANG: 'C.UTF-8', ...env }, timeout, maxBuffer: 32 << 20,
      ...(as && process.getuid?.() === 0 ? { uid: as.uid, gid: as.gid } : {}),
    }, (err, stdout, stderr) => (err ? reject(Object.assign(new Error((stderr || err.message).trim().split('\n').pop()), { status: 502, code: err.code })) : resolve(stdout)));
  });
}

// Where a tool lives (login shell, so nvm/bun/brew PATHs count); null if missing.
async function which(exec, name, opts) {
  try { return (await exec('sh', ['-lc', `command -v ${name}`], opts)).trim().split('\n')[0] || null; } catch { return null; }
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
    req.on('error', (e) => reject(e.code === 'ECONNREFUSED' ? Object.assign(new Error('Docker is not running (its socket does not answer)'), { status: 502 }) : e));
    req.end();
  });
}

const isSocket = (p) => { try { return fs.statSync(p).isSocket(); } catch { return false; } };
// Docker Engine / Docker Desktop's /var/run/docker.sock, else a user's Docker Desktop or Colima socket.
export function findDockerSocket(homes = userHomes()) {
  const candidates = ['/var/run/docker.sock', ...homes.flatMap((h) => [`${h.home}/.docker/run/docker.sock`, `${h.home}/.colima/default/docker.sock`])];
  return candidates.find(isSocket) ?? '/var/run/docker.sock';
}

// Accounts with a home folder (root + people), for per-user PM2 daemons, LaunchAgents and Docker sockets.
export function userHomes({ platform = process.platform, root = platform === 'darwin' ? '/var/root' : '/root', base = platform === 'darwin' ? '/Users' : '/home' } = {}) {
  const out = [];
  const add = (home, name) => { try { const s = fs.statSync(home); if (s.isDirectory()) out.push({ home, name, uid: s.uid, gid: s.gid }); } catch { /* missing */ } };
  add(root, 'root');
  let names = [];
  try { names = fs.readdirSync(base).filter((n) => !n.startsWith('.') && n !== 'Shared'); } catch { /* none */ }
  for (const n of names.sort()) add(path.join(base, n), n);
  return out.map((h) => (h.name === 'root' ? { ...h, uid: 0, gid: 0 } : h));
}

// PM2 daemons that are running now (never starts one: `pm2 jlist` would).
export function pm2Daemons(homes) {
  return homes.filter((h) => {
    try { process.kill(Number(fs.readFileSync(path.join(h.home, '.pm2', 'pm2.pid'), 'utf8')), 0); return true; } catch (e) { return e.code === 'EPERM'; }
  });
}

export function parsePm2(json, user = 'root') {
  return JSON.parse(json).map((p) => {
    const e = p.pm2_env ?? {};
    return {
      kind: 'pm2', id: user === 'root' ? String(p.pm_id) : `${user}:${p.pm_id}`, pmId: String(p.pm_id), user, name: p.name,
      state: e.status, ok: e.status === 'online', failed: e.status === 'errored',
      restarts: e.restart_time ?? 0, since: e.status === 'online' ? e.pm_uptime : null,
      memory: p.monit?.memory ?? null, cpu: p.monit?.cpu ?? null, pid: p.pid || null, detail: [user !== 'root' && `user ${user}`, e.pm_cwd].filter(Boolean).join(' · '),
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
      protected: Boolean(own && project === own),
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
      // stopping these locks you out, or stops this page
      protected: /^(docker|containerd|ssh|sshd|systemd-.*)\.service$/.test(u.Id) || u.Id === HUB_SYSTEMD_UNIT,
    });
  }
  return out;
}

// `launchctl print <domain>/<label>` → state, pid, last exit code.
export function parseLaunchctlPrint(text) {
  const get = (k) => new RegExp(`^\\s*${k} = (.*)$`, 'm').exec(text)?.[1]?.trim();
  const pid = Number(get('pid')) || null;
  const exit = get('last exit code');
  return { state: get('state') ?? (pid ? 'running' : 'waiting'), pid, lastExit: exit === undefined || exit === '(never exited)' ? null : exit };
}

// launchd jobs from plist files the owner (or Homebrew) added: /Library/LaunchDaemons and each user's LaunchAgents.
export function launchdItem({ label, domain, plist, print }) {
  const loaded = print !== null;
  const s = loaded ? parseLaunchctlPrint(print) : { state: 'not loaded', pid: null, lastExit: null };
  const running = s.state === 'running';
  const brew = /^homebrew\.mxcl\.(.+)$/.exec(label)?.[1];
  const failed = loaded && !running && s.lastExit !== null && !/^0\b/.test(s.lastExit);
  return {
    kind: 'launchd', id: `${domain}/${label}`, name: brew ? `${brew} (brew)` : label, label, domain, plist,
    state: loaded ? s.state : 'stopped', ok: running, failed, restarts: null, since: null, memory: null, cpu: null, pid: s.pid,
    detail: [domain === 'system' ? 'system' : `user ${domain}`, failed && `last exit ${s.lastExit}`].filter(Boolean).join(' · '),
    protected: label.startsWith('com.apple.') || label === HUB_LAUNCHD_LABEL,
  };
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

// `lsof -nP -iTCP -sTCP:LISTEN -Fpn` (macOS) → port → listening pid.
export function parseLsof(text) {
  const ports = new Map();
  let pid = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n')) { const port = Number(/:(\d+)$/.exec(line)?.[1]); if (port && pid && !ports.has(port)) ports.set(port, pid); }
  }
  return ports;
}

// `ps -axo pid=,ppid=,comm=` → pid → { ppid, comm }.
export function parsePs(text) {
  const out = new Map();
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) out.set(Number(m[1]), { ppid: Number(m[2]), comm: path.basename(m[3].trim()) });
  }
  return out;
}

// Process facts: /proc on Linux, a `ps` table on macOS.
export function procInfo({ proc = '/proc', table = null } = {}) {
  if (table) return { ppid: (pid) => table.get(pid)?.ppid ?? 0, cgroup: () => '', comm: (pid) => table.get(pid)?.comm ?? null };
  return {
    ppid: (pid) => { try { return Number(fs.readFileSync(`${proc}/${pid}/stat`, 'utf8').replace(/^.*\)\s+\S+\s+/, '').split(' ')[0]); } catch { return 0; } },
    cgroup: (pid) => { try { return fs.readFileSync(`${proc}/${pid}/cgroup`, 'utf8'); } catch { return ''; } },
    comm: (pid) => { try { return fs.readFileSync(`${proc}/${pid}/comm`, 'utf8').trim(); } catch { return null; } },
  };
}

// Which process serves a local port: Docker published port, else the listening pid's PM2 app / systemd unit / launchd
// job (that pid or a parent), else (Linux) its cgroup, else the bare process.
export function ownerOfPort(port, { processes, listeners, proc = '/proc', info = procInfo({ proc }) }) {
  const docker = processes.find((p) => p.kind === 'docker' && p.ports?.includes(port));
  if (docker) return docker;
  const pid = listeners.get(port);
  if (!pid) return null;
  const pm2 = new Map(processes.filter((p) => p.kind === 'pm2' && p.pid).map((p) => [p.pid, p]));
  const svc = new Map(processes.filter((p) => (p.kind === 'launchd' || p.kind === 'systemd') && p.pid).map((p) => [p.pid, p]));
  for (let p = pid, i = 0; p > 1 && i < 20; p = info.ppid(p), i++) if (pm2.has(p)) return pm2.get(p);
  for (let p = pid, i = 0; p > 1 && i < 20; p = info.ppid(p), i++) if (svc.has(p) && svc.get(p).kind === 'launchd') return svc.get(p);
  const cg = info.cgroup(pid);
  const container = /docker-([0-9a-f]{12,})\.scope/.exec(cg)?.[1]; // e.g. host-network containers
  if (container) { const c = processes.find((p) => p.kind === 'docker' && p.id.startsWith(container)); if (c) return c; }
  const unit = /\/([^/]+\.service)$/m.exec(cg)?.[1];
  const known = processes.find((p) => p.kind === 'systemd' && p.id === unit);
  if (known) return known;
  if (unit) return { kind: 'systemd', id: unit, name: unit.replace(/\.service$/, ''), ok: true, state: 'active' };
  return { kind: 'process', id: String(pid), name: `${info.comm(pid) ?? 'pid'} (pid ${pid})`, ok: true, state: 'running' };
}

// Unit files the owner added (/etc/systemd/system); not aliases or templates.
function ownUnits(proc) {
  const dir = `${proc}/1/root/etc/systemd/system`;
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile() && /^[\w.-]+\.service$/.test(d.name)).map((d) => d.name); } catch { return []; }
}

const plists = (dir) => { try { return fs.readdirSync(dir).filter((f) => f.endsWith('.plist')).map((f) => path.join(dir, f)); } catch { return []; } };

// dockerOnly: list containers only (HOST_CONTROL=docker).
export function createHost({
  exec = hostExec, docker = dockerApi, dockerSocket = null, own = '', proc = '/proc', dockerOnly = false,
  platform = process.platform, homes = () => userHomes({ platform }),
} = {}) {
  const mac = platform === 'darwin';
  let tools = { checkedAt: 0 };
  async function detect() {
    if (Date.now() - tools.checkedAt < 10 * 60000) return tools;
    const hs = homes();
    const socket = dockerSocket ?? findDockerSocket(hs);
    // One PM2 per account that runs a daemon; PM2's `env node` needs the node next to it on PATH.
    const daemons = dockerOnly ? [] : (await Promise.all(pm2Daemons(hs).map(async (h) => {
      const as = h.uid === 0 ? null : h;
      const bin = await which(exec, 'pm2', { as });
      return bin ? { ...h, bin, as, pathDirs: `${path.dirname(bin)}:${STD_PATH}` } : null;
    }))).filter(Boolean);
    const [systemctl, ss, launchctl, lsof] = dockerOnly ? [null, null, null, null]
      : mac ? [null, null, await which(exec, 'launchctl'), await which(exec, 'lsof')]
        : [await which(exec, 'systemctl'), await which(exec, 'ss'), null, null];
    return (tools = { daemons, systemctl, ss, launchctl, lsof, socket, docker: isSocket(socket), homes: hs, checkedAt: Date.now() });
  }
  const daemonOf = (t, user) => t.daemons.find((d) => d.name === user) ?? null;
  const pm2Run = (d, args) => exec(d.bin, args, { pathDirs: d.pathDirs, as: d.as, env: { PM2_HOME: path.join(d.home, '.pm2') } });

  // launchd domains: system daemons, and each user's agents (gui/<uid> when logged in, else user/<uid>).
  async function launchdJobs(t) {
    const jobs = plists('/Library/LaunchDaemons').map((plist) => ({ plist, domain: 'system' }));
    for (const h of t.homes.filter((x) => x.uid !== 0)) {
      const files = plists(path.join(h.home, 'Library/LaunchAgents'));
      if (!files.length) continue;
      const gui = await exec(t.launchctl, ['print', `gui/${h.uid}`]).then(() => true, () => false);
      for (const plist of files) jobs.push({ plist, domain: `${gui ? 'gui' : 'user'}/${h.uid}` });
    }
    return Promise.all(jobs.map(async (j) => {
      const label = (await exec('plutil', ['-extract', 'Label', 'raw', '-o', '-', j.plist]).catch(() => path.basename(j.plist, '.plist'))).trim();
      const print = await exec(t.launchctl, ['print', `${j.domain}/${label}`]).catch(() => null);
      return launchdItem({ label, domain: j.domain, plist: j.plist, print });
    }));
  }

  async function list() {
    const t = await detect();
    const errors = {};
    const part = (name, fn) => fn().catch((e) => { errors[name] = e.message; return []; });
    const [pm2, dock, sysd, launchd, listeners, table] = await Promise.all([
      part('pm2', async () => (await Promise.all(t.daemons.map(async (d) => parsePm2(await pm2Run(d, ['jlist']), d.name)))).flat()),
      t.docker ? part('docker', async () => parseDocker(await docker('GET', '/containers/json?all=1', { socket: t.socket }), own)) : [],
      // '*.service' only matches loaded units; a stopped custom service gets unloaded, so name those files too.
      t.systemctl ? part('systemd', async () => parseSystemd(await exec(t.systemctl, ['show', '--property=Id,Description,ActiveState,SubState,FragmentPath,NRestarts,MainPID', '*.service', ...ownUnits(proc)]))) : [],
      t.launchctl ? part('launchd', () => launchdJobs(t)) : [],
      t.ss ? exec(t.ss, ['-ltnpH']).then(parseSs, () => new Map())
        : t.lsof ? exec(t.lsof, ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn']).then(parseLsof, () => new Map()) : new Map(),
      mac ? exec('ps', ['-axo', 'pid=,ppid=,comm=']).then(parsePs, () => new Map()) : null,
    ]);
    const processes = [...pm2, ...dock, ...sysd, ...launchd];
    const info = procInfo({ proc, table });
    return {
      available: { pm2: t.daemons.length > 0, docker: t.docker, systemd: Boolean(t.systemctl), launchd: Boolean(t.launchctl) },
      errors, processes, owner: (port) => ownerOfPort(port, { processes, listeners, info }),
    };
  }

  // Only start/stop/restart of a process that exists right now; ids come from the current list.
  async function act(kind, id, action, current) {
    if (!['start', 'stop', 'restart'].includes(action)) throw Object.assign(new Error('Unknown action'), { status: 400 });
    const p = current.find((x) => x.kind === kind && x.id === id);
    if (!p) throw Object.assign(new Error('No such process (refresh the page)'), { status: 404 });
    if (p.protected && action === 'stop') throw Object.assign(new Error(`${p.name} cannot be stopped from here`), { status: 403 });
    const t = await detect();
    if (kind === 'pm2') {
      const d = daemonOf(t, p.user ?? 'root');
      if (!d) throw Object.assign(new Error('That PM2 is no longer running'), { status: 502 });
      await pm2Run(d, [action, p.pmId ?? p.id]);
    } else if (kind === 'systemd') await exec(t.systemctl, [action, p.id]);
    else if (kind === 'launchd') {
      const target = `${p.domain}/${p.label}`;
      const loaded = p.state !== 'stopped';
      // stop = unload (a KeepAlive job would come straight back if only killed); start/restart load it first if needed.
      if (action === 'stop') await exec(t.launchctl, ['bootout', target]);
      else if (!loaded) await exec(t.launchctl, ['bootstrap', p.domain, p.plist]);
      else await exec(t.launchctl, ['kickstart', ...(action === 'restart' ? ['-k'] : []), target]);
    } else await docker('POST', `/containers/${encodeURIComponent(p.id)}/${action}`, { socket: t.socket, timeout: 90000 });
    return p;
  }
  // Fixed PM2 commands for project actions (stop/delete/save), on root's PM2 (else the first one running).
  async function pm2(args, user = 'root') {
    const t = await detect();
    const d = daemonOf(t, user) ?? t.daemons[0];
    if (!d) throw Object.assign(new Error('PM2 is not running'), { status: 502 });
    return pm2Run(d, args);
  }
  return { list, act, pm2, platform };
}
