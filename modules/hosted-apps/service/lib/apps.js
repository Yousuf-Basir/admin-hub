// Hosted apps: discover sites from nginx, settings, probes, Prometheus metrics, dashboard.
import { defaultProjectRoots } from './portable.js';
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';

// Sites from server_name in sites-enabled/, conf.d/ and servers/ (Homebrew's nginx) (comments ignored): https if that server
// block listens on 443; local ports it proxies to (proxy_pass to 127.0.0.1/localhost, or an upstream).
function servers(dir) {
  const hosts = new Map();
  for (const sub of ['sites-enabled', 'conf.d', 'servers']) {
    let names = [];
    try { names = fs.readdirSync(path.join(dir, sub)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    for (const f of names) {
      if (sub !== 'sites-enabled' && !f.endsWith('.conf')) continue;
      let text;
      try { text = fs.readFileSync(path.join(dir, sub, f), 'utf8').replace(/#.*$/gm, ''); } catch { continue; } // dangling symlink, folder
      const upstreams = new Map([...text.matchAll(/\bupstream\s+(\S+)\s*\{([^}]*)\}/g)].map(([, n, body]) => [n, [...body.matchAll(/\bserver\s+(?:127\.0\.0\.1|localhost|\[::1\])?:(\d+)/g)].map((m) => Number(m[1]))]));
      for (const block of text.split(/\bserver\s*\{/).slice(1)) {
        const https = /\blisten\s[^;]*\b443\b/.test(block);
        const ports = new Set();
        for (const [, target] of block.matchAll(/\bproxy_pass\s+https?:\/\/([^/;\s]+)/g)) {
          const local = /^(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0):(\d+)$/.exec(target);
          if (local) ports.add(Number(local[1]));
          else for (const p of upstreams.get(target) ?? []) ports.add(p);
        }
        for (const [, list] of block.matchAll(/\bserver_name\s+([^;]+);/g)) {
          for (const raw of list.split(/\s+/)) {
            const h = raw.toLowerCase();
            if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h) || /^[\d.]+$/.test(h)) continue;
            const s = hosts.get(h) ?? { https: false, ports: new Set() };
            s.https ||= https;
            for (const p of ports) s.ports.add(p);
            hosts.set(h, s);
          }
        }
      }
    }
  }
  // www.<host> is skipped when <host> exists.
  return [...hosts].filter(([h]) => !(h.startsWith('www.') && hosts.has(h.slice(4))))
    .map(([h, s]) => ({ url: `${s.https ? 'https' : 'http'}://${h}/`, ports: [...s.ports].sort((x, y) => x - y) }))
    .sort((x, y) => x.url.localeCompare(y.url));
}

export const discover = (dir) => servers(dir).map((s) => s.url);
export const sitePorts = (dir) => new Map(servers(dir).map((s) => [s.url, s.ports]));

function checkUrl(u) {
  let x;
  try { x = new URL(u); } catch { throw Object.assign(new Error(`Not a URL: ${u}`), { status: 400 }); }
  if (!['http:', 'https:'].includes(x.protocol)) throw Object.assign(new Error(`Only http and https URLs: ${u}`), { status: 400 });
  return x.href;
}

export function validate(s = {}) {
  const names = {};
  for (const [u, n] of Object.entries(s.names ?? {})) {
    const name = String(n).trim().slice(0, 60);
    if (name) names[checkUrl(u)] = name;
  }
  const interval = Number(s.intervalSeconds ?? 60);
  if (!Number.isInteger(interval) || interval < 15 || interval > 3600) throw Object.assign(new Error('Check interval must be 15 to 3600 seconds'), { status: 400 });
  return {
    names,
    hidden: [...new Set((s.hidden ?? []).map(checkUrl))],
    extra: [...new Set((s.extra ?? []).map(checkUrl))].slice(0, 100),
    intervalSeconds: interval,
    projectRoots: projectRoots(s.projectRoots),
  };
}

// Folders whose sub-folders are listed on the Projects tab (not / or a system folder).
function projectRoots(v) {
  const list = (Array.isArray(v) ? v : defaultProjectRoots()).map((r) => String(r).trim().replace(/\/+$/, '')).filter(Boolean);
  const system = ['/', '/etc', '/usr', '/var', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/proc', '/sys', '/dev', '/run', '/tmp', '/var/lib', '/var/log',
    '/System', '/Library', '/Applications', '/Users', '/private', '/Volumes'];
  for (const r of list) if (!path.isAbsolute(r) || path.posix.normalize(r) !== r || system.includes(r)) throw Object.assign(new Error(`Project folder "${r}" must be an absolute path and not a system folder`), { status: 400 });
  return [...new Set(list)].slice(0, 20);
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
      return (current = s);
    },
  };
}

export function listApps(settings, discovered) {
  const all = [...discovered.map((url) => [url, 'nginx']), ...settings.extra.filter((u) => !discovered.includes(u)).map((url) => [url, 'manual'])];
  return all.map(([url, source]) => ({ url, source, name: settings.names[url] ?? new URL(url).host, hidden: settings.hidden.includes(url) }));
}

function certExpiry(u, timeoutMs) {
  return new Promise((resolve) => {
    const s = tls.connect({ host: u.hostname, port: Number(u.port || 443), servername: u.hostname, timeout: timeoutMs }, () => {
      const t = Date.parse(s.getPeerCertificate().valid_to);
      s.end(); resolve(Number.isFinite(t) ? t / 1000 : null);
    });
    s.on('error', () => resolve(null));
    s.on('timeout', () => { s.destroy(); resolve(null); });
  });
}

// Up = the server answered with a status below 500 (a login page or 401 still means it is running).
export async function probe(url, { timeoutMs = 10000 } = {}) {
  const started = performance.now();
  try {
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'admin-hub-hosted-apps' } });
    await r.body?.cancel();
    const seconds = (performance.now() - started) / 1000;
    const u = new URL(url);
    return { up: r.status < 500, status: r.status, seconds, certExpiry: u.protocol === 'https:' ? await certExpiry(u, timeoutMs) : null, error: r.status >= 500 ? `HTTP ${r.status}` : null };
  } catch (e) {
    return { up: false, status: 0, seconds: (performance.now() - started) / 1000, certExpiry: null, error: e.name === 'TimeoutError' ? 'Timed out' : String(e.cause?.code ?? e.message) };
  }
}

const label = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

export function metrics(results) {
  const out = [];
  const series = (name, help, pick) => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    for (const r of results) { const v = pick(r); if (v != null) out.push(`${name}{app="${label(r.name)}",url="${label(r.url)}"} ${v}`); }
  };
  series('hosted_app_up', '1 if the app answered with a status below 500.', (r) => (r.up ? 1 : 0));
  series('hosted_app_http_status', 'HTTP status of the last check (0 = no answer).', (r) => r.status);
  series('hosted_app_response_seconds', 'Time to the response headers.', (r) => r.seconds.toFixed(3));
  series('hosted_app_cert_expiry_timestamp_seconds', 'When the TLS certificate expires.', (r) => r.certExpiry);
  return out.join('\n') + '\n';
}

export function processMetrics(processes) {
  const out = [];
  const series = (name, help, pick) => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    for (const p of processes) { const v = pick(p); if (v != null) out.push(`${name}{kind="${label(p.kind)}",name="${label(p.name)}"} ${v}`); }
  };
  series('hosted_process_up', '1 if the PM2 app, container or service is running.', (p) => (p.ok ? 1 : 0));
  series('hosted_process_failed', '1 if it crashed or failed (PM2 errored, container restarting/unhealthy/exited with an error, unit failed).', (p) => (p.failed ? 1 : 0));
  series('hosted_process_restarts', 'Restart count (PM2 and systemd).', (p) => p.restarts);
  return out.join('\n') + '\n';
}

const q = (refId, expr, legendFormat = '{{app}}', extra = {}) => ({ refId, expr, legendFormat, datasource: { type: 'prometheus', uid: 'prometheus' }, ...extra });

export function dashboard() {
  const table = (refId, expr) => q(refId, expr, '', { instant: true, format: 'table' });
  return {
    uid: 'hosted-apps', title: 'Hosted apps', tags: ['admin-hub'], editable: false, refresh: '1m', schemaVersion: 39,
    time: { from: 'now-24h', to: 'now' },
    links: [{ title: 'Hosted apps settings', type: 'link', url: '/a/yousufbasir-hostedapps-app', icon: 'dashboard' }, { title: 'Processes', type: 'link', url: '/a/yousufbasir-hostedapps-app?tab=processes', icon: 'bolt' }],
    panels: [
      {
        id: 1, type: 'table', title: 'Apps', gridPos: { x: 0, y: 0, w: 24, h: 12 },
        targets: [
          // max by (app, url): one row per app (drops __name__/job/instance so the queries merge).
          table('A', 'max by (app, url) (hosted_app_up)'),
          table('B', 'max by (app, url) (hosted_app_response_seconds)'),
          table('C', 'max by (app, url) ((hosted_app_cert_expiry_timestamp_seconds - time()) / 86400)'),
          table('D', 'max by (app, url) (avg_over_time(hosted_app_up[24h]) * 100)'),
          table('E', 'max by (app, url) (hosted_app_http_status)'),
        ],
        transformations: [
          { id: 'merge', options: {} },
          { id: 'organize', options: { excludeByName: { Time: true }, indexByName: { app: 0, 'Value #A': 1, 'Value #E': 2, 'Value #B': 3, 'Value #D': 4, 'Value #C': 5, url: 6 },
            renameByName: { app: 'App', 'Value #A': 'Status', 'Value #E': 'HTTP', 'Value #B': 'Response', 'Value #D': 'Uptime 24h', 'Value #C': 'Certificate' } } },
          { id: 'sortBy', options: { sort: [{ field: 'Status' }] } },
        ],
        fieldConfig: {
          defaults: { custom: { align: 'auto', cellOptions: { type: 'auto' } } },
          overrides: [
            { matcher: { id: 'byName', options: 'Status' }, properties: [{ id: 'mappings', value: [{ type: 'value', options: { 0: { text: 'Down', color: 'red' }, 1: { text: 'Up', color: 'green' } } }] }, { id: 'custom.cellOptions', value: { type: 'color-background', mode: 'basic' } }, { id: 'custom.width', value: 90 }] },
            { matcher: { id: 'byName', options: 'Response' }, properties: [{ id: 'unit', value: 's' }, { id: 'decimals', value: 0 }, { id: 'custom.width', value: 110 }, { id: 'thresholds', value: { mode: 'absolute', steps: [{ color: 'text', value: null }, { color: 'orange', value: 2 }, { color: 'red', value: 5 }] } }, { id: 'custom.cellOptions', value: { type: 'color-text' } }] },
            { matcher: { id: 'byName', options: 'Uptime 24h' }, properties: [{ id: 'unit', value: 'percent' }, { id: 'decimals', value: 1 }, { id: 'custom.width', value: 110 }, { id: 'thresholds', value: { mode: 'absolute', steps: [{ color: 'red', value: null }, { color: 'orange', value: 99 }, { color: 'green', value: 99.9 }] } }, { id: 'custom.cellOptions', value: { type: 'color-text' } }] },
            { matcher: { id: 'byName', options: 'App' }, properties: [{ id: 'custom.minWidth', value: 240 }, { id: 'links', value: [{ title: 'Open site', url: '${__data.fields.url}', targetBlank: true }] }] },
            { matcher: { id: 'byName', options: 'HTTP' }, properties: [{ id: 'custom.width', value: 80 }] },
            { matcher: { id: 'byName', options: 'url' }, properties: [{ id: 'custom.hidden', value: true }] },
            { matcher: { id: 'byName', options: 'Certificate' }, properties: [{ id: 'unit', value: 'suffix: days' }, { id: 'custom.width', value: 110 }, { id: 'decimals', value: 0 }, { id: 'thresholds', value: { mode: 'absolute', steps: [{ color: 'red', value: null }, { color: 'orange', value: 14 }, { color: 'green', value: 30 }] } }, { id: 'custom.cellOptions', value: { type: 'color-text' } }] },
          ],
        },
        options: { showHeader: true, cellHeight: 'sm' },
      },
      {
        id: 4, type: 'table', title: 'Processes', gridPos: { x: 0, y: 12, w: 24, h: 10 },
        targets: [
          table('A', 'max by (kind, name) (hosted_process_up + 2 * hosted_process_failed)'),
          table('B', 'max by (kind, name) (hosted_process_restarts)'),
          table('C', 'max by (kind, name) (increase(hosted_process_restarts[24h]))'),
        ],
        transformations: [
          { id: 'merge', options: {} },
          { id: 'organize', options: { excludeByName: { Time: true }, indexByName: { kind: 0, name: 1, 'Value #A': 2, 'Value #C': 3, 'Value #B': 4 },
            renameByName: { kind: 'Kind', name: 'Name', 'Value #A': 'State', 'Value #C': 'Restarts 24h', 'Value #B': 'Restarts' } } },
          { id: 'sortBy', options: { sort: [{ field: 'State', desc: true }] } },
        ],
        fieldConfig: {
          defaults: { custom: { align: 'auto', cellOptions: { type: 'auto' } } },
          overrides: [
            { matcher: { id: 'byName', options: 'State' }, properties: [{ id: 'mappings', value: [{ type: 'value', options: { 0: { text: 'Stopped', color: 'text' }, 1: { text: 'Running', color: 'green' }, 2: { text: 'Failed', color: 'red' }, 3: { text: 'Failed', color: 'red' } } }] }, { id: 'custom.cellOptions', value: { type: 'color-background', mode: 'basic' } }, { id: 'custom.width', value: 100 }] },
            { matcher: { id: 'byName', options: 'Restarts 24h' }, properties: [{ id: 'decimals', value: 0 }, { id: 'thresholds', value: { mode: 'absolute', steps: [{ color: 'text', value: null }, { color: 'orange', value: 1 }, { color: 'red', value: 5 }] } }, { id: 'custom.cellOptions', value: { type: 'color-text' } }, { id: 'custom.width', value: 120 }] },
            { matcher: { id: 'byName', options: 'Restarts' }, properties: [{ id: 'custom.width', value: 100 }] },
            { matcher: { id: 'byName', options: 'Kind' }, properties: [{ id: 'custom.width', value: 100 }] },
          ],
        },
        options: { showHeader: true, cellHeight: 'sm' },
      },
      {
        id: 2, type: 'state-timeline', title: 'Up / down', gridPos: { x: 0, y: 22, w: 24, h: 10 },
        targets: [q('A', 'hosted_app_up')],
        fieldConfig: { defaults: { mappings: [{ type: 'value', options: { 0: { text: 'Down', color: 'red' }, 1: { text: 'Up', color: 'green' } } }], custom: { fillOpacity: 80, lineWidth: 0 } }, overrides: [] },
        options: { showValue: 'never', mergeValues: true, rowHeight: 0.8, legend: { showLegend: false } },
      },
      {
        id: 3, type: 'timeseries', title: 'Response time', gridPos: { x: 0, y: 32, w: 24, h: 9 },
        targets: [q('A', 'hosted_app_response_seconds')],
        fieldConfig: { defaults: { unit: 's', custom: { lineWidth: 1, fillOpacity: 0, spanNulls: true } }, overrides: [] },
        options: { legend: { displayMode: 'list', placement: 'bottom' }, tooltip: { mode: 'multi', sort: 'desc' } },
      },
    ],
  };
}
