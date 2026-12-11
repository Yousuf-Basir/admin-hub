// hub.env + vendor.lock + modules/*/module.json -> one resolved configuration:
// paths, users, ports, enabled modules and the exact processes hubd runs.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Everything has a default, so an empty hub.env works.
export const DEFAULTS = {
  HUB_VENDOR: '/opt/admin-hub/vendor',
  HUB_STATE: '/var/lib/admin-hub', // data/ and secrets/ live here
  HUB_USER: 'adminhub', // Grafana, Prometheus, Node Exporter and modules with runAs "hub"; Pocket ID and modules with
  // runAs "own" get their own account <HUB_USER>-<name> (created by the installer)
  MEDIA_USER: '', // modules with runAs "media"; default: owner of MEDIA_DIR, else HUB_USER
  GRAFANA_PORT: '3040',
  PROMETHEUS_PORT: '9090',
  NODE_EXPORTER: 'true',
  NODE_EXPORTER_PORT: '9100',
  POCKET_ID: 'false', // run Pocket ID (passkey sign-in server)
  POCKET_ID_PORT: '1411',
  POCKET_ID_INTERNAL_PORT: '1414',
  SSO_ENABLED: 'false', // Grafana signs in through Pocket ID
  GRAFANA_ROOT_URL: '', // default http://localhost:<GRAFANA_PORT>/
  GRAFANA_DOMAIN: '',
  GRAFANA_COOKIE_SECURE: 'false',
  GRAFANA_LOG_LEVEL: 'warn',
  GRAFANA_KEEP_PLUGINS: '', // bundled Grafana data sources to keep running besides Prometheus
  POCKET_ID_URL: '', // default http://localhost:<POCKET_ID_PORT>
  DISABLED_MODULES: '',
  HOST_CONTROL: 'on',
  HUB_TIMEZONE: '',
  NGINX_DIR: '/etc/nginx',
  DOCKER_SOCKET: '', // default: /var/run/docker.sock, else a user's Docker Desktop / Colima socket
  MEDIA_DIR: '/srv/media-data',
  VAULT_AI_URL: '',
  VAULT_AI_MODEL: 'gpt-6-luna',
};

export function parseEnv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) throw new Error(`hub.env: cannot read line "${line}"`);
    let v = m[2].trim();
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

export const platform = (p = process.platform, a = process.arch) => ({
  os: { linux: 'linux', darwin: 'darwin' }[p] ?? p,
  arch: { x64: 'amd64', arm64: 'arm64' }[a] ?? a,
});

export function readVendorLock(file, { os, arch } = platform()) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [name, version, los, larch] = line.trim().split(/\s+/);
    if (los === os && larch === arch) out[name] = version;
  }
  return out;
}

// "name", "uid", or "uid:gid" -> { uid, gid, name }. `id` exists on Linux and macOS.
export function resolveUser(spec) {
  const s = String(spec);
  const num = /^(\d+)(?::(\d+))?$/.exec(s);
  if (num) return { uid: Number(num[1]), gid: Number(num[2] ?? num[1]), name: s };
  const id = (flag) => Number(execFileSync('id', [flag, s], { encoding: 'utf8' }).trim());
  return { uid: id('-u'), gid: id('-g'), name: s };
}

export const portVar = (id) => `PORT_${id.toUpperCase().replace(/-/g, '_')}`;
const on = (v) => /^(1|true|yes|on)$/i.test(String(v));

export function loadModules(home, disabled = new Set()) {
  const dir = path.join(home, 'modules');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('_') && !disabled.has(d.name) && fs.existsSync(path.join(dir, d.name, 'module.json')))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((d) => {
      const m = JSON.parse(fs.readFileSync(path.join(dir, d.name, 'module.json'), 'utf8'));
      if (m.id !== d.name || !/^[a-z0-9-]+$/.test(m.id)) throw new Error(`modules/${d.name}/module.json: id must equal the folder name`);
      if (!Number.isInteger(m.port)) throw new Error(`modules/${m.id}/module.json: port (number) is required`);
      if (!['root', 'hub', 'own', 'media'].includes(m.runAs ?? 'hub')) throw new Error(`modules/${m.id}/module.json: runAs must be root, hub, own or media`);
      return { ...m, runAs: m.runAs ?? 'hub', command: m.command ?? ['server.js'], dir: path.join(dir, d.name) };
    });
}

// Build the configuration. `env` = parsed hub.env (+ overrides); `users` lets tests avoid real accounts.
export function loadConfig({ home, env = {}, envFile = '/etc/admin-hub/hub.env', users = resolveUser, statOwner = ownerOf, plat = platform(), root = process.getuid?.() === 0 } = {}) {
  const v = { ...DEFAULTS, ...env };
  v.GRAFANA_ROOT_URL ||= `http://localhost:${v.GRAFANA_PORT}/`;
  if (!v.GRAFANA_ROOT_URL.endsWith('/')) v.GRAFANA_ROOT_URL += '/';
  v.GRAFANA_DOMAIN ||= new URL(v.GRAFANA_ROOT_URL).hostname;
  v.POCKET_ID_URL ||= `http://localhost:${v.POCKET_ID_PORT}`;
  v.POCKET_ID_URL = v.POCKET_ID_URL.replace(/\/+$/, '');

  const state = path.resolve(v.HUB_STATE);
  const cfg = {
    home: path.resolve(home),
    // /opt/admin-hub when running from /opt/admin-hub/releases/<version>, else the code folder itself
    install: path.basename(path.dirname(path.resolve(home))) === 'releases' ? path.dirname(path.dirname(path.resolve(home))) : path.resolve(home),
    vendorDir: path.resolve(v.HUB_VENDOR),
    envFile: path.resolve(envFile),
    state,
    data: path.join(state, 'data'),
    secrets: path.join(state, 'secrets'),
    runtime: path.join(state, 'data', 'runtime'),
    env: v,
    root,
    plat,
  };
  cfg.vendor = fs.existsSync(path.join(cfg.home, 'core/vendor/vendor.lock')) ? readVendorLock(path.join(cfg.home, 'core/vendor/vendor.lock'), plat) : {};
  const own = root ? null : { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0, name: 'self' };
  cfg.users = {
    root: own ?? { uid: 0, gid: 0, name: 'root' },
    hub: own ?? users(v.HUB_USER),
  };
  cfg.users.media = own ?? (v.MEDIA_USER ? users(v.MEDIA_USER) : statOwner(v.MEDIA_DIR) ?? cfg.users.hub);
  // Own account per component, e.g. adminhub-vault; its primary group is used, Grafana reads tokens via HUB_USER's group.
  cfg.users.own = (name) => own ?? users(`${v.HUB_USER}-${name}`);
  cfg.users.pocketId = cfg.users.own('pocket-id');

  const disabled = new Set(v.DISABLED_MODULES.split(',').map((x) => x.trim()).filter(Boolean));
  cfg.modules = loadModules(cfg.home, disabled).map((m) => ({ ...m, port: Number(v[portVar(m.id)] ?? m.port), user: m.runAs === 'own' ? cfg.users.own(m.id) : cfg.users[m.runAs] }));
  cfg.ports = {
    grafana: Number(v.GRAFANA_PORT), prometheus: Number(v.PROMETHEUS_PORT), nodeExporter: Number(v.NODE_EXPORTER_PORT),
    pocketId: Number(v.POCKET_ID_PORT), pocketIdInternal: Number(v.POCKET_ID_INTERNAL_PORT),
  };
  cfg.nodeExporter = on(v.NODE_EXPORTER);
  cfg.pocketId = on(v.POCKET_ID);
  cfg.sso = on(v.SSO_ENABLED);
  const used = new Map();
  for (const [name, port] of [...Object.entries(cfg.ports), ...cfg.modules.map((m) => [m.id, m.port])]) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${name}: invalid port ${port}`);
    if (used.has(port)) throw new Error(`port ${port} is used by both ${used.get(port)} and ${name}`);
    used.set(port, name);
  }
  return cfg;
}

function ownerOf(p) {
  try { const s = fs.statSync(p); return { uid: s.uid, gid: s.gid, name: String(s.uid) }; } catch { return null; }
}

export const vendorPath = (cfg, name, ...rest) => {
  if (!cfg.vendor[name]) throw new Error(`vendor.lock has no ${name} for ${cfg.plat.os}-${cfg.plat.arch}`);
  return path.join(cfg.vendorDir, `${name}-${cfg.vendor[name]}`, ...rest);
};

// Module env templates: {data} {secrets} {runtime} {state} {home} {install} {vendor} {envfile} {module} {port} {url:<module>} {env:NAME}
export function expand(value, cfg, m) {
  return String(value).replace(/\{([a-z]+)(?::([A-Za-z0-9_-]+))?\}/g, (all, key, arg) => {
    switch (key) {
      case 'data': return path.join(cfg.data, m.id);
      case 'secrets': return cfg.secrets;
      case 'runtime': return cfg.runtime;
      case 'state': return cfg.state;
      case 'home': return cfg.home;
      case 'install': return cfg.install;
      case 'vendor': return cfg.vendorDir;
      case 'envfile': return cfg.envFile;
      case 'module': return m.dir;
      case 'port': return String(m.port);
      case 'url': {
        const t = cfg.modules.find((x) => x.id === arg);
        return t ? `http://127.0.0.1:${t.port}` : '';
      }
      case 'env': return cfg.env[arg] ?? '';
      default: throw new Error(`modules/${m.id}/module.json: unknown placeholder ${all}`);
    }
  });
}

const baseEnv = (cfg, user, home) => ({
  PATH: [path.dirname(process.execPath), '/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin', ...(cfg.plat.os === 'darwin' ? ['/opt/homebrew/bin', '/opt/homebrew/sbin'] : [])].join(':'),
  HOME: home,
  LANG: process.env.LANG || 'C.UTF-8',
  ...(process.env.TZ ? { TZ: process.env.TZ } : {}),
  USER: user.name,
});

// Every process hubd runs, in start order (stopped in reverse).
export function components(cfg) {
  const { env: v, ports, users } = cfg;
  const list = [];
  const node = process.execPath;
  list.push({
    name: 'prometheus', user: users.hub, port: ports.prometheus, cwd: path.join(cfg.data, 'prometheus'),
    cmd: vendorPath(cfg, 'prometheus', 'prometheus'),
    args: [`--config.file=${cfg.runtime}/prometheus/prometheus.yml`, `--storage.tsdb.path=${cfg.data}/prometheus`,
      '--storage.tsdb.retention.time=7d', '--storage.tsdb.retention.size=512MB', `--web.listen-address=127.0.0.1:${ports.prometheus}`],
    env: baseEnv(cfg, users.hub, path.join(cfg.data, 'prometheus')),
  });
  if (cfg.nodeExporter) list.push({
    name: 'node-exporter', user: users.hub, port: ports.nodeExporter, cwd: '/',
    cmd: vendorPath(cfg, 'node_exporter', 'node_exporter'),
    args: [`--web.listen-address=127.0.0.1:${ports.nodeExporter}`],
    env: baseEnv(cfg, users.hub, '/'),
  });
  if (cfg.pocketId) list.push({
    name: 'pocket-id', user: users.pocketId, port: ports.pocketId, cwd: path.join(cfg.runtime, 'pocket-id'), // ./data -> data/pocket-id
    cmd: vendorPath(cfg, 'pocket-id', 'pocket-id'), args: [],
    env: {
      ...baseEnv(cfg, users.pocketId, path.join(cfg.data, 'pocket-id')),
      APP_URL: v.POCKET_ID_URL, HOST: '127.0.0.1', PORT: String(ports.pocketId),
      ACTORS_HOST: '127.0.0.1', ACTORS_PORT: String(ports.pocketIdInternal),
      TRUST_PROXY: 'true', // only the local reverse proxy reaches the loopback port
      ENCRYPTION_KEY_FILE: `${cfg.secrets}/pocket_id_encryption_key`,
      STATIC_API_KEY_FILE: `${cfg.secrets}/pocket_id_api_key`, // used by `admin-hub sso` on loopback
      ALLOW_INSECURE_CALLBACK_URLS: 'false', ANALYTICS_DISABLED: 'true', VERSION_CHECK_DISABLED: 'true',
    },
  });
  const grafana = vendorPath(cfg, 'grafana');
  const pid = `http://127.0.0.1:${ports.pocketId}`;
  list.push({
    name: 'grafana', user: users.hub, port: ports.grafana, cwd: grafana,
    cmd: path.join(grafana, 'bin', 'grafana'),
    args: ['server', `--homepath=${grafana}`, `--config=${cfg.runtime}/grafana/grafana.ini`],
    env: {
      ...baseEnv(cfg, users.hub, path.join(cfg.data, 'grafana')),
      GF_PATHS_DATA: path.join(cfg.data, 'grafana'),
      GF_PATHS_LOGS: path.join(cfg.data, 'grafana', 'log'),
      GF_LOG_MODE: 'console', // hubd forwards it to journald / the launchd log
      GF_LOG_LEVEL: v.GRAFANA_LOG_LEVEL,
      GF_PATHS_PLUGINS: path.join(cfg.home, 'modules'),
      GF_PATHS_PROVISIONING: path.join(cfg.runtime, 'grafana', 'provisioning'),
      GF_SERVER_HTTP_ADDR: '127.0.0.1',
      GF_SERVER_HTTP_PORT: String(ports.grafana),
      GF_SERVER_DOMAIN: v.GRAFANA_DOMAIN,
      GF_SERVER_ROOT_URL: v.GRAFANA_ROOT_URL,
      GF_SECURITY_COOKIE_SECURE: v.GRAFANA_COOKIE_SECURE,
      GF_AUTH_ANONYMOUS_ENABLED: 'false', GF_AUTH_BASIC_ENABLED: 'false',
      GF_USERS_ALLOW_SIGN_UP: 'false', GF_USERS_ALLOW_ORG_CREATE: 'false',
      GF_ANALYTICS_REPORTING_ENABLED: 'false', GF_ANALYTICS_CHECK_FOR_UPDATES: 'false',
      GF_PLUGINS_PREINSTALL_DISABLED: 'true',
      GF_DATAPROXY_SEND_USER_HEADER: 'true',
      GF_DATAPROXY_TIMEOUT: '200', // slow module calls (Vault AI formatting)
      GF_DASHBOARDS_DEFAULT_HOME_DASHBOARD_PATH: path.join(cfg.runtime, 'dashboards', 'disk-usage', 'system-storage.json'),
      GF_AUTH_GENERIC_OAUTH_ENABLED: String(cfg.sso),
      GF_AUTH_GENERIC_OAUTH_AUTO_LOGIN: String(cfg.sso),
      GF_AUTH_GENERIC_OAUTH_NAME: 'Pocket ID',
      GF_AUTH_GENERIC_OAUTH_CLIENT_ID: 'grafana',
      GF_AUTH_GENERIC_OAUTH_SCOPES: 'openid email profile groups',
      GF_AUTH_GENERIC_OAUTH_AUTH_URL: `${v.POCKET_ID_URL}/authorize`,
      GF_AUTH_GENERIC_OAUTH_TOKEN_URL: `${pid}/api/oidc/token`,
      GF_AUTH_GENERIC_OAUTH_API_URL: `${pid}/api/oidc/userinfo`,
      GF_AUTH_GENERIC_OAUTH_USE_PKCE: 'true',
      // Sign out of Pocket ID too, or auto-login signs you straight back in.
      GF_AUTH_GENERIC_OAUTH_SIGNOUT_REDIRECT_URL: `${v.POCKET_ID_URL}/api/oidc/end-session?client_id=grafana&post_logout_redirect_uri=${v.GRAFANA_ROOT_URL}login`,
      GF_AUTH_GENERIC_OAUTH_ALLOW_SIGN_UP: 'true',
      GF_AUTH_GENERIC_OAUTH_EMAIL_ATTRIBUTE_PATH: 'email',
      GF_AUTH_GENERIC_OAUTH_LOGIN_ATTRIBUTE_PATH: 'preferred_username',
      GF_AUTH_GENERIC_OAUTH_NAME_ATTRIBUTE_PATH: 'name',
      GF_AUTH_GENERIC_OAUTH_ROLE_ATTRIBUTE_PATH: "contains(groups[*], 'grafana-admins') && 'GrafanaAdmin' || ''",
      GF_AUTH_GENERIC_OAUTH_ROLE_ATTRIBUTE_STRICT: 'true',
      GF_AUTH_GENERIC_OAUTH_ALLOW_ASSIGN_GRAFANA_ADMIN: 'true',
    },
  });
  for (const m of cfg.modules) {
    const service = path.join(m.dir, 'service');
    const [script, ...args] = m.command;
    list.push({
      name: m.id, module: true, user: m.user, port: m.port, cwd: service,
      cmd: node, args: [script, ...args],
      env: {
        ...baseEnv(cfg, m.user, path.join(cfg.data, m.id)),
        HOST: '127.0.0.1', PORT: String(m.port),
        TOKEN_FILE: `${cfg.secrets}/modules/${m.id}.token`,
        TMPDIR: path.join(cfg.state, 'tmp', m.id),
        ...Object.fromEntries(Object.entries(m.env ?? {}).map(([k, val]) => [k, expand(val, cfg, m)])),
      },
    });
  }
  return list;
}
