// Cleanup rules. Each kind has fixed behaviour; settings only choose limits, ages and (for "Old files"
// and "Inactive node_modules") folders. preview() lists what would go; run() deletes exactly that.
import path from 'node:path';
import { checkFolder } from './host.js';
import { defaultProjectRoots } from './portable.js';

const DAY = 86400000, MB = 1048576, GB = 1073741824;
const num = (v, min, max, name) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw Object.assign(new Error(`${name} must be between ${min} and ${max}`), { status: 400 });
  return n;
};
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const sum = (items) => items.reduce((a, i) => a + (i.bytes ?? 0), 0);
const inUse = (exes, dir) => exes.some((e) => e === dir || e.startsWith(dir + '/'));

export const KINDS = {
  'docker-images': {
    docker: true,
    label: 'Unused Docker images',
    description: 'Images no container uses (running or stopped), created more than N days ago. A stack that is down will pull its image again when started.',
    params: [{ key: 'olderThanDays', label: 'Older than (days)', type: 'number', min: 1, max: 3650 }],
    defaults: { olderThanDays: 7 },
    validate: (p) => ({ olderThanDays: num(p.olderThanDays, 1, 3650, 'Older than') }),
    async preview(h, p, now) {
      const [images, containers] = await Promise.all([h.docker('GET', '/images/json'), h.docker('GET', '/containers/json?all=1')]);
      const used = new Set(containers.map((c) => c.ImageID));
      const items = images.filter((i) => !used.has(i.Id) && i.Created * 1000 < now - p.olderThanDays * DAY).map((i) => {
        const tags = (i.RepoTags ?? []).filter((t) => t !== '<none>:<none>');
        return { id: i.Id, tags, label: tags.join(', ') || `<untagged> ${i.Id.replace(/^sha256:/, '').slice(0, 12)}`, bytes: i.Size, note: `created ${new Date(i.Created * 1000).toISOString().slice(0, 10)}` };
      });
      return { items, bytes: sum(items), note: items.length ? 'Images can share layers, so the real saving may be smaller.' : null };
    },
    async remove(h, item) {
      // Untag one name at a time (the last one removes the image); never force, so an image in use is kept.
      if (item.tags.length) for (const t of item.tags) await h.docker('DELETE', `/images/${encodeURIComponent(t)}`);
      else await h.docker('DELETE', `/images/${encodeURIComponent(item.id)}`);
    },
  },

  'docker-volumes-anon': {
    docker: true,
    label: 'Unused anonymous Docker volumes',
    description: 'Volumes with a random name (left behind by removed containers) that no container uses, created more than N days ago. Named volumes are never touched here.',
    params: [{ key: 'olderThanDays', label: 'Older than (days)', type: 'number', min: 1, max: 3650 }],
    defaults: { olderThanDays: 7 },
    validate: (p) => ({ olderThanDays: num(p.olderThanDays, 1, 3650, 'Older than') }),
    preview: (h, p, now) => unusedVolumes(h, now, { anonymous: true, olderThanDays: p.olderThanDays }),
    remove: (h, item) => h.docker('DELETE', `/volumes/${encodeURIComponent(item.id)}`),
  },

  'docker-volumes': {
    docker: true,
    label: 'Unused named Docker volumes', manual: true,
    description: 'Named volumes no container uses (running or stopped). They can hold a stack\'s data (databases, uploads), so they are never deleted on a schedule: tick the ones to delete.',
    params: [], defaults: {}, validate: () => ({}),
    preview: (h, p, now) => unusedVolumes(h, now, { anonymous: false, olderThanDays: 0 }),
    remove: (h, item) => h.docker('DELETE', `/volumes/${encodeURIComponent(item.id)}`),
  },

  'docker-build-cache': {
    docker: true,
    label: 'Docker build cache',
    description: 'Build cache not used for N days.',
    params: [{ key: 'olderThanDays', label: 'Unused for (days)', type: 'number', min: 1, max: 3650 }],
    defaults: { olderThanDays: 7 },
    validate: (p) => ({ olderThanDays: num(p.olderThanDays, 1, 3650, 'Unused for') }),
    async preview(h, p, now) {
      const df = await h.docker('GET', '/system/df?type=build-cache');
      const items = (df.BuildCache ?? []).filter((b) => !b.InUse && Date.parse(b.LastUsedAt ?? b.CreatedAt) < now - p.olderThanDays * DAY)
        .map((b) => ({ id: b.ID, label: (b.Description || b.Type || b.ID).slice(0, 80), bytes: b.Size }));
      return { items, bytes: sum(items) };
    },
    async runAll(h, p) {
      const r = await h.docker('POST', `/build/prune?filters=${encodeURIComponent(JSON.stringify({ until: [`${p.olderThanDays * 24}h`] }))}`);
      return { removed: (r?.CachesDeleted ?? []).length };
    },
  },

  'codex-releases': {
    label: 'Old Codex releases',
    description: 'Keeps the release each Codex package currently points to; deletes the older ones its updater leaves behind (every user).',
    params: [], defaults: {}, validate: () => ({}),
    async preview(h) {
      const exes = await h.runningExes(), items = [];
      for (const home of await h.homes()) {
        for (const pkg of await h.list(`${home}/.codex/packages`)) {
          if (!pkg.dir) continue;
          const current = await h.realpath(`${pkg.path}/current`);
          if (!current) continue; // no pointer: leave the package alone
          for (const rel of await h.list(`${pkg.path}/releases`)) {
            if (!rel.dir || rel.path === current || inUse(exes, rel.path)) continue;
            items.push({ path: rel.path, within: `${pkg.path}/releases`, label: `${pkg.name} ${rel.name}${home === '/root' ? '' : ` (${home})`}` });
          }
        }
      }
      return withSizes(h, items);
    },
  },

  'hermes-tools': {
    label: 'Old Hermes tool versions',
    description: 'In each user\'s ~/.hermes/tools, deletes versions of a tool (Python, Node, Chromium, …) that its facts.json no longer points to.',
    params: [], defaults: {}, validate: () => ({}),
    async preview(h) {
      const exes = await h.runningExes(), items = [];
      for (const home of await h.homes()) {
        const dir = `${home}/.hermes/tools`;
        let facts;
        try { facts = JSON.parse(await h.readText(`${dir}/facts.json`) ?? 'null'); } catch { facts = null; }
        if (!facts?.packages) continue;
        const pkgs = Object.entries(facts.packages);
        const current = new Set(pkgs.map(([, v]) => v.entry).filter(Boolean));
        for (const e of await h.list(dir)) {
          if (!e.dir || current.has(e.name) || inUse(exes, e.path)) continue;
          // Only "<tool>-<version>" folders of a known tool; anything else is left alone.
          const tool = pkgs.find(([k]) => e.name.startsWith(`${k}-`) && /^\d/.test(e.name.slice(k.length + 1)));
          if (tool) items.push({ path: e.path, within: dir, label: `${e.name}${home === '/root' ? '' : ` (${home})`}`, note: `current: ${tool[1].entry}` });
        }
      }
      return withSizes(h, items);
    },
  },

  'uv-cache': {
    label: 'uv package cache',
    description: 'Each user\'s ~/.cache/uv: always drops unused entries (uv cache prune); clears it completely when it is over the limit. Project venvs keep their own copies.',
    params: [{ key: 'maxGB', label: 'Clear when over (GB)', type: 'number', min: 0.1, max: 1000 }],
    defaults: { maxGB: 3 }, validate: (p) => ({ maxGB: num(p.maxGB, 0.1, 1000, 'Limit') }),
    async preview(h, p) {
      const items = [];
      for (const home of await h.homes()) {
        const dir = `${home}/.cache/uv`;
        if (!(await h.exists(dir))) continue;
        const bytes = await h.size(dir), over = bytes > p.maxGB * GB;
        items.push({ path: dir, label: dir, bytes: over ? bytes : 0, size: bytes, action: over ? 'clean' : 'prune', note: over ? `over ${p.maxGB} GB: clear all` : `under ${p.maxGB} GB: prune unused only` });
      }
      return { items, bytes: sum(items), note: 'Pruning frees an amount uv decides at run time; it is not included above.' };
    },
    async remove(h, item) {
      const uv = (await h.exec('sh', ['-c', 'command -v uv || ls /root/.local/bin/uv'], { allowFail: true })).stdout.trim().split('\n')[0];
      if (!uv) throw new Error('uv is not installed on the host');
      await h.exec(uv, ['cache', item.action, '--cache-dir', item.path]);
    },
  },

  'npm-cache': {
    label: 'npm cache',
    description: 'Each user\'s ~/.npm/_cacache, deleted when over the limit (same as npm cache clean --force).',
    params: [{ key: 'maxMB', label: 'Delete when over (MB)', type: 'number', min: 10, max: 1e6 }],
    defaults: { maxMB: 500 }, validate: (p) => ({ maxMB: num(p.maxMB, 10, 1e6, 'Limit') }),
    preview: (h, p) => capped(h, p.maxMB * MB, (home) => ({ path: `${home}/.npm/_cacache`, within: `${home}/.npm` })),
  },

  'claude-versions': {
    label: 'Old Claude Code versions',
    description: 'In each user\'s ~/.local/share/claude/versions, deletes every version except the one ~/.local/bin/claude points to.',
    params: [], defaults: {}, validate: () => ({}),
    async preview(h) {
      const exes = await h.runningExes(), items = [];
      for (const home of await h.homes()) {
        const dir = `${home}/.local/share/claude/versions`;
        const current = await h.realpath(`${home}/.local/bin/claude`);
        if (!current || !current.startsWith(dir + '/')) continue; // no pointer into versions: leave alone
        for (const v of await h.list(dir)) {
          if (v.link || v.path === current || inUse(exes, v.path)) continue;
          items.push({ path: v.path, within: dir, label: `Claude Code ${v.name}${home === '/root' ? '' : ` (${home})`}`, note: `current: ${path.posix.basename(current)}` });
        }
      }
      return withSizes(h, items);
    },
  },

  'browser-cache': {
    label: 'Saved browser profiles: cache',
    description: 'For each browser profile folder (Chrome user data) in the listed folders: when its caches (Cache, Code Cache, GPUCache) are over the limit, they are deleted. Logins, cookies and settings are kept. Skipped while that browser is running.',
    params: [
      { key: 'roots', label: 'Folders holding browser profiles (one per line)', type: 'folders' },
      { key: 'maxMB', label: 'Clear when caches are over (MB)', type: 'number', min: 10, max: 1e6 },
    ],
    defaults: { roots: ['/var/lib/hermes-browser'], maxMB: 200 },
    validate(p) {
      const roots = [...new Set((Array.isArray(p.roots) ? p.roots : String(p.roots ?? '').split('\n')).map((r) => String(r).trim().replace(/\/+$/, '')).filter(Boolean))];
      for (const r of roots) if (!path.isAbsolute(r) || path.posix.normalize(r) !== r || r.split('/').length < 3) throw bad(`"${r}" must be an absolute folder at least two levels deep`);
      return { roots, maxMB: num(p.maxMB, 10, 1e6, 'Limit') };
    },
    async preview(h, p) {
      const args = await h.processArgs(), items = [];
      let skipped = 0;
      for (const root of p.roots) {
        // A user-data folder is the root itself or a direct child, recognised by its "Local State" file.
        const candidates = [root, ...(await h.list(root)).filter((e) => e.dir && !e.link).map((e) => e.path)];
        for (const ud of candidates) {
          if (!(await h.exists(`${ud}/Local State`))) continue;
          if (args.includes(ud)) { skipped++; continue; }
          const profiles = (await h.list(ud)).filter((e) => e.dir && !e.link && (e.name === 'Default' || /^Profile \d+$/.test(e.name)));
          const caches = [];
          for (const pr of profiles) for (const c of ['Cache', 'Code Cache', 'GPUCache']) if (await h.exists(`${pr.path}/${c}`)) caches.push({ path: `${pr.path}/${c}`, within: pr.path, label: `${path.posix.relative(root, pr.path) || path.posix.basename(pr.path)}/${c}`, note: ud });
          const s = await h.sizes(caches.map((c) => c.path));
          const total = [...s.values()].reduce((a, b) => a + b, 0);
          if (total > p.maxMB * MB) for (const c of caches) items.push({ ...c, bytes: s.get(c.path) });
        }
      }
      return { items, bytes: sum(items), note: skipped ? `${skipped} profile(s) skipped: the browser is running.` : null };
    },
  },

  'bun-cache': {
    label: 'bun cache',
    description: 'Each user\'s ~/.bun/install/cache, deleted when over the limit (bun downloads packages again when needed).',
    params: [{ key: 'maxMB', label: 'Delete when over (MB)', type: 'number', min: 10, max: 1e6 }],
    defaults: { maxMB: 200 }, validate: (p) => ({ maxMB: num(p.maxMB, 10, 1e6, 'Limit') }),
    preview: (h, p) => capped(h, p.maxMB * MB, (home) => ({ path: `${home}/.bun/install/cache`, within: `${home}/.bun/install` })),
  },

  'pm2-logs': {
    label: 'PM2 logs',
    description: 'Each user\'s ~/.pm2/logs: when the folder is over the limit, every log is emptied (PM2 keeps writing to the same files).',
    params: [{ key: 'maxMB', label: 'Empty when over (MB)', type: 'number', min: 1, max: 1e6 }],
    defaults: { maxMB: 200 }, validate: (p) => ({ maxMB: num(p.maxMB, 1, 1e6, 'Limit') }),
    async preview(h, p) {
      const items = [];
      for (const home of await h.homes()) {
        const dir = `${home}/.pm2/logs`;
        const files = (await h.list(dir, '*.log')).filter((f) => !f.dir && !f.link);
        if (!files.length) continue;
        const s = await h.sizes(files.map((f) => f.path));
        const total = [...s.values()].reduce((a, b) => a + b, 0);
        if (total > p.maxMB * MB) for (const f of files) if (s.get(f.path) > 0) items.push({ path: f.path, label: f.path, bytes: s.get(f.path), truncate: true });
      }
      return { items, bytes: sum(items) };
    },
    remove: (h, item) => h.truncate(item.path),
  },

  journal: {
    linux: 'the systemd journal exists on Linux only',
    label: 'System journal',
    description: 'systemd journal logs, shrunk to the limit (journalctl --vacuum-size).',
    params: [{ key: 'maxMB', label: 'Keep at most (MB)', type: 'number', min: 16, max: 1e5 }],
    defaults: { maxMB: 200 }, validate: (p) => ({ maxMB: num(p.maxMB, 16, 1e5, 'Limit') }),
    async preview(h, p) {
      const r = await h.exec('journalctl', ['--disk-usage'], { allowFail: true });
      if (r.code !== 0) return { items: [], bytes: 0, note: 'journalctl not available' };
      const m = /([\d.]+)([KMGT])?B?/.exec(r.stdout.replace(/^.*take up /s, ''));
      const used = m ? Number(m[1]) * ({ K: 1024, M: MB, G: GB, T: GB * 1024 }[m[2]] ?? 1) : 0;
      const over = Math.max(0, used - p.maxMB * MB);
      return { items: over ? [{ label: `journal ${Math.round(used / MB)} MB → ${p.maxMB} MB`, bytes: over }] : [], bytes: over, note: `Journal uses ${Math.round(used / MB)} MB.` };
    },
    async runAll(h, p) { await h.exec('journalctl', [`--vacuum-size=${p.maxMB}M`]); return { removed: 1 }; },
  },

  'apt-cache': {
    linux: 'apt exists on Debian and Ubuntu only',
    label: 'apt package downloads',
    description: 'Downloaded .deb files in /var/cache/apt (apt-get clean). Installed packages are not affected.',
    params: [], defaults: {}, validate: () => ({}),
    async preview(h) {
      const files = (await h.list('/var/cache/apt/archives', '*.deb')).filter((f) => !f.dir);
      const s = await h.sizes(files.map((f) => f.path));
      const bytes = [...s.values()].reduce((a, b) => a + b, 0);
      return { items: files.length ? [{ label: `${files.length} .deb files in /var/cache/apt/archives`, bytes }] : [], bytes };
    },
    async runAll(h) { await h.exec('apt-get', ['clean']); return { removed: 1 }; },
  },

  'old-files': {
    label: 'Old files', multiple: true,
    description: 'Entries in a folder whose name matches a pattern and that have not changed for N days.',
    params: [
      { key: 'folder', label: 'Folder', type: 'folder' },
      { key: 'pattern', label: 'Name pattern', type: 'text', placeholder: '*' },
      { key: 'olderThanDays', label: 'Unchanged for (days)', type: 'number', min: 1, max: 3650 },
    ],
    defaults: { folder: '', pattern: '*', olderThanDays: 30 },
    validate(p) {
      const folder = String(p.folder ?? '').trim();
      const err = checkFolder(folder);
      if (err) throw bad(err);
      const pattern = String(p.pattern ?? '*').trim() || '*';
      if (pattern.includes('/') || pattern === '.' || pattern === '..' || pattern.length > 100) throw bad('Name pattern must be a file name pattern like scoped_dir* or *.log');
      return { folder, pattern, olderThanDays: num(p.olderThanDays, 1, 3650, 'Unchanged for') };
    },
    async preview(h, p, now) {
      const items = (await h.list(p.folder, p.pattern)).filter((e) => !e.link && e.mtimeMs < now - p.olderThanDays * DAY)
        .map((e) => ({ path: e.path, within: p.folder, label: e.name + (e.dir ? '/' : ''), note: `changed ${new Date(e.mtimeMs).toISOString().slice(0, 10)}` }));
      return withSizes(h, items);
    },
  },

  'node-modules': inactiveKind('node_modules', 'Inactive node_modules',
    'node_modules of projects where no other file changed for N days. Never deleted on a schedule: tick the ones to delete. npm install brings them back.'),
  'next-builds': inactiveKind('.next', 'Inactive Next.js builds',
    '.next build output of projects where no other file changed for N days. Never deleted on a schedule: tick the ones to delete. npm run build brings it back.'),
};

// Manual-only kind: folders named `name` in projects with no other file changed for N days and no running process inside.
function inactiveKind(name, label, description) {
  const SKIP = ['node_modules', '.git', '.next', 'dist', '.cache'];
  return {
    label, description, manual: true,
    params: [
      { key: 'roots', label: 'Project folders (one per line)', type: 'folders' },
      { key: 'inactiveDays', label: 'Inactive for (days)', type: 'number', min: 7, max: 3650 },
    ],
    defaults: { roots: [defaultProjectRoots()[0] ?? (process.platform === 'darwin' ? '/Users/Shared' : '/root/projects')], inactiveDays: 60 },
    validate(p) {
      const roots = [...new Set((Array.isArray(p.roots) ? p.roots : String(p.roots ?? '').split('\n')).map((r) => String(r).trim().replace(/\/+$/, '')).filter(Boolean))];
      if (!roots.length) throw bad('Add at least one project folder');
      for (const r of roots) if (!path.isAbsolute(r) || path.posix.normalize(r) !== r || r.split('/').length < 3) throw bad(`"${r}" must be an absolute folder at least two levels deep`);
      return { roots, inactiveDays: num(p.inactiveDays, 7, 3650, 'Inactive for') };
    },
    async preview(h, p, now) {
      const items = [];
      const live = [...(await h.runningCwds()), ...(await h.runningExes())];
      const prune = (names) => ['(', ...names.flatMap((n, i) => (i ? ['-o', '-name', n] : ['-name', n])), ')', '-prune'];
      let skipped = 0;
      for (const root of p.roots) {
        const r = await h.exec('find', [root, '-xdev', ...prune(SKIP.filter((n) => n !== name)), '-o', '-type', 'd', '-name', name, '-prune', '-print0'], { allowFail: true });
        for (const dir of r.stdout.split('\0').filter(Boolean)) {
          const project = path.posix.dirname(dir);
          const recent = await h.exec('find', [project, '-xdev', ...prune(SKIP), '-o', '-type', 'f', '-mtime', `-${p.inactiveDays}`, '-print', '-quit'], { allowFail: true });
          if (recent.stdout.trim()) continue;
          if (live.some((d) => d === project || d.startsWith(project + '/'))) { skipped++; continue; } // a running app uses it
          items.push({ path: dir, within: root, label: path.posix.relative(root, project) || '.', note: root });
        }
      }
      const res = await withSizes(h, items);
      return { ...res, note: skipped ? `${skipped} inactive project(s) with a running app are not listed.` : null };
    },
  };
}

// Volumes no container references (Docker's own RefCount, re-checked against all containers). Deleting one that is in
// use fails in Docker, so a container created meanwhile keeps its volume.
async function unusedVolumes(h, now, { anonymous, olderThanDays }) {
  const [df, containers] = await Promise.all([h.docker('GET', '/system/df?type=volume'), h.docker('GET', '/containers/json?all=1')]);
  const used = new Set(containers.flatMap((c) => (c.Mounts ?? []).filter((m) => m.Type === 'volume').map((m) => m.Name)));
  const items = (df.Volumes ?? []).filter((v) => {
    const anon = /^[0-9a-f]{64}$/.test(v.Name) || v.Labels?.['com.docker.volume.anonymous'] !== undefined;
    return anon === anonymous && !used.has(v.Name) && (v.UsageData?.RefCount ?? 1) === 0 && Date.parse(v.CreatedAt) < now - olderThanDays * DAY;
  }).map((v) => {
    const project = v.Labels?.['com.docker.compose.project'];
    return { id: v.Name, path: v.Name, label: anonymous ? v.Name.slice(0, 12) : v.Name, bytes: Math.max(0, v.UsageData?.Size ?? 0), note: [project && `compose ${project}`, `created ${String(v.CreatedAt).slice(0, 10)}`].filter(Boolean).join(' · ') };
  });
  return { items, bytes: sum(items) };
}

async function withSizes(h, items) {
  const s = await h.sizes(items.map((i) => i.path));
  for (const i of items) i.bytes = s.get(i.path) ?? 0;
  return { items, bytes: sum(items) };
}

async function capped(h, max, where) {
  const items = [];
  for (const home of await h.homes()) {
    const it = where(home);
    if (!(await h.exists(it.path))) continue;
    const bytes = await h.size(it.path);
    if (bytes > max) items.push({ ...it, label: it.path, bytes });
  }
  return { items, bytes: sum(items) };
}

// HOST_CONTROL=docker runs only the Docker rules; off runs none. A few rules exist on Linux only.
function unavailable(h, kind) {
  if (h.mode === 'off') return 'Disk cleanup is off on this machine (HOST_CONTROL=off in /etc/admin-hub/hub.env)';
  if (h.mode === 'docker' && !kind.docker) return 'Only Docker rules run here (HOST_CONTROL=docker in /etc/admin-hub/hub.env)';
  if (kind.linux && h.platform === 'darwin') return `Not on macOS: ${kind.linux}`;
  return null;
}

export async function preview(h, rule, now = Date.now()) {
  const started = Date.now();
  const off = unavailable(h, KINDS[rule.kind]);
  if (off) return { items: [], bytes: 0, error: off, at: new Date().toISOString() };
  try {
    const r = await KINDS[rule.kind].preview(h, rule.params, now);
    return { ...r, at: new Date().toISOString(), ms: Date.now() - started };
  } catch (e) {
    return { items: [], bytes: 0, error: e.message, at: new Date().toISOString() };
  }
}

// Deletes what preview() lists now (recomputed at run time). `only` limits it to chosen paths (manual rules).
export async function execute(h, rule, { now = Date.now(), only = null } = {}) {
  const kind = KINDS[rule.kind];
  const off = unavailable(h, kind);
  if (off) return { rule: rule.id, name: rule.name, ok: true, freedBytes: 0, plannedBytes: 0, removed: [], errors: [], skipped: off };
  const before = await h.availBytes();
  const errors = [], removed = [];
  let planned = 0;
  if (kind.runAll) {
    const pv = await kind.preview(h, rule.params, now);
    planned = pv.bytes;
    if (pv.items.length) {
      try { await kind.runAll(h, rule.params); removed.push(...pv.items.map((i) => i.label)); } catch (e) { errors.push(e.message); }
    }
  } else {
    const pv = await kind.preview(h, rule.params, now);
    const items = only ? pv.items.filter((i) => only.includes(i.path)) : pv.items;
    if (only && items.length !== only.length) errors.push(`${only.length - items.length} chosen item(s) no longer qualify and were kept`);
    planned = sum(items);
    for (const i of items) {
      try {
        if (kind.remove) await kind.remove(h, i);
        else await h.remove(i.path, i.within);
        removed.push(i.label);
      } catch (e) { errors.push(`${i.label}: ${e.message}`); }
    }
  }
  const freed = Math.max(0, (await h.availBytes()) - before);
  return { rule: rule.id, name: rule.name, ok: !errors.length, freedBytes: freed, plannedBytes: planned, removed, errors };
}
