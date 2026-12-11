#!/usr/bin/env node
// hubd: the Admin hub supervisor. Started by one systemd unit (Linux) or LaunchDaemon (macOS), as root.
// Runs init (secrets, folders, generated config), then Prometheus, Node Exporter, Pocket ID, Grafana and every
// module as child processes, each as its own user; restarts crashed ones; stops all on SIGTERM.
//   hubd [--env /etc/admin-hub/hub.env] [--check]
// State: <data>/runtime/hubd.json (status), <data>/runtime/hubd.sock (control, root only; used by `admin-hub`).
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, parseEnv, components } from './lib/config.mjs';
import { createSupervisor } from './lib/supervisor.mjs';
import { init } from '../init/init.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const envFile = opt('--env', process.env.HUB_ENV ?? '/etc/admin-hub/hub.env');
const home = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const log = (text) => process.stdout.write(`${'hubd'.padEnd(14)} | ${text}\n`);

const env = fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, 'utf8')) : {};
const cfg = loadConfig({ home, env, envFile });
const specs = components(cfg);

if (args.includes('--check')) {
  // Print what would run (no secrets in here) and exit.
  for (const s of specs) console.log(`${s.name}\t127.0.0.1:${s.port}\t${s.user?.name}\t${s.cmd} ${(s.args ?? []).join(' ')}`);
  process.exit(0);
}

if (process.getuid?.() !== 0) log('not running as root: every process runs as the current user');
init(cfg, { log: (...a) => log(`init: ${a.join(' ')}`) });

const statusFile = path.join(cfg.runtime, 'hubd.json');
const sockFile = path.join(cfg.runtime, 'hubd.sock');

// Processes left over from a hubd that was killed hard (same command line, still running): stop them first,
// or their ports are busy.
try {
  const old = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  for (const c of old.components ?? []) {
    const spec = specs.find((s) => s.name === c.name);
    if (!c.pid || !spec) continue;
    let cmd = '';
    try { cmd = execFileSync('ps', ['-o', 'command=', '-p', String(c.pid)], { encoding: 'utf8' }).trim(); } catch { continue; }
    if (cmd.startsWith(spec.cmd)) {
      log(`stopping leftover ${c.name} (pid ${c.pid})`);
      try { process.kill(-c.pid, 'SIGKILL'); } catch { try { process.kill(c.pid, 'SIGKILL'); } catch { /* gone */ } }
    }
  }
} catch { /* first start */ }

const started = Date.now();
const writeStatus = (components) => {
  const tmp = `${statusFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, started, home, version: readVersion(), updated: Date.now(), components }, null, 2), { mode: 0o644 });
  fs.renameSync(tmp, statusFile);
};
function readVersion() {
  try { return fs.readFileSync(path.join(home, 'VERSION'), 'utf8').trim(); } catch { return 'dev'; }
}

const sup = createSupervisor({ specs, onChange: writeStatus });
sup.startAll();
writeStatus(sup.status());
log(`running ${specs.length} processes (${cfg.modules.length} modules) from ${home}`);

// Control socket: one JSON request per connection, e.g. {"cmd":"restart","name":"vault"}.
fs.rmSync(sockFile, { force: true });
const control = net.createServer((conn) => {
  let buf = '';
  conn.on('data', async (d) => {
    buf += d;
    if (!buf.includes('\n')) return;
    let reply;
    try {
      const req = JSON.parse(buf.split('\n')[0]);
      const names = req.name ? [req.name] : specs.map((s) => s.name);
      if (req.cmd === 'status') reply = { ok: true, pid: process.pid, started, components: sup.status() };
      else if (req.cmd === 'restart') { for (const n of names) await sup.restart(n); reply = { ok: true }; }
      else if (req.cmd === 'stop' && req.name) { await sup.stop(req.name); reply = { ok: true }; }
      else if (req.cmd === 'start' && req.name) { sup.start(req.name); reply = { ok: true }; }
      else reply = { ok: false, error: 'unknown command' };
    } catch (err) { reply = { ok: false, error: err.message }; }
    conn.end(JSON.stringify(reply) + '\n');
  });
  conn.on('error', () => {});
});
control.listen(sockFile, () => fs.chmodSync(sockFile, 0o600));

let stopping = false;
async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  log(`${sig}: stopping everything`);
  control.close();
  await sup.stopAll();
  writeStatus(sup.status());
  fs.rmSync(sockFile, { force: true });
  log('stopped');
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGHUP', () => log('SIGHUP ignored (use `admin-hub restart`)'));
