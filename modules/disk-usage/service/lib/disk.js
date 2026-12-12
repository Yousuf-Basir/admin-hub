// Disk usage settings, scanning, metrics and the generated home dashboard.
import * as fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { sourceId } from './additional.js';
import { quotaId } from './quota.js';

const COLOR = /^#[0-9a-f]{6}$/i;
const MAC = process.platform === 'darwin';
// Fresh-install settings (changed on the Settings tab).
export const DEFAULTS = {
  categories: MAC
    ? [{ name: 'Applications', color: '#3b82f6', paths: ['/Applications'] }, { name: 'Homebrew', color: '#a855f7', paths: ['/opt/homebrew'] }]
    : [{ name: 'Docker data', color: '#3b82f6', paths: ['/var/lib/docker', '/var/lib/containerd'] }],
  otherColor: '#eab308',
  freeColor: '#ffffff',
  scanMinutes: 30,
  additionalDisks: [],
  quotaSources: [],
  network: { interface: MAC ? 'en0' : 'eth0', speedMbps: 1000 },
};

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

export function validate(input) {
  const s = { ...structuredClone(DEFAULTS), ...input, network: { ...DEFAULTS.network, ...input.network } };
  if (!Array.isArray(s.categories) || s.categories.length > 12) throw bad('Up to 12 categories');
  const names = new Set(), seen = new Map();
  s.categories = s.categories.map((c) => {
    const name = String(c?.name ?? '').trim();
    if (!name || name.length > 40 || /["\\\n]/.test(name)) throw bad('Each category needs a name (up to 40 characters, no quotes)');
    if (['other', 'free space'].includes(name.toLowerCase())) throw bad(`"${name}" is reserved`);
    if (names.has(name.toLowerCase())) throw bad(`Duplicate category "${name}"`);
    names.add(name.toLowerCase());
    const color = String(c.color ?? '').trim();
    if (!COLOR.test(color)) throw bad(`${name}: colour must look like #22c55e`);
    const paths = [...new Set((Array.isArray(c.paths) ? c.paths : []).map((p) => path.posix.normalize(String(p).trim()).replace(/\/+$/, '') || '/').filter((p) => p !== '.'))];
    if (!paths.length || paths.length > 20) throw bad(`${name}: add 1 to 20 folders`);
    for (const p of paths) {
      if (!p.startsWith('/') || p === '/') throw bad(`${name}: "${p}" must be an absolute folder other than /`);
      for (const [q, other] of seen) {
        if (p === q || p.startsWith(q + '/') || q.startsWith(p + '/')) throw bad(`"${p}" (${name}) overlaps "${q}" (${other}); a folder can only be counted once`);
      }
      seen.set(p, name);
    }
    return { name, color: color.toLowerCase(), paths };
  });
  for (const k of ['otherColor', 'freeColor']) if (!COLOR.test(s[k])) throw bad('Colours must look like #22c55e');
  s.scanMinutes = Number(s.scanMinutes);
  if (!Number.isInteger(s.scanMinutes) || s.scanMinutes < 5 || s.scanMinutes > 1440) throw bad('Scan every 5 to 1440 minutes');
  s.network.interface = String(s.network.interface ?? '').trim();
  if (!/^[A-Za-z0-9._:-]{1,32}$/.test(s.network.interface)) throw bad('Network interface name looks wrong (e.g. eth0, ens3)');
  s.network.speedMbps = Number(s.network.speedMbps);
  if (!(s.network.speedMbps > 0 && s.network.speedMbps <= 400000)) throw bad('Network speed must be in Mbps, e.g. 1000');
  if (!Array.isArray(s.additionalDisks) || s.additionalDisks.length > 4) throw bad('Up to four additional disks');
  const sources = new Set();
  const additionalDisks = s.additionalDisks.map((disk) => {
    const name = String(disk?.name ?? '').trim(), source = String(disk?.source ?? ''), color = String(disk?.color ?? '');
    if (!name || name.length > 40 || /[\x00-\x1f]/.test(name)) throw bad('Each additional disk needs a name (up to 40 characters)');
    if (!sourceId.test(source) || sources.has(source)) throw bad('Select a different approved source for each additional disk');
    if (!COLOR.test(color)) throw bad('Additional disk colours must look like #22c55e');
    sources.add(source);
    return { name, source, color: color.toLowerCase() };
  });
  if (!Array.isArray(s.quotaSources) || s.quotaSources.length > 4 || s.quotaSources.some((id) => typeof id !== 'string' || !quotaId.test(id)) || new Set(s.quotaSources).size !== s.quotaSources.length) throw bad('Select up to four distinct AI quota sources');
  return { categories: s.categories, otherColor: s.otherColor.toLowerCase(), freeColor: s.freeColor.toLowerCase(), scanMinutes: s.scanMinutes, network: s.network, additionalDisks, quotaSources: s.quotaSources };
}

export function createSettings(file) {
  let current;
  return {
    get() {
      if (!current) {
        try { current = validate(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (e) { if (e.code !== 'ENOENT') throw e; current = validate({}); }
      }
      return current;
    },
    save(input) {
      const s = validate(input);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(s, null, 2), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
      current = s;
      return s;
    },
  };
}

// One `du` over every folder (inside hostRoot), so files hardlinked between
// folders count once. -x keeps it on each folder's own filesystem. GNU du (Linux) reports bytes and NUL-separated
// records; BSD du (macOS) reports KiB, one line each.
export function scan(settings, { hostRoot = '/', du = 'du', platform = process.platform } = {}) {
  const gnu = platform !== 'darwin';
  const byPath = new Map();
  const missing = [];
  for (const c of settings.categories) for (const p of c.paths) {
    if (fs.existsSync(path.join(hostRoot, p))) byPath.set(path.join(hostRoot, p), c.name); else missing.push(p);
  }
  const started = Date.now();
  if (!byPath.size) return Promise.resolve({ sizes: Object.fromEntries(settings.categories.map((c) => [c.name, 0])), missing, at: started, durationMs: 0 });
  return new Promise((resolve, reject) => {
    const child = spawn('nice', ['-n', '19', du, '-x', '-s', ...(gnu ? ['-B1', '--null'] : ['-k']), ...byPath.keys()], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      const sizes = Object.fromEntries(settings.categories.map((c) => [c.name, 0]));
      for (const rec of out.split(gnu ? '\0' : '\n')) {
        const tab = rec.indexOf('\t');
        if (tab < 0) continue;
        const name = byPath.get(rec.slice(tab + 1));
        if (name !== undefined) sizes[name] += Number(rec.slice(0, tab)) * (gnu ? 1 : 1024);
      }
      // du exits 1 when some files vanish or cannot be read mid-scan; keep the totals but report it.
      if (code !== 0 && !out) return reject(new Error(`du failed: ${err.trim().split('\n').at(-1) ?? code}`));
      resolve({ sizes, missing, at: started, durationMs: Date.now() - started, warnings: code !== 0 ? err.trim().split('\n').slice(-3) : [] });
    });
  });
}

export function metrics(result) {
  if (!result) return '';
  const esc = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return [
    '# HELP host_disk_category_allocated_bytes Allocated bytes by category (Disk usage settings).',
    '# TYPE host_disk_category_allocated_bytes gauge',
    ...Object.entries(result.sizes).map(([n, b]) => `host_disk_category_allocated_bytes{category="${esc(n)}"} ${b}`),
    '# HELP host_disk_scan_timestamp_seconds Unix time of the last successful category scan.',
    '# TYPE host_disk_scan_timestamp_seconds gauge',
    `host_disk_scan_timestamp_seconds ${Math.floor(result.at / 1000)}`,
    '',
  ].join('\n');
}

// Home dashboard: CPU/RAM/network gauges + a donut with one slice per category, Other and Free.
export function dashboard(settings, base, disabled = new Set(), quotaSources = {}) {
  const d = structuredClone(base);
  const [cpu, ram, net, pie] = d.panels;
  const mbps = settings.network.speedMbps * 1e6;
  net.targets = net.targets.map((t) => ({ ...t, expr: t.expr.replace('$IFACE', settings.network.interface) }));
  net.title = `Network (${settings.network.interface})`;
  net.description = `${settings.network.interface} receive and transmit rates in bits per second, from the latest two samples (~2 seconds). Gauge scale: configured ${settings.network.speedMbps} Mbps per direction, not measured line speed.`;
  Object.assign(net.fieldConfig.defaults, { max: mbps });
  net.fieldConfig.defaults.thresholds.steps = [{ color: 'green', value: null }, { color: '#EAB839', value: 0.7 * mbps }, { color: 'red', value: 0.9 * mbps }];
  pie.gridPos.y = 0;
  d.panels = [pie];
  let resourceY = pie.gridPos.h;
  const fs_ = 'job="node",mountpoint="/"';
  const q = (refId, expr, legend) => ({ refId, datasource: { type: 'prometheus', uid: 'prometheus' }, expr, legendFormat: legend, instant: true, range: false });
  const ref = (i) => String.fromCharCode(65 + i);
  pie.targets = [
    ...settings.categories.map((c, i) => q(ref(i), `sum(host_disk_category_allocated_bytes{category="${c.name}"})`, c.name)),
    q(ref(settings.categories.length), `clamp_min(sum(node_filesystem_size_bytes{${fs_}} - node_filesystem_free_bytes{${fs_}}) - sum(host_disk_category_allocated_bytes or vector(0)), 0)`, 'Other'),
    q(ref(settings.categories.length + 1), `sum(node_filesystem_avail_bytes{${fs_}})`, 'Free space'),
  ];
  const color = (name, c) => ({ matcher: { id: 'byName', options: name }, properties: [{ id: 'color', value: { mode: 'fixed', fixedColor: c } }] });
  pie.fieldConfig.overrides = [...settings.categories.map((c) => color(c.name, c.color)), color('Other', settings.otherColor), color('Free space', settings.freeColor)];
  pie.description = [
    'Root filesystem, matching df. Categories (Disk usage → Settings):',
    ...settings.categories.map((c) => `${c.name} = ${c.paths.join(', ')}.`),
    `Hardlinked files count once. Other = remaining used space plus change since the last scan. Category sizes refresh every ${settings.scanMinutes} minutes; Free space is live.`,
  ].join(' ');
  if (settings.additionalDisks.length) {
    pie.type = 'yousufbasir-diskrings-panel';
    const outer = pie.targets.map(({ refId, legendFormat }, i) => ({ refId, name: legendFormat, color: pie.fieldConfig.overrides[i].properties[0].value.fixedColor }));
    const rings = settings.additionalDisks.map(({ name, source, color }, i) => {
      const used = ref(14 + i * 2), free = ref(15 + i * 2);
      pie.targets.push(q(used, `hub_additional_disk_used_bytes{source="${source}"}`, `${name} used`), q(free, `hub_additional_disk_available_bytes{source="${source}"}`, `${name} available`));
      return { name, used, free, color };
    });
    pie.options = { outer, rings };
    pie.description += ' Inner rings show used and available space for each additional filesystem independently.';
  }
  // Shortcuts to the pages that act on what this dashboard shows (top bar and the donut's link menu).
  const link = (title, url, icon) => ({ title, url, icon, type: 'link', asDropdown: false, includeVars: false, keepTime: false, targetBlank: false, tooltip: '', tags: [] });
  const on = (m) => !disabled.has(m);
  d.links = [on('hosted-apps') && link('Hosted apps', '/d/hosted-apps', 'bolt'), on('media-cleanup') && link('Media Manager', '/a/yousufbasir-mediacleanup-app', 'external link'), link('Disk usage settings', '/a/yousufbasir-diskusage-app', 'dashboard')].filter(Boolean);
  pie.links = [on('media-cleanup') && { title: 'Media Manager', url: '/a/yousufbasir-mediacleanup-app' }, { title: 'Disk usage settings', url: '/a/yousufbasir-diskusage-app' }].filter(Boolean);
  if (settings.quotaSources.length) {
    const targets = [];
    const quota = settings.quotaSources.map((id) => {
      const source = Object.hasOwn(quotaSources, id) ? quotaSources[id] : null;
      const budget = source?.type === 'openrouter';
      const queryRefs = (name, metrics) => {
        const refs = {};
        for (const [key, metric] of Object.entries(metrics)) {
          const i = targets.length;
          const r = i < 26 ? ref(i) : `A${ref(i - 26)}`;
          targets.push(q(r, `hub_ai_quota_${metric}{source="${id}",window="${name}"}`, `${id} ${name} ${metric}`));
          refs[key] = r;
        }
        return refs;
      };
      const windows = (budget ? ['budget'] : ['session', 'weekly']).map((name) => ({ name, ...queryRefs(name, {
        remaining: 'remaining_percent', reset: 'reset_seconds', checked: 'checked_seconds',
        ...(budget ? { usedUsd: 'used_usd', remainingUsd: 'remaining_usd', limitUsd: 'limit_usd', cadence: 'cadence' } : {}),
      }) }));
      const account = budget ? queryRefs('account', { total: 'limit_usd', used: 'used_usd', checked: 'checked_seconds' }) : undefined;
      return { id, name: source?.label ?? id, sessionLimit: source?.sessionLimit, windows, account };
    });
    d.panels.push({ id: 5, title: 'AI usage limits', type: 'yousufbasir-diskrings-panel', datasource: pie.datasource,
      gridPos: { x: 0, y: pie.gridPos.y + pie.gridPos.h, w: 24, h: 12 }, targets, options: { quota },
      description: 'Colored arcs are used quota; light gray is remaining. Reset times are in Bangladesh time. Missing windows are not estimated.',
      links: [{ title: 'AI usage settings', url: '/a/yousufbasir-diskusage-app#ai-usage-limits' }] });
    resourceY += d.panels.at(-1).gridPos.h;
  }
  for (const panel of [cpu, ram, net]) { panel.gridPos.y = resourceY; d.panels.push(panel); }
  return d;
}
