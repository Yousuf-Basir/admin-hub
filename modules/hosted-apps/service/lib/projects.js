// Projects: code folders under the project roots, with what runs them (PM2, systemd, Docker, other
// processes), the nginx sites in front of them, sizes and git state. Actions:
//   stop   – stop every process (PM2 stop, systemd disable --now / launchd unload, docker stop, SIGTERM others); code untouched
//   clean  – stop, then delete installed dependencies and build output (node_modules, .venv, .next, …)
//   delete – archive what exists only here, remove processes, chosen nginx sites, then the folder itself
// Host programs run directly as root with argument lists, no shell with input; deletes go through remove().
// Linux and macOS (lib/portable.js covers GNU-only tools and /proc; launchd jobs on macOS).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { duSizes, isMac, processes, realpathOrNull, removeOneFilesystem } from './portable.js';

const STD_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/homebrew/sbin:/opt/homebrew/bin';
// Folders that installs and builds recreate. "keep only code" deletes these.
export const DEPS = ['node_modules', '.venv', 'venv', '.next', '.nuxt', '.turbo', '.svelte-kit', '.parcel-cache', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache'];
const MARKERS = ['package.json', 'pyproject.toml', 'requirements.txt', 'compose.yaml', 'docker-compose.yml', 'go.mod', 'Cargo.toml', 'Gemfile', 'composer.json'];
const ARCHIVE_LIMIT = 200 * 1048576;

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const inside = (p, dir) => p === dir || p.startsWith(dir + '/');
const under = (p, dir) => p.startsWith(dir + '/');

export function createRunner({ extraPath = '/root/.local/bin:/root/.bun/bin', home = isMac() ? '/var/root' : '/root' } = {}) {
  // Runs bin on the host. Returns { stdout, stderr, code }; throws only if allowFail is false and it fails.
  return function run(bin, args, { allowFail = false, input = null, timeout = 10 * 60000, out = null, pathDirs = null } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, { env: { PATH: `${pathDirs ? pathDirs + ':' : ''}${STD_PATH}:${extraPath}`, HOME: home, LANG: 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'pipe'] });
      const chunks = []; let stderr = '', size = 0;
      const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
      if (out) child.stdout.pipe(out); else child.stdout.on('data', (d) => { size += d.length; if (size < 64 << 20) chunks.push(d); });
      child.stderr.on('data', (d) => { if (stderr.length < 65536) stderr += d; });
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('close', (code) => {
        clearTimeout(timer);
        const finish = () => {
          const r = { stdout: Buffer.concat(chunks).toString('utf8'), stderr, code: code ?? 1 };
          if (r.code !== 0 && !allowFail) return reject(Object.assign(new Error((stderr.trim().split('\n').pop()) || `${bin} failed (${r.code})`), { status: 502 }));
          resolve(r);
        };
        if (out && !out.writableFinished) out.once('finish', finish); else finish();
      });
      child.stdin.on('error', () => {});
      child.stdin.end(input ?? undefined);
    });
  };
}

// nginx site files in sites-enabled/conf.d: hosts, local proxy ports and static roots of each.
export function nginxSites(dir) {
  const out = [];
  for (const sub of ['sites-enabled', 'conf.d']) {
    let names = [];
    try { names = fs.readdirSync(path.join(dir, sub)); } catch { continue; }
    for (const f of names) {
      if (sub === 'conf.d' && !f.endsWith('.conf')) continue;
      const file = path.join(dir, sub, f);
      let text, target = file;
      try { text = fs.readFileSync(file, 'utf8').replace(/#.*$/gm, ''); target = fs.realpathSync(file); } catch { continue; }
      const hosts = [...new Set([...text.matchAll(/\bserver_name\s+([^;]+);/g)].flatMap((m) => m[1].split(/\s+/)).map((h) => h.toLowerCase()).filter((h) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h)))];
      const ports = [...new Set([...text.matchAll(/\bproxy_pass\s+https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0):(\d+)/g)].map((m) => Number(m[1])))];
      const roots = [...new Set([...text.matchAll(/\b(?:root|alias)\s+([^;\s]+)\s*;/g)].map((m) => m[1].replace(/\/+$/, '')))];
      out.push({ file, target, name: f, hosts, ports, roots });
    }
  }
  return out;
}

export function createProjects({ run, docker, host, nginxDir = '/etc/nginx', roots = () => ['/root/projects', '/projects'], hubDir = null, protect = [], archiveDir = '/data/archive', log = console, now = () => new Date(), platform = process.platform }) {
  const mac = isMac(platform);
  // The hub's own folders (installed code, data, vendor): a project inside or around them is never stopped or deleted.
  const hubDirs = [hubDir, ...protect].filter(Boolean);
  const isHub = (p) => hubDirs.some((d) => inside(d, p) || inside(p, d));
  let cache = { at: null, projects: [], scanning: null, error: null };

  async function findProjects() {
    const rs = [];
    for (const r of roots()) if ((await run('test', ['-d', r], { allowFail: true })).code === 0) rs.push(r);
    if (!rs.length) return [];
    const prune = ['(', ...DEPS.flatMap((n, i) => (i ? ['-o', '-name', n] : ['-name', n])), '-o', '-name', 'dist', '-o', '-name', 'build', ')', '-prune'];
    const marks = ['(', ...MARKERS.flatMap((n, i) => (i ? ['-o', '-name', n] : ['-name', n])), ')'];
    // Prints each .git and marker file; its folder is the project (portable: no -printf).
    const r = await run('find', [...rs, '-xdev', '-mindepth', '1', '-maxdepth', '5', '(', '-name', '.git', '-print0', '-prune', ')', '-o', ...prune, '-o', '-type', 'f', ...marks, '-print0'], { allowFail: true });
    const dirs = [...new Set(r.stdout.split('\0').filter(Boolean).map((f) => path.posix.dirname(f)))].filter((d) => !rs.includes(d)).sort();
    // Top-most only: a folder inside another project belongs to it.
    const top = [];
    for (const d of dirs) if (!top.some((t) => under(d, t))) top.push(d);
    return top.map((p) => ({ path: p, root: rs.find((x) => under(p, x)) }));
  }

  async function processInfo() {
    const listed = host ? await host.list() : { processes: [] };
    const pm2 = listed.processes.filter((p) => p.kind === 'pm2');
    const units = listed.processes.filter((p) => p.kind === 'systemd');
    // systemd: working folder and program of the owner's units
    const unitDirs = new Map();
    if (units.length) {
      const r = await run('systemctl', ['show', '--property=Id,WorkingDirectory,ExecStart,FragmentPath', ...units.map((u) => u.id)], { allowFail: true });
      for (const block of r.stdout.split(/\n\s*\n/)) {
        const id = /^Id=(.*)$/m.exec(block)?.[1];
        if (!id) continue;
        const paths = [/^WorkingDirectory=(\S*)/m.exec(block)?.[1], /path=(\S+)/.exec(/^ExecStart=(.*)$/m.exec(block)?.[1] ?? '')?.[1], /argv\[\]=(\S+)/.exec(block)?.[1]].filter((x) => x && x.startsWith('/'));
        unitDirs.set(id, { paths, fragment: /^FragmentPath=(.*)$/m.exec(block)?.[1] ?? '' });
      }
    }
    // launchd (macOS): working folder and program of each job's plist.
    const jobs = listed.processes.filter((p) => p.kind === 'launchd' && !p.protected && p.plist);
    const jobDirs = new Map();
    for (const j of jobs) {
      const r = await run('plutil', ['-convert', 'json', '-o', '-', '--', j.plist], { allowFail: true });
      let d = {};
      try { d = JSON.parse(r.stdout); } catch { /* unreadable plist */ }
      jobDirs.set(j.id, [d.WorkingDirectory, d.Program, ...(Array.isArray(d.ProgramArguments) ? d.ProgramArguments : [])].filter((x) => typeof x === 'string' && x.startsWith('/')));
    }
    let containers = [];
    try { containers = await docker('GET', '/containers/json?all=1'); } catch { /* no Docker */ }
    // Every process's working folder, parent and cgroup (Linux), for "other" processes.
    const procs = await processes(run, platform);
    return { pm2, units, unitDirs, jobs, jobDirs, containers, procs };
  }

  function attach(project, info) {
    const p = project.path;
    const pm2 = info.pm2.filter((x) => x.detail && inside(x.detail, p));
    const systemd = info.units.filter((u) => (info.unitDirs.get(u.id)?.paths ?? []).some((d) => inside(d, p))).map((u) => ({ ...u, fragment: info.unitDirs.get(u.id)?.fragment }));
    const launchd = (info.jobs ?? []).filter((j) => (info.jobDirs.get(j.id) ?? []).some((d) => inside(d, p)));
    const docker = info.containers.filter((c) => inside(c.Labels?.['com.docker.compose.project.working_dir'] ?? '', p))
      .map((c) => ({ kind: 'docker', id: c.Id, name: (c.Names?.[0] ?? c.Id).replace(/^\//, ''), state: c.State, ok: c.State === 'running' }));
    // Other processes: working folder inside the project and not started by PM2 or a systemd unit/container listed above.
    // (and on macOS not a launchd job of the project, or a child of one)
    const pm2Pids = new Set([...pm2, ...launchd].map((x) => x.pid).filter(Boolean));
    const byPid = new Map(info.procs.map((x) => [x.pid, x]));
    const underPm2 = (pid) => { for (let q = pid, i = 0; q > 1 && i < 30; q = byPid.get(q)?.ppid ?? 0, i++) if (pm2Pids.has(q)) return true; return false; };
    const unitIds = new Set(systemd.map((u) => u.id));
    const others = info.procs.filter((x) => inside(x.cwd, p) && !underPm2(x.pid) && !pm2Pids.has(x.pid) && !/^docker-/.test(x.cgroup) && !unitIds.has(x.cgroup))
      .filter((x) => !/^(-?(bash|sh|dash|zsh|fish)|sshd.*|tmux.*|screen|login|su|sudo|nsenter|find|du|git|lsof|ps)$/.test(x.comm))
      .map((x) => ({ kind: 'process', id: String(x.pid), name: `${x.comm} (pid ${x.pid})`, state: 'running', ok: true }));
    return { pm2, systemd, launchd, docker, others };
  }

  function sitesFor(project, procs, sites, listeners) {
    const name = path.basename(project.path).toLowerCase();
    const ownPorts = new Set();
    for (const [port, owner] of listeners) if (owner && procs.some((x) => x.kind === owner.kind && String(x.id) === String(owner.id))) ownPorts.add(port);
    return sites.map((s) => {
      const why = s.ports.some((pt) => ownPorts.has(pt)) ? 'proxies to this project'
        : s.roots.some((r) => inside(r, project.path)) ? 'serves files from this project'
          : name.length >= 4 && s.hosts.some((h) => { const l = h.split('.')[0]; return l.length >= 4 && (l.includes(name) || name.includes(l)); }) ? 'name matches' : null;
      return why ? { file: s.file, name: s.name, hosts: s.hosts, roots: s.roots, why } : null;
    }).filter(Boolean);
  }

  async function git(p) {
    const g = (args) => run('git', ['-c', `safe.directory=${p}`, '-C', p, ...args], { allowFail: true });
    if ((await run('test', ['-e', `${p}/.git`], { allowFail: true })).code !== 0) return null;
    const st = await g(['status', '--porcelain=v1', '-b', '--ignored']);
    if (st.code !== 0) return { error: st.stderr.trim().split('\n').pop() };
    const lines = st.stdout.split('\n').filter(Boolean);
    const head = lines[0] ?? '';
    const remote = (await g(['remote'])).stdout.trim().split('\n').filter(Boolean)[0] ?? null;
    const unpushed = remote ? Number((await g(['rev-list', '--count', '--branches', '--not', '--remotes'])).stdout.trim() || 0) : null;
    const local = lines.filter((l) => l.startsWith('!! ') || l.startsWith('?? ')).map((l) => l.slice(3).replace(/\/$/, ''))
      .filter((f) => !f.split('/').some((seg) => DEPS.includes(seg)));
    return {
      branch: /^## ([^.\s]+)/.exec(head)?.[1] ?? null, remote,
      remoteUrl: remote ? (await g(['remote', 'get-url', remote])).stdout.trim().replace(/\/\/[^@/]+@/, '//') : null,
      changed: lines.filter((l) => !l.startsWith('##') && !l.startsWith('!! ') && !l.startsWith('?? ')).length,
      unpushed, localOnly: local.slice(0, 40), localOnlyCount: local.length,
    };
  }

  async function depsOf(p) {
    const r = await run('find', [p, '-xdev', '-mindepth', '1', '(', '-name', '.git', '-prune', ')', '-o', '-type', 'd', '(', ...DEPS.flatMap((n, i) => (i ? ['-o', '-name', n] : ['-name', n])), ')', '-prune', '-print0'], { allowFail: true });
    return r.stdout.split('\0').filter(Boolean);
  }
  async function sizes(paths) {
    return duSizes(run, paths, platform);
  }

  async function scanOne(project, info, sites, listeners) {
    const procs = attach(project, info);
    const all = [...procs.pm2, ...procs.systemd, ...procs.launchd, ...procs.docker, ...procs.others];
    const deps = await depsOf(project.path);
    // Two du runs: du counts a file once per run, so the project and its own sub-folders cannot share one.
    const s = new Map([...(await sizes([project.path])), ...(await sizes(deps))]);
    const depBytes = deps.reduce((a, d) => a + s.get(d), 0);
    const hub = isHub(project.path);
    return {
      id: project.path, path: project.path, root: project.root, name: path.relative(project.root, project.path),
      bytes: s.get(project.path), depBytes, deps: deps.map((d) => ({ path: d, rel: path.relative(project.path, d), bytes: s.get(d) })),
      processes: all.map(({ kind, id, name, state, ok }) => ({ kind, id: String(id), name, state, ok })),
      running: all.some((x) => x.ok),
      sites: sitesFor(project, all, sites, listeners), git: await git(project.path), protected: Boolean(hub),
    };
  }

  async function scan() {
    if (cache.scanning) return cache.scanning;
    cache.scanning = (async () => {
      const [list, info] = await Promise.all([findProjects(), processInfo()]);
      const sites = nginxSites(nginxDir);
      const listed = host ? await host.list() : null;
      const listeners = new Map();
      for (const s of sites) for (const pt of s.ports) listeners.set(pt, listed?.owner(pt) ?? null);
      const projects = [];
      for (const p of list) projects.push(await scanOne(p, info, sites, listeners));
      // A name-only match is dropped when another project serves that site (e.g. earth3d vs earth3dv2).
      const claimed = new Set(projects.flatMap((x) => x.sites.filter((s) => s.why !== 'name matches').map((s) => s.file)));
      for (const x of projects) x.sites = x.sites.filter((s) => s.why !== 'name matches' || !claimed.has(s.file));
      cache = { ...cache, at: now().toISOString(), projects, error: null };
      return cache;
    })().catch((e) => { cache.error = e.message; log.error?.(`project scan failed: ${e.message}`); return cache; })
      .finally(() => { cache.scanning = null; });
    return cache.scanning;
  }

  // Deletes p only if it is strictly inside `within`, not a symlink to elsewhere, and on one filesystem.
  async function remove(p, within) {
    if (!path.isAbsolute(p) || path.posix.normalize(p) !== p || !under(p, within) || within.split('/').length < 2 || within === '/') throw bad(`Refusing to delete ${p}`, 500);
    if (isHub(p)) throw bad(`Refusing to delete the admin hub (${p})`, 403);
    const real = await realpathOrNull(p);
    if (real === null) return false;
    if (real !== p) throw bad(`Refusing to delete ${p}: it resolves to ${real}`, 500);
    if (mac) removeOneFilesystem(p);
    else await run('rm', ['-rf', '--one-file-system', '--', p]);
    return true;
  }

  async function current(id) {
    const all = await findProjects();
    const project = all.find((p) => p.path === id);
    if (!project) throw bad('No such project (refresh the page)', 404);
    const info = await processInfo();
    const sites = nginxSites(nginxDir);
    const listed = host ? await host.list() : null;
    const listeners = new Map();
    for (const s of sites) for (const pt of s.ports) listeners.set(pt, listed?.owner(pt) ?? null);
    return { project, procs: attach(project, info), info: await scanOne(project, info, sites, listeners), sites };
  }

  // forget: also remove PM2 entries (a project without its packages cannot start anyway).
  // remove: also delete systemd unit files and containers (delete only).
  async function stopAll(procs, steps, { forget = false, remove: removeAll = false } = {}) {
    for (const x of procs.pm2) await step(steps, `PM2 ${forget ? 'delete' : 'stop'} ${x.name}`, () => host.pm2([forget ? 'delete' : 'stop', String(x.id)]));
    if (procs.pm2.length) await step(steps, 'PM2 save', () => host.pm2(['save']));
    for (const u of procs.systemd) {
      await step(steps, `systemd disable --now ${u.id}`, () => run('systemctl', ['disable', '--now', u.id]));
      if (removeAll && u.fragment && under(u.fragment, '/etc/systemd/system') && u.fragment.endsWith('.service')) {
        await step(steps, `remove unit file ${u.fragment}`, () => run('rm', ['-f', '--', u.fragment]));
      }
    }
    if (removeAll && procs.systemd.length) await step(steps, 'systemd daemon-reload', () => run('systemctl', ['daemon-reload']));
    for (const j of procs.launchd ?? []) {
      if (j.state !== 'stopped') await step(steps, `launchd unload ${j.name}`, () => host.act('launchd', j.id, 'stop', [j]));
      // delete: the job's plist too, when it is the owner's (LaunchDaemons or a user's LaunchAgents)
      if (removeAll && j.plist && /^(\/Library\/LaunchDaemons|\/Users\/[^/]+\/Library\/LaunchAgents|\/var\/root\/Library\/LaunchAgents)\/[^/]+\.plist$/.test(j.plist)) {
        await step(steps, `remove ${j.plist}`, () => fs.promises.rm(j.plist, { force: true }));
      }
    }
    for (const c of procs.docker) {
      if (c.ok) await step(steps, `Docker stop ${c.name}`, () => docker('POST', `/containers/${encodeURIComponent(c.id)}/stop`));
      if (removeAll) await step(steps, `Docker remove container ${c.name} (volumes kept)`, () => docker('DELETE', `/containers/${encodeURIComponent(c.id)}`));
    }
    for (const o of procs.others) await step(steps, `stop ${o.name}`, () => run('kill', ['-TERM', o.id]));
  }

  async function step(steps, label, fn) {
    try { await fn(); steps.push({ label, ok: true }); } catch (e) { steps.push({ label, ok: false, error: e.message }); }
  }

  // Copies of what would be lost: unpushed commits (git bundle), uncommitted changes (patch), and files git does not
  // track (e.g. .env), without installed dependencies. Refuses if those files are over the limit.
  async function archive(p, g, stamp, steps) {
    const base = `${path.basename(p)}-${stamp}`;
    fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
    const made = [];
    const gitc = ['-c', `safe.directory=${p}`, '-C', p];
    if (g && !g.error) {
      if (!g.remote || g.unpushed > 0) {
        const f = path.join(archiveDir, `${base}.bundle`);
        await run('git', [...gitc, 'bundle', 'create', '-', '--all'], { out: fs.createWriteStream(f, { mode: 0o600 }) });
        made.push(f);
      }
      if (g.changed > 0) {
        const f = path.join(archiveDir, `${base}.patch`);
        await run('git', [...gitc, 'diff', 'HEAD', '--binary'], { out: fs.createWriteStream(f, { mode: 0o600 }) });
        made.push(f);
      }
    }
    // Files outside git (all files when not a git repo), minus dependency folders and .git.
    const skip = ['(', '-name', '.git', ...DEPS.flatMap((n) => ['-o', '-name', n]), ')', '-prune'];
    let files;
    if (g && !g.error) files = (await run('git', [...gitc, 'ls-files', '-z', '--others'], { allowFail: true })).stdout.split('\0').filter((f) => f && !f.split('/').some((s) => DEPS.includes(s)));
    else files = (await run('find', [p, '-xdev', '-mindepth', '1', ...skip, '-o', '-type', 'f', '-print0'], { allowFail: true })).stdout.split('\0').filter(Boolean).map((f) => path.posix.relative(p, f));
    if (files.length) {
      let total = 0;
      for (const f of files) { try { total += fs.lstatSync(path.join(p, f)).size; } catch { /* gone */ } }
      if (total > ARCHIVE_LIMIT) throw bad(`Files that exist only here are ${Math.round(total / 1048576)} MB (limit ${ARCHIVE_LIMIT / 1048576} MB). Untick "Keep a copy" to delete without one, or move them first.`);
      const f = path.join(archiveDir, `${base}-local-files.tar.gz`);
      await run('tar', ['-czf', '-', '-C', p, '--null', '-T', '-'], { input: files.join('\0') + '\0', out: fs.createWriteStream(f, { mode: 0o600 }) });
      made.push(f);
    }
    steps.push({ label: made.length ? `kept a copy: ${made.map((m) => path.basename(m)).join(', ')}` : 'nothing to keep (all committed and pushed)', ok: true });
    return made;
  }

  async function removeSites(files, steps, { roots: deleteRoots, stamp, keep }) {
    const sites = nginxSites(nginxDir).filter((s) => files.includes(s.file));
    if (!sites.length) return;
    const backups = [];
    for (const s of sites) {
      const text = fs.readFileSync(s.file, 'utf8');
      if (keep) { fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(archiveDir, `nginx-${s.name}-${stamp}.conf`), text, { mode: 0o600 }); }
      backups.push({ s, text });
      await run('rm', ['-f', '--', s.file]);
      if (s.target !== s.file && under(s.target, nginxDir)) await run('rm', ['-f', '--', s.target]);
    }
    const t = await run('nginx', ['-t'], { allowFail: true });
    if (t.code !== 0) {
      // Put everything back as it was; nginx keeps running with the old config.
      for (const { s, text } of backups) {
        await run('sh', ['-c', 'cat > "$1"', 'sh', s.target], { input: text });
        if (s.target !== s.file) await run('ln', ['-sf', s.target, s.file]);
      }
      steps.push({ label: 'remove nginx sites', ok: false, error: `nginx -t failed, sites restored: ${t.stderr.trim().split('\n').pop()}` });
      return;
    }
    await step(steps, `nginx: removed ${sites.map((s) => s.name).join(', ')} and reloaded`, () => (mac ? run('nginx', ['-s', 'reload']) : run('systemctl', ['reload', 'nginx'])));
    if (deleteRoots) for (const r of new Set(sites.flatMap((s) => s.roots))) {
      if (under(r, '/var/www') && r.split('/').length >= 4) await step(steps, `deleted site files ${r}`, () => remove(r, '/var/www'));
    }
  }

  // action: stop | clean | delete. opts (delete): { confirm, keepCopy = true, sites: [files], siteFiles: bool }
  async function act(id, action, opts = {}) {
    if (!['stop', 'clean', 'delete'].includes(action)) throw bad('Unknown action');
    // Quick checks first, so a refusal comes back at once.
    const root = roots().find((r) => under(id, r));
    if (!root || path.posix.normalize(id) !== id) throw bad('No such project (refresh the page)', 404);
    if (isHub(id)) throw bad('The admin hub cannot be stopped or deleted from its own page', 403);
    if (action === 'delete' && opts.confirm !== path.relative(root, id)) throw bad(`Type the project name (${path.relative(root, id)}) to confirm`);
    const { project, procs, info } = await current(id);
    if (info.protected) throw bad('The admin hub cannot be stopped or deleted from its own page', 403);
    const steps = [];
    const stamp = now().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    if (action === 'delete') {
      if (opts.confirm !== info.name) throw bad(`Type the project name (${info.name}) to confirm`);
      const sitesOk = (opts.sites ?? []).every((f) => nginxSites(nginxDir).some((s) => s.file === f));
      if (!sitesOk) throw bad('Unknown nginx site (refresh the page)');
      if (opts.keepCopy !== false) await archive(project.path, info.git, stamp, steps); // throws before anything is changed
    }
    await stopAll(procs, steps, { forget: action !== 'stop', remove: action === 'delete' });
    if (action === 'clean') for (const d of info.deps) await step(steps, `deleted ${d.rel} (${Math.round(d.bytes / 1048576)} MB)`, () => remove(d.path, project.path));
    if (action === 'delete') {
      if (opts.sites?.length) await removeSites(opts.sites, steps, { roots: opts.siteFiles !== false, stamp, keep: opts.keepCopy !== false });
      const failedStop = steps.some((s) => !s.ok && /stop|delete|disable|remove container/.test(s.label));
      if (failedStop) steps.push({ label: `kept ${project.path}: something could not be stopped`, ok: false, error: 'Fix the failed step and try again' });
      else await step(steps, `deleted ${project.path} (${Math.round(info.bytes / 1048576)} MB)`, () => remove(project.path, project.root));
    }
    await scan();
    return { project: info.name, action, ok: steps.every((s) => s.ok), steps };
  }

  return { scan, list: () => cache, act, remove, nginxSites: () => nginxSites(nginxDir) };
}
