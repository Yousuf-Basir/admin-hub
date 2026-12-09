#!/usr/bin/env node
// Restore an admin hub backup (.ahb from Google Drive) into a checkout of the repo.
//   sudo node modules/backup/service/restore.mjs <backup.ahb> [repo-dir]
// Asks for the backup passphrase (not echoed), decrypts, and unpacks data/ and
// secrets/ with their original owners. Refuses to overwrite an existing vault.
// Then: docker compose up -d, and connect Google Drive again on the Backup page.
import * as fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { decrypt } from './lib/archive.js';

const [file, dir = process.cwd()] = process.argv.slice(2).filter((a) => a !== '--force');
const force = process.argv.includes('--force');
if (!file) { console.error('usage: node restore.mjs <backup.ahb> [repo-dir] [--force]'); process.exit(2); }
const repo = path.resolve(dir);
if (!fs.existsSync(path.join(repo, 'compose.yaml'))) { console.error(`${repo} is not an admin-hub checkout`); process.exit(2); }
if (fs.existsSync(path.join(repo, 'data/vault/vault.sqlite')) && !force) { console.error('This checkout already has a vault; use --force to overwrite it'); process.exit(2); }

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
const tar = spawnSync('tar', ['-xzf', '-', '--numeric-owner', '-p', '-C', repo], { input: plain, maxBuffer: 1024 ** 3 });
if (tar.status !== 0) { console.error(`tar failed: ${String(tar.stderr).trim()}`); process.exit(1); }
console.log(`Restored data/ and secrets/ into ${repo}. Next: docker compose up -d, then reconnect Google Drive on the Backup page.`);
