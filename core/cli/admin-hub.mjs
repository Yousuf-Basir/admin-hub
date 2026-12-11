// admin-hub: manage an installed Admin hub (Linux systemd / macOS launchd). Run with sudo for everything that
// changes something or reads secrets. `admin-hub help` lists the commands.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { loadConfig, parseEnv, components } from '../hubd/lib/config.mjs';

const CODE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PREFIX = '/opt/admin-hub';
const ENV_FILE = process.env.HUB_ENV ?? '/etc/admin-hub/hub.env';
const UNIT = 'admin-hub.service';
const LABEL = 'com.admin-hub.hubd';
const PLIST = `/Library/LaunchDaemons/${LABEL}.plist`;
const MAC = process.platform === 'darwin';
const LOG_FILE = '/var/log/admin-hub/hub.log';

const HELP = `admin-hub — manage this machine's Admin hub

  status                     what runs, as whom, on which port
  logs [name] [-f] [-n N]    log lines (all, or one process: grafana, vault, ...)
  start | stop | restart [name]   the whole hub, or one process
  update [--version X]       install the newest (or given) release; switches back if it fails
  rollback                   switch to the previous release
  password                   Grafana admin password (local sign-in)
  sso [--user NAME --email E]   set up passkey sign-in (Pocket ID client + group; with --user also a first admin
                             and a one-time link to register a passkey)
  passkey-link <user>        one-time Pocket ID sign-in link (e.g. a new device)
  proxy nginx|caddy <domain> [--id <domain>] [--passkey-only]   reverse-proxy config for HTTPS
  selftest                   sign in to Grafana locally, call every module page, check Prometheus targets
  backup [--file F]          upload a backup to Google Drive now, or write an encrypted local file
  restore <file> [--force]   restore a backup (stops the hub, restores, starts it)
  uninstall [--purge] [--yes]   remove the hub (data and settings are kept unless --purge)
  version
`;

const args = process.argv.slice(2);
const cmd = args.shift() ?? 'help';
const flag = (name) => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
const opt = (name) => { const i = args.indexOf(name); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
const die = (msg, code = 1) => { process.stderr.write(`admin-hub: ${msg}\n`); process.exit(code); };
const needRoot = () => { if (process.getuid() !== 0) die(`run with sudo: sudo admin-hub ${cmd} ${process.argv.slice(3).join(' ')}`.trim()); };
const run = (bin, argv, o = {}) => spawnSync(bin, argv, { stdio: 'inherit', ...o });
const quiet = (bin, argv, o = {}) => spawnSync(bin, argv, { encoding: 'utf8', ...o });

function config() {
  const env = fs.existsSync(ENV_FILE) ? parseEnv(fs.readFileSync(ENV_FILE, 'utf8')) : {};
  return loadConfig({ home: CODE, env, envFile: ENV_FILE });
}
const version = () => { try { return fs.readFileSync(path.join(CODE, 'VERSION'), 'utf8').trim(); } catch { return 'dev'; } };

// --- service + control socket --------------------------------------------------------------------------------
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function service(action) {
  if (!MAC) return run('systemctl', [action, UNIT]).status === 0;
  const loaded = () => quiet('launchctl', ['print', `system/${LABEL}`]).status === 0;
  if (action === 'stop') {
    if (!loaded()) return true;
    quiet('launchctl', ['bootout', `system/${LABEL}`]);
    // bootout returns before the job is gone; wait so data is not in use (hubd stops everything within ~60 s).
    for (let i = 0; i < 90 && loaded(); i++) sleepSync(1000);
    return !loaded();
  }
  if (loaded()) return run('launchctl', ['kickstart', ...(action === 'restart' ? ['-k'] : []), `system/${LABEL}`]).status === 0;
  // Right after an unload launchd may still refuse ("Bootstrap failed: 5"); try again for a little while.
  for (let i = 0; i < 15; i++) {
    if (quiet('launchctl', ['bootstrap', 'system', PLIST]).status === 0 || loaded()) return true;
    sleepSync(2000);
  }
  return false;
}

function control(cfg, req) {
  return new Promise((resolve, reject) => {
    const c = net.connect(path.join(cfg.runtime, 'hubd.sock'));
    let buf = '';
    c.on('connect', () => c.write(JSON.stringify(req) + '\n'));
    c.on('data', (d) => { buf += d; });
    c.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(e); } });
    c.on('error', reject);
    c.setTimeout(120000, () => c.destroy(new Error('hubd did not answer')));
  });
}
const portOpen = (port) => new Promise((r) => {
  const s = net.connect(port, '127.0.0.1');
  s.on('connect', () => { s.destroy(); r(true); });
  s.on('error', () => r(false));
  s.setTimeout(3000, () => { s.destroy(); r(false); });
});

async function snapshot(cfg) {
  try { return await control(cfg, { cmd: 'status' }); } catch { return null; }
}

async function waitHealthy(cfg, seconds = 240) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await healthy(cfg)) return true;
    await new Promise((r) => setTimeout(r, 3000));
  }
  return false;
}
async function healthy(cfg) {
  const s = await snapshot(cfg);
  if (!s?.ok) return false;
  const all = await Promise.all(s.components.map(async (c) => c.state === 'running' && (!c.port || await portOpen(c.port))));
  return all.every(Boolean);
}

const ago = (t) => {
  if (!t) return '';
  const s = Math.round((Date.now() - t) / 1000);
  return s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : s < 172800 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};

// --- commands ----------------------------------------------------------------------------------------------------
const commands = {
  help() { process.stdout.write(HELP); },
  version() { console.log(version()); },

  async status() {
    needRoot();
    const cfg = config();
    const s = await snapshot(cfg);
    console.log(`admin-hub ${version()}  ${cfg.env.GRAFANA_ROOT_URL}  (local http://127.0.0.1:${cfg.ports.grafana}/)`);
    if (!s) { console.log(`not running (start: sudo admin-hub start; logs: sudo admin-hub logs)`); process.exitCode = 3; return; }
    const rows = [['PROCESS', 'STATE', 'USER', 'PORT', 'PID', 'UP', 'RESTARTS']];
    for (const c of s.components) {
      const listening = c.port ? await portOpen(c.port) : true;
      rows.push([c.name, c.state === 'running' && !listening ? 'starting' : c.state, c.user ?? '', String(c.port ?? ''), String(c.pid ?? ''),
        c.state === 'running' ? ago(c.startedAt) : '', String(c.restarts)]);
    }
    const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
    for (const r of rows) console.log(r.map((x, i) => x.padEnd(w[i])).join('  '));
  },

  async check() { needRoot(); process.exit((await healthy(config())) ? 0 : 1); },

  logs() {
    const follow = flag('-f') || flag('--follow');
    const n = opt('-n') ?? '200';
    const name = args[0];
    const src = MAC
      ? spawn('tail', ['-n', follow ? n : '100000', ...(follow ? ['-F'] : []), LOG_FILE])
      : spawn('journalctl', ['-u', UNIT, '-o', 'cat', '--no-pager', ...(follow ? ['-f'] : []), ...(name ? [] : ['-n', n])]);
    src.stderr.pipe(process.stderr);
    if (!name) { src.stdout.pipe(process.stdout); return; }
    const want = new RegExp(`^${name.replace(/[^\w-]/g, '')}\\s+\\|`);
    const keep = [];
    const rl = readline.createInterface({ input: src.stdout });
    rl.on('line', (l) => { if (!want.test(l)) return; if (follow) console.log(l); else { keep.push(l); if (keep.length > Number(n)) keep.shift(); } });
    rl.on('close', () => { if (!follow) console.log(keep.join('\n')); });
  },

  async start() { await lifecycle('start'); },
  async stop() { await lifecycle('stop'); },
  async restart() { await lifecycle('restart'); },

  update() {
    needRoot();
    const v = opt('--version');
    const installer = path.join(CODE, 'install.sh');
    process.exit(run('bash', [installer, ...(v ? ['--version', v] : [])]).status ?? 1);
  },

  async rollback() {
    needRoot();
    const current = path.basename(fs.realpathSync(`${PREFIX}/current`));
    const others = fs.readdirSync(`${PREFIX}/releases`).filter((r) => r !== current && !/\.(new|old|partial)$/.test(r))
      .sort((a, b) => fs.statSync(`${PREFIX}/releases/${b}`).mtimeMs - fs.statSync(`${PREFIX}/releases/${a}`).mtimeMs);
    if (!others.length) die('no previous release to switch to');
    fs.symlinkSync(`releases/${others[0]}`, `${PREFIX}/current.tmp`);
    fs.renameSync(`${PREFIX}/current.tmp`, `${PREFIX}/current`);
    console.log(`switched ${current} -> ${others[0]}, restarting`);
    service('restart');
    const cfg = config();
    if (!(await waitHealthy(cfg))) die('not healthy after the rollback (sudo admin-hub logs)');
    console.log('running');
  },

  password() {
    needRoot();
    const cfg = config();
    console.log(fs.readFileSync(path.join(cfg.secrets, 'grafana_admin_password'), 'utf8').trim());
  },

  'passkey-link'() {
    needRoot();
    const user = args[0] ?? die('usage: admin-hub passkey-link <username or email>');
    const cfg = config();
    if (!cfg.pocketId) die('Pocket ID is off (install with --id-url, or set POCKET_ID=true in hub.env)');
    const p = components(cfg).find((c) => c.name === 'pocket-id');
    const r = run(p.cmd, ['one-time-access-token', user], { cwd: p.cwd, env: p.env, uid: p.user.uid, gid: p.user.gid });
    process.exit(r.status ?? 1);
  },

  async sso() {
    needRoot();
    const cfg = config();
    if (!cfg.pocketId) die('Pocket ID is off: set its public address first, e.g. sudo bash install.sh --id-url https://id.example.com (or POCKET_ID=true and POCKET_ID_URL in hub.env), then run this again');
    const user = opt('--user'), email = opt('--email');
    const keyFile = path.join(cfg.secrets, 'pocket_id_api_key');
    const api = async (method, p, body) => {
      const key = fs.readFileSync(keyFile, 'utf8').trim();
      const res = await fetch(`http://127.0.0.1:${cfg.ports.pocketId}/api${p}`, { method, headers: { 'X-API-Key': key, 'Content-Type': 'application/json', Accept: 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      const text = await res.text();
      if (!res.ok) throw new Error(`Pocket ID ${method} ${p}: ${res.status} ${text.slice(0, 300)}`);
      return text ? JSON.parse(text) : null;
    };
    // The API key exists once hubd has run init; Pocket ID reads it at start.
    let ok = false;
    for (let i = 0; i < 40 && !ok; i++) { try { await api('GET', '/oidc/clients?pagination[limit]=1'); ok = true; } catch { if (i === 0) await control(cfg, { cmd: 'restart', name: 'pocket-id' }).catch(() => {}); await new Promise((r) => setTimeout(r, 3000)); } }
    if (!ok) die('Pocket ID does not answer with the hub API key (sudo admin-hub logs pocket-id)');

    const root = cfg.env.GRAFANA_ROOT_URL;
    const groups = (await api('GET', '/user-groups?pagination[limit]=100')).data ?? [];
    const group = groups.find((g) => g.name === 'grafana-admins') ?? await api('POST', '/user-groups', { name: 'grafana-admins', friendlyName: 'Grafana admins' });
    const want = { callbackURLs: [`${root}login/generic_oauth`], logoutCallbackURLs: [`${root}login`] };
    const client = await api('GET', '/oidc/clients/grafana').catch((e) => (/ 404 /.test(e.message) ? null : Promise.reject(e)));
    if (!client) {
      await api('POST', '/oidc/clients', { id: 'grafana', name: 'Admin hub', ...want, isPublic: false, pkceEnabled: true, isGroupRestricted: true, skipConsent: true });
      console.log('created Pocket ID client "grafana"');
    } else {
      await api('PUT', '/oidc/clients/grafana', { ...client, ...want, pkceEnabled: true, isGroupRestricted: true, skipConsent: true });
      console.log(`Pocket ID client "grafana": callback ${want.callbackURLs[0]}`);
    }
    await api('PUT', '/oidc/clients/grafana/allowed-user-groups', { userGroupIds: [group.id] });
    const secretFile = path.join(cfg.secrets, 'grafana_oauth_client_secret');
    if (!fs.readFileSync(secretFile, 'utf8').trim()) {
      const secret = randomBytes(32).toString('hex');
      await api('POST', '/oidc/clients/grafana/secrets', { secret });
      fs.writeFileSync(secretFile, secret);
      console.log('created the client secret');
    }
    if (user) {
      const found = ((await api('GET', `/users?search=${encodeURIComponent(user)}&pagination[limit]=100`)).data ?? []).find((u) => u.username === user);
      const u = found ?? await api('POST', '/users', { username: user, email: email ?? undefined, firstName: user, displayName: user, isAdmin: true, userGroupIds: [group.id] });
      if (found) await api('PUT', `/users/${u.id}/user-groups`, { userGroupIds: [...new Set([...(await api('GET', `/users/${u.id}/groups`)).map((g) => g.id), group.id])] });
      console.log(`${found ? 'updated' : 'created'} Pocket ID admin ${user} (group grafana-admins)`);
      // A Grafana user with the same login (e.g. the local "admin") would make passkey sign-in fail with
      // "user already exists": link the Pocket ID account to it instead.
      const g = components(cfg).find((c) => c.name === 'grafana');
      const db = path.join(cfg.data, 'grafana', 'grafana.db');
      if (fs.existsSync(db)) {
        const r = quiet(process.execPath, ['--no-warnings', path.join(import.meta.dirname, 'link-grafana.mjs'), db, user, u.id], { uid: g.user.uid, gid: g.user.gid });
        const how = r.stdout?.trim();
        if (r.status !== 0) console.log(`could not link to the Grafana user ${user}: ${(r.stderr || '').trim().split('\n').pop()}`);
        else if (how === 'new' || how === 'linked') console.log(`passkey sign-in as ${user} opens the existing Grafana user ${user}`);
        else if (how === 'other') console.log(`note: this Pocket ID account is already linked to another Grafana user`);
      }
    }
    setEnv('SSO_ENABLED', 'true');
    console.log('passkey sign-in on; restarting Grafana');
    service('restart');
    if (!(await waitHealthy(config()))) die('not healthy after enabling SSO (sudo admin-hub logs)');
    if (user) commands['passkey-link'].call(null, (args[0] = user));
    else console.log('Next: sudo admin-hub sso --user <name> --email <email>, or add users in Pocket ID and put them in "Grafana admins".');
  },

  proxy() {
    const id = opt('--id');
    const passkeyOnly = flag('--passkey-only');
    const [kind, domain] = args;
    if (!['nginx', 'caddy'].includes(kind) || !domain) die('usage: admin-hub proxy nginx|caddy <domain> [--id <pocket-id domain>] [--passkey-only]');
    const cfg = config();
    const g = cfg.ports.grafana, p = cfg.ports.pocketId;
    if (kind === 'caddy') {
      console.log(`${domain} {\n${passkeyOnly ? '\t@pwlogin {\n\t\tmethod POST\n\t\tpath /login\n\t}\n\trespond @pwlogin 403\n' : ''}\treverse_proxy 127.0.0.1:${g}\n}`);
      if (id) console.log(`${id} {\n\treverse_proxy 127.0.0.1:${p}\n}`);
      return;
    }
    const headers = `        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;`;
    const server = (name, body) => `server {
    listen 80;
    listen [::]:80;
    server_name ${name};
    return 301 https://${name}$request_uri;
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    http2 on;
    server_name ${name};
    ssl_certificate /etc/letsencrypt/live/${name}/fullchain.pem;      # your certificate
    ssl_certificate_key /etc/letsencrypt/live/${name}/privkey.pem;
${body}
}`;
    console.log(`# Admin hub: ${domain} -> Grafana 127.0.0.1:${g}
map $http_upgrade $hub_connection_upgrade {
    default upgrade;
    '' close;
}
${server(domain, `    client_max_body_size 20m;
    location = /metrics { return 404; }
${passkeyOnly ? `    # Passkey-only: the local admin password works only on the machine itself (http://127.0.0.1:${g}).
    location = /login {
        if ($request_method = POST) { return 403; }
        proxy_pass http://127.0.0.1:${g};
${headers}
    }
` : ''}    location / {
        proxy_pass http://127.0.0.1:${g};
${headers}
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $hub_connection_upgrade;
        proxy_read_timeout 300s;
    }`)}`);
    if (id) console.log(`\n# Pocket ID: ${id} -> 127.0.0.1:${p}\n${server(id, `    client_max_body_size 2m;
    location / {
        proxy_pass http://127.0.0.1:${p};
${headers}
        # Pocket ID sends larger response headers than nginx buffers by default.
        proxy_busy_buffers_size 512k;
        proxy_buffers 4 512k;
        proxy_buffer_size 256k;
    }`)}`);
  },

  async selftest() {
    needRoot();
    const cfg = config();
    const base = `http://127.0.0.1:${cfg.ports.grafana}`;
    const results = [];
    const pw = fs.readFileSync(path.join(cfg.secrets, 'grafana_admin_password'), 'utf8').trim();
    const login = await fetch(`${base}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: 'admin', password: pw }) });
    const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
    results.push(['grafana sign-in', login.ok && cookie.includes('grafana_session'), String(login.status)]);
    for (const m of cfg.modules.filter((x) => x.plugin)) {
      const route = (m.check ?? '/api/health').replace(/^\//, '');
      const r = await fetch(`${base}/api/plugin-proxy/${m.plugin}/${route}`, { headers: { Cookie: cookie } }).catch((e) => ({ ok: false, status: e.message }));
      results.push([`page ${m.id}`, r.ok, String(r.status)]);
    }
    // Prometheus: every target up (the first scrape can take 30 s after a start).
    let targets = [];
    for (let i = 0; i < 30; i++) {
      try { targets = (await (await fetch(`http://127.0.0.1:${cfg.ports.prometheus}/api/v1/targets`)).json()).data.activeTargets; } catch { targets = []; }
      if (targets.length && targets.every((t) => t.health === 'up')) break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    for (const t of targets) results.push([`metrics ${t.labels.job}`, t.health === 'up', t.lastError || t.health]);
    const rules = await fetch(`http://127.0.0.1:${cfg.ports.prometheus}/api/v1/rules`).then((r) => r.json()).then((d) => d.data.groups.length, () => 0);
    results.push(['alert rule groups', rules > 0, String(rules)]);
    const w = Math.max(...results.map((r) => r[0].length));
    for (const [name, ok, info] of results) console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name.padEnd(w)}  ${info}`);
    process.exit(results.every((r) => r[1]) ? 0 : 1);
  },

  async backup() {
    needRoot();
    const cfg = config();
    const file = opt('--file');
    if (!file) {
      const m = cfg.modules.find((x) => x.id === 'backup') ?? die('the Backup module is not enabled');
      const token = fs.readFileSync(path.join(cfg.secrets, 'modules/backup.token'), 'utf8').trim();
      const res = await fetch(`http://127.0.0.1:${m.port}/api/run`, { method: 'POST', headers: { 'X-Module-Token': token, 'X-Grafana-User': 'admin-hub cli' } });
      if (res.status !== 202) die(`backup did not start: ${res.status} ${await res.text()}`);
      process.stdout.write('uploading to Google Drive');
      for (;;) {
        await new Promise((r) => setTimeout(r, 3000));
        const s = await (await fetch(`http://127.0.0.1:${m.port}/api/status`, { headers: { 'X-Module-Token': token } })).json();
        if (s.running) { process.stdout.write('.'); continue; }
        const last = s.history?.[0];
        console.log(last?.ok ? `\ndone: ${last.name} (${Math.round(last.size / 1024)} KiB)` : `\nfailed: ${last?.error ?? 'unknown'}`);
        process.exit(last?.ok ? 0 : 1);
      }
    }
    const { buildArchive, encrypt } = await import('../../modules/backup/service/lib/archive.js');
    const pass = process.env.BACKUP_PASSPHRASE ?? await ask('Passphrase for this file: ');
    if (!process.env.BACKUP_PASSPHRASE && pass !== await ask('Again: ')) die('passphrases differ');
    if (pass.length < 8) die('use a passphrase of at least 8 characters');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-backup-'));
    try {
      const { archive, summary } = buildArchive(cfg.state, tmp, { envFile: ENV_FILE });
      fs.writeFileSync(file, encrypt(archive, pass), { mode: 0o600 });
      console.log(`wrote ${file}: ${summary.files} files, ${summary.databases} databases (restore: sudo admin-hub restore ${file})`);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  },

  async restore() {
    needRoot();
    const file = args.find((a) => !a.startsWith('--')) ?? die('usage: admin-hub restore <backup.ahb> [--force]');
    const cfg = config();
    if (!fs.existsSync(file)) die(`${file} not found`);
    console.log('stopping the hub');
    service('stop');
    const r = run(process.execPath, ['--no-warnings', path.join(CODE, 'modules/backup/service/restore.mjs'), file, '--state', cfg.state, '--env', ENV_FILE, ...(args.includes('--force') ? ['--force'] : [])]);
    console.log('starting the hub');
    service('start');
    if (r.status !== 0) process.exit(r.status ?? 1);
    if (!(await waitHealthy(config()))) die('not healthy after the restore (sudo admin-hub logs)');
    console.log('restored and running');
  },

  async uninstall() {
    needRoot();
    const purge = flag('--purge'), yes = flag('--yes');
    const cfg = (() => { try { return config(); } catch { return null; } })();
    const what = purge ? 'the hub, its settings, ALL DATA (vault, passkeys, dashboards) and its system accounts' : 'the hub (settings in /etc/admin-hub and data in /var/lib/admin-hub are kept)';
    if (!yes && (await ask(`Remove ${what}? Type "yes": `)) !== 'yes') die('nothing removed');
    service('stop');
    if (MAC) { fs.rmSync(PLIST, { force: true }); fs.rmSync('/etc/newsyslog.d/admin-hub.conf', { force: true }); }
    else { quiet('systemctl', ['disable', UNIT]); fs.rmSync(`/etc/systemd/system/${UNIT}`, { force: true }); quiet('systemctl', ['daemon-reload']); }
    if (fs.existsSync('/usr/local/bin/admin-hub') && fs.lstatSync('/usr/local/bin/admin-hub').isSymbolicLink()) fs.rmSync('/usr/local/bin/admin-hub');
    fs.rmSync(PREFIX, { recursive: true, force: true });
    if (purge) {
      for (const p of [path.dirname(ENV_FILE), cfg?.state ?? '/var/lib/admin-hub', '/var/log/admin-hub']) fs.rmSync(p, { recursive: true, force: true });
      const hubUser = cfg?.env.HUB_USER ?? 'adminhub';
      for (const u of [hubUser, `${hubUser}-vault`, `${hubUser}-pocket-id`]) {
        if (MAC) { quiet('dscl', ['.', '-delete', `/Users/${u}`]); quiet('dscl', ['.', '-delete', `/Groups/${u}`]); }
        else { quiet('userdel', [u]); quiet('groupdel', [u]); }
      }
    }
    console.log(purge ? 'admin-hub removed completely' : `admin-hub removed. Kept ${path.dirname(ENV_FILE)} and ${cfg?.state ?? '/var/lib/admin-hub'}: installing again picks them up; delete them by hand to remove everything.`);
  },
};

async function lifecycle(action) {
  needRoot();
  const name = args[0];
  const cfg = config();
  if (name) {
    const r = await control(cfg, { cmd: action, name }).catch((e) => die(`the hub is not running (${e.message})`));
    if (!r.ok) die(r.error);
    console.log(`${action}: ${name}`);
    return;
  }
  if (!service(action)) die(`${action} failed`);
  if (action === 'stop') { console.log('stopped'); return; }
  process.stdout.write(`${action}ing`);
  const ok = await waitHealthy(cfg);
  console.log(ok ? ' — running' : ' — not healthy yet (sudo admin-hub status / logs)');
  if (!ok) process.exitCode = 1;
}

function setEnv(key, value) {
  let text = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '';
  const re = new RegExp(`^${key}=.*$`, 'm');
  text = re.test(text) ? text.replace(re, `${key}=${value}`) : `${text}${text && !text.endsWith('\n') ? '\n' : ''}${key}=${value}\n`;
  fs.writeFileSync(ENV_FILE, text, { mode: 0o644 });
}

async function ask(prompt) {
  process.stdout.write(prompt);
  const tty = process.stdin.isTTY;
  if (tty) process.stdin.setRawMode(true);
  let s = '';
  for await (const chunk of process.stdin) {
    for (const ch of chunk.toString('utf8')) {
      if (ch === '\r' || ch === '\n') { if (tty) process.stdin.setRawMode(false); process.stdout.write('\n'); process.stdin.pause(); return s; }
      if (ch === '\u0003') process.exit(130);
      if (ch === '\u007f') s = s.slice(0, -1); else s += ch;
    }
  }
  return s;
}

const fn = commands[cmd];
if (!fn) { process.stderr.write(HELP); process.exit(2); }
await fn();
