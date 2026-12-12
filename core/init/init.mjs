// Admin hub setup, run by hubd (as root) before it starts anything. Also runnable alone:
//   node core/init/init.mjs            (reads HUB_ENV, default /etc/admin-hub/hub.env)
// Idempotent: creates only what is missing and never overwrites a secret.
//  - secrets/: Grafana admin password, Pocket ID key, one service token per module page, and any extra
//    secrets a module declares. Owners: the process that reads it; Grafana's user can read module tokens.
//  - data/<module>/ owned by the user the module runs as; state/tmp/<module>/ for its temp files.
//  - data/runtime/: generated Grafana config (unsigned-plugin allowlist, app provisioning with service
//    URLs and tokens), dashboards folders, Prometheus config (scrape jobs + alert rules).
// Module contract: modules/<id>/module.json, see templates/module/README.md.
import * as fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const generators = {
  password: () => randomBytes(18).toString('base64url'),
  hex32: () => randomBytes(32).toString('hex'),
  base64_32: () => randomBytes(32).toString('base64'),
  empty: () => '',
};

// Plugin ids shipped inside the pinned Grafana (data/plugins-bundled/*/plugin.json); empty if Grafana is not fetched.
function bundledPlugins(cfg) {
  const v = cfg.vendor?.grafana;
  if (!v) return [];
  const dir = path.join(cfg.vendorDir, `grafana-${v}`, 'data', 'plugins-bundled');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.flatMap((n) => { try { return [JSON.parse(fs.readFileSync(path.join(dir, n, 'plugin.json'), 'utf8')).id]; } catch { return []; } }).sort();
}

export function init(cfg, { log = (...a) => console.log('[init]', ...a) } = {}) {
  const chown = (p, u, g) => { if (cfg.root) fs.chownSync(p, u, g); };
  // Every file in a component's folder belongs to the account it runs as (moved from Docker, or the component got
  // its own account): re-own whatever does not. Does not follow symlinks.
  const chownTree = (p, u, g) => {
    if (!cfg.root) return;
    let n = 0;
    const walk = (q) => {
      const s = fs.lstatSync(q);
      if (s.uid !== u || s.gid !== g) { fs.lchownSync(q, u, g); n += 1; }
      if (s.isDirectory()) for (const e of fs.readdirSync(q)) walk(path.join(q, e));
    };
    walk(p);
    if (n) log(`gave ${n} files in ${p} to ${u}:${g}`);
  };
  const dir = (p, uid = 0, gid = 0, mode = 0o750, { tree = false } = {}) => {
    fs.mkdirSync(p, { recursive: true });
    if (tree) chownTree(p, uid, gid); else chown(p, uid, gid);
    fs.chmodSync(p, mode);
  };
  // Create a secret if missing; always (re)apply owner and mode.
  const secret = (rel, { kind = 'hex32', uid = 0, gid = 0, mode = 0o440 } = {}) => {
    const p = path.join(cfg.secrets, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (!fs.existsSync(p)) {
      fs.writeFileSync(p, generators[kind](), { mode: 0o600, flag: 'wx' });
      log('created secret', rel);
    }
    chown(p, uid, gid);
    fs.chmodSync(p, mode);
  };
  const write = (p, text, mode = 0o644) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (!fs.existsSync(p) || fs.readFileSync(p, 'utf8') !== text) fs.writeFileSync(p, text, { mode });
    fs.chmodSync(p, mode);
  };
  const hub = cfg.users.hub;

  // --- folders and core secrets ------------------------------------------------------------
  dir(cfg.state, 0, 0, 0o755);
  dir(cfg.data, 0, 0, 0o755);
  // 751: each module reaches only its own token by name.
  dir(cfg.secrets, 0, hub.gid, 0o751);
  dir(path.join(cfg.secrets, 'modules'), 0, hub.gid, 0o751);
  secret('grafana_admin_password', { kind: 'password', uid: hub.uid, gid: hub.gid, mode: 0o400 });
  // Placeholder until the Pocket ID client is created (README, "Passkey sign-in").
  secret('grafana_oauth_client_secret', { kind: 'empty', uid: hub.uid, gid: hub.gid, mode: 0o400 });
  const pid = cfg.users.pocketId;
  secret('pocket_id_encryption_key', { kind: 'base64_32', uid: pid.uid, gid: pid.gid, mode: 0o400 });
  // Pocket ID admin API key for `admin-hub sso` (root reads it; Pocket ID loads it at start).
  secret('pocket_id_api_key', { kind: 'hex32', uid: pid.uid, gid: pid.gid, mode: 0o400 });
  dir(path.join(cfg.data, 'grafana'), hub.uid, hub.gid, 0o750, { tree: true });
  dir(path.join(cfg.data, 'prometheus'), hub.uid, hub.gid, 0o750, { tree: true });
  dir(path.join(cfg.data, 'pocket-id'), pid.uid, pid.gid, 0o700, { tree: true });
  dir(cfg.runtime, 0, 0, 0o755);
  dir(path.join(cfg.runtime, 'dashboards'), 0, 0, 0o755);
  dir(path.join(cfg.state, 'tmp'), 0, 0, 0o755);
  // Pocket ID reads ./data relative to its working folder.
  dir(path.join(cfg.runtime, 'pocket-id'), 0, 0, 0o755);
  const link = path.join(cfg.runtime, 'pocket-id', 'data');
  if (!fs.existsSync(link)) { fs.rmSync(link, { force: true }); fs.symlinkSync(path.join(cfg.data, 'pocket-id'), link); }

  for (const m of cfg.modules) {
    const { uid, gid } = m.user;
    dir(path.join(cfg.data, m.id), uid, gid, 0o700, { tree: true });
    dir(path.join(cfg.state, 'tmp', m.id), uid, gid, 0o700);
    // Read by the module (owner) and by Grafana (group).
    if (m.plugin) secret(`modules/${m.id}.token`, { uid, gid: hub.gid, mode: 0o440 });
    for (const s of m.secrets ?? []) secret(s.file, { kind: s.kind, uid, gid, mode: parseInt(s.mode ?? '400', 8) });
    if (m.dashboardsWritable) dir(path.join(cfg.runtime, 'dashboards', m.id), uid, gid, 0o755, { tree: true });
  }

  // --- Grafana -----------------------------------------------------------------------------
  const plugins = cfg.modules.filter((m) => m.plugin);
  // Secrets as $__file{} references (Grafana reads them; *__FILE env variables only work in its Docker image).
  // Grafana starts a backend process for every bundled data source (~25-35 MB each, 13 of them); the hub uses
  // Prometheus only. GRAFANA_KEEP_PLUGINS (comma list in hub.env) keeps more, e.g. loki,grafana-postgresql-datasource.
  const keep = new Set(['prometheus', ...String(cfg.env.GRAFANA_KEEP_PLUGINS ?? '').split(',').map((x) => x.trim()).filter(Boolean)]);
  const bundled = bundledPlugins(cfg).filter((id) => !keep.has(id));
  write(path.join(cfg.runtime, 'grafana/grafana.ini'), [
    '# Generated by core/init/init.mjs on every start; edit modules instead.',
    '[security]', `admin_password = $__file{${cfg.secrets}/grafana_admin_password}`,
    '[auth.generic_oauth]', `client_secret = $__file{${cfg.secrets}/grafana_oauth_client_secret}`,
    '[plugins]', `allow_loading_unsigned_plugins = ${cfg.modules.flatMap((m) => [m.plugin, m.panelPlugin]).filter(Boolean).join(',')}`,
    `disable_plugins = ${bundled.join(',')}`,
  ].join('\n') + '\n');
  const prov = path.join(cfg.runtime, 'grafana/provisioning');
  fs.rmSync(prov, { recursive: true, force: true });
  for (const d of ['plugins', 'alerting', 'dashboards', 'datasources']) fs.mkdirSync(path.join(prov, d), { recursive: true });
  write(path.join(prov, 'datasources/prometheus.yml'), [
    'apiVersion: 1', 'datasources:', '  - name: Prometheus', '    uid: prometheus', '    type: prometheus', '    access: proxy',
    `    url: http://127.0.0.1:${cfg.ports.prometheus}`, '    isDefault: true', '    editable: false', '    jsonData:', '      timeInterval: 30s',
  ].join('\n') + '\n');
  write(path.join(prov, 'dashboards/modules.yml'), [
    'apiVersion: 1', 'providers:', '  # Dashboards shipped or generated by modules (data/runtime/dashboards/<module>/).', '  - name: Modules', '    type: file',
    '    disableDeletion: true', '    updateIntervalSeconds: 10', '    options:', `      path: ${path.join(cfg.runtime, 'dashboards')}`,
  ].join('\n') + '\n');
  // Each page's proxy route is {{ .JsonData.serviceUrl }}/api with the module token as a header.
  write(path.join(prov, 'plugins/modules.yml'), ['apiVersion: 1', 'apps:', ...plugins.flatMap((m) => [
    `  - type: ${m.plugin}`, '    org_id: 1', '    disabled: false',
    '    jsonData:', `      serviceUrl: http://127.0.0.1:${m.port}`,
    '    secureJsonData:', `      serviceToken: $__file{${cfg.secrets}/modules/${m.id}.token}`,
  ])].join('\n') + '\n');

  // --- Prometheus ---------------------------------------------------------------------------
  const target = (port) => `      - targets: ['127.0.0.1:${port}']`;
  const jobs = [
    '  - job_name: prometheus', '    static_configs:', target(cfg.ports.prometheus),
    ...(cfg.nodeExporter ? ['  - job_name: node', '    static_configs:', target(cfg.ports.nodeExporter),
      '  - job_name: node-fast', '    scrape_interval: 2s', '    scrape_timeout: 1s',
      "    params: { 'collect[]': [cpu, meminfo, netdev] }", '    static_configs:', target(cfg.ports.nodeExporter),
      '    metric_relabel_configs:', '      - source_labels: [__name__]', '        action: keep',
      '        regex: node_cpu_seconds_total|node_memory_(MemTotal|MemFree|Buffers|Cached|SReclaimable|Shmem|total|free|inactive|purgeable)_bytes|node_network_(receive|transmit)_bytes_total'] : []),
    ...cfg.modules.filter((m) => m.metrics).flatMap((m) => [`  - job_name: ${m.id}`, `    metrics_path: ${m.metrics.path ?? '/metrics'}`, '    static_configs:', target(m.port)]),
  ];
  write(path.join(cfg.runtime, 'prometheus/prometheus.yml'), ['# Generated by core/init/init.mjs.', 'global:', '  scrape_interval: 30s', '  scrape_timeout: 10s', '  evaluation_interval: 30s',
    'rule_files:', '  - rules/*.yml', 'scrape_configs:', ...jobs].join('\n') + '\n');
  const rules = path.join(cfg.runtime, 'prometheus/rules');
  fs.rmSync(rules, { recursive: true, force: true });
  fs.mkdirSync(rules, { recursive: true });
  fs.copyFileSync(path.join(cfg.home, 'core/prometheus/rules.yml'), path.join(rules, 'core.yml'));
  for (const m of cfg.modules) {
    const f = path.join(m.dir, 'prometheus-rules.yml');
    if (fs.existsSync(f)) fs.copyFileSync(f, path.join(rules, `${m.id}.yml`));
  }
  for (const p of [path.join(cfg.runtime, 'grafana'), path.join(cfg.runtime, 'prometheus'), prov, rules]) fs.chmodSync(p, 0o755);
  for (const f of fs.readdirSync(rules)) fs.chmodSync(path.join(rules, f), 0o644);
  for (const d of fs.readdirSync(prov)) {
    fs.chmodSync(path.join(prov, d), 0o755);
    for (const f of fs.readdirSync(path.join(prov, d))) fs.chmodSync(path.join(prov, d, f), 0o644);
  }

  log(`ready: modules ${cfg.modules.map((m) => m.id).join(', ') || '(none)'}`);
}

// CLI: node core/init/init.mjs
if (import.meta.url === `file://${process.argv[1]}`) {
  const { loadConfig, parseEnv } = await import('../hubd/lib/config.mjs');
  const envFile = process.env.HUB_ENV ?? '/etc/admin-hub/hub.env';
  const env = fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, 'utf8')) : {};
  init(loadConfig({ home: path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..'), env }));
}
