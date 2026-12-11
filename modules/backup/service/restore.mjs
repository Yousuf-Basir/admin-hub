#!/usr/bin/env node
// Restore an admin hub backup (.ahb from Google Drive) into this machine's hub. Normally run through
// `sudo admin-hub restore <file>`, which stops the hub first and starts it again afterwards.
//   sudo node restore.mjs <backup.ahb> [--state /var/lib/admin-hub] [--env /etc/admin-hub/hub.env] [--force]
// Asks for the backup passphrase (not echoed; or BACKUP_PASSPHRASE), decrypts, and unpacks data/ and secrets/ into
// the state folder with their original owners (hubd re-owns them for this machine's accounts on start).
// The backed-up hub.env is written only if this machine has none. Refuses to overwrite an existing vault without
// --force. Backups made by the Docker version (data/ + secrets/ only) restore the same way.
import * as fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { decrypt } from './lib/archive.js';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : dflt; };
const state = path.resolve(opt('--state', process.env.HUB_STATE ?? '/var/lib/admin-hub'));
const envFile = path.resolve(opt('--env', process.env.HUB_ENV ?? '/etc/admin-hub/hub.env'));
const force = args.includes('--force');
const rest = args.filter((a) => a !== '--force');
const [file] = rest;
if (!file || rest.length > 1 || rest.some((a) => a.startsWith('--'))) { console.error('usage: restore.mjs <backup.ahb> [--state DIR] [--env FILE] [--force]'); process.exit(2); }
if (fs.existsSync(path.join(state, 'data/vault/vault.sqlite')) && !force) {
  console.error(`${state} already has a vault; use --force to overwrite it`);
  process.exit(2);
}

async function ask(prompt) {
  if (process.env.BACKUP_PASSPHRASE) return process.env.BACKUP_PASSPHRASE;
  process.stdout.write(prompt);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  let s = '';
  for await (const chunk of process.stdin) {
    for (const ch of chunk.toString('utf8')) {
      if (ch === '\r' || ch === '\n') { if (process.stdin.isTTY) process.stdin.setRawMode(false); process.stdout.write('\n'); return s; }
      if (ch === '\u0003') process.exit(130);
      if (ch === '\u007f') s = s.slice(0, -1); else s += ch;
    }
  }
  return s;
}

const plain = decrypt(fs.readFileSync(file), await ask('Backup passphrase: '));
fs.mkdirSync(state, { recursive: true, mode: 0o755 });
// GNU tar (Linux) and bsdtar (macOS) both take these options.
const tar = (argv) => spawnSync('tar', argv, { input: plain, maxBuffer: 1024 ** 3 });
const list = tar(['-tzf', '-']);
if (list.status !== 0) { console.error(`tar failed: ${String(list.stderr).trim()}`); process.exit(1); }
const names = String(list.stdout).split('\n').map((n) => n.replace(/^\.\//, ''));
const bad = names.find((n) => n && (path.isAbsolute(n) || n.split('/').includes('..')));
if (bad) { console.error(`Refusing a backup with path ${bad}`); process.exit(1); }

const x = tar(['-xzf', '-', '--numeric-owner', '-p', '-C', state, '--exclude', './etc', '--exclude', 'etc']);
if (x.status !== 0) { console.error(`tar failed: ${String(x.stderr).trim()}`); process.exit(1); }
let envNote = '';
if (names.includes('etc/hub.env')) {
  if (fs.existsSync(envFile)) envNote = ` Kept this machine's ${envFile} (the backup's copy was not applied).`;
  else {
    const e = tar(['-xzOf', '-', './etc/hub.env']);
    const text = e.status === 0 ? e.stdout : tar(['-xzOf', '-', 'etc/hub.env']).stdout;
    fs.mkdirSync(path.dirname(envFile), { recursive: true, mode: 0o755 });
    fs.writeFileSync(envFile, text, { mode: 0o644 });
    envNote = ` Wrote ${envFile} from the backup.`;
  }
}
console.log(`Restored data/ and secrets/ into ${state}.${envNote} Next: start the hub (admin-hub start), then reconnect Google Drive on the Backup page.`);
