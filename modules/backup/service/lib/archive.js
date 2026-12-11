// Backup archive: consistent SQLite snapshots + all module data and secrets,
// packed with tar and encrypted with a passphrase (scrypt + AES-256-GCM).
import * as fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const MAGIC = Buffer.from('AHB1');
const KDF = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
// Not backed up: metrics history (large, rebuildable), generated config, and this module's own state (re-connect Drive after a restore).
export const SKIP = ['data/prometheus', 'data/runtime', 'data/backup'];

export function encrypt(plain, passphrase) {
  const salt = randomBytes(16), iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, KDF);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, salt, iv, c.getAuthTag(), body]);
}

export function decrypt(blob, passphrase) {
  if (!blob.subarray(0, 4).equals(MAGIC)) throw new Error('Not an admin hub backup file');
  const key = scryptSync(passphrase, blob.subarray(4, 20), 32, KDF);
  const d = createDecipheriv('aes-256-gcm', key, blob.subarray(20, 32));
  d.setAuthTag(blob.subarray(32, 48));
  try { return Buffer.concat([d.update(blob.subarray(48)), d.final()]); } catch { throw new Error('Wrong passphrase or damaged file'); }
}

// Plain chunked copy into a new 0600 file (never follows the destination's old permissions).
function copy(src, dest) {
  const i = fs.openSync(src, 'r'), o = fs.openSync(dest, 'w', 0o600);
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n; (n = fs.readSync(i, buf, 0, buf.length, null)) > 0;) fs.writeSync(o, buf, 0, n);
  } finally { fs.closeSync(i); fs.closeSync(o); }
}

const isSqlite = (p) => {
  try { const fd = fs.openSync(p, 'r'); const b = Buffer.alloc(16); fs.readSync(fd, b, 0, 16, 0); fs.closeSync(fd); return b.toString('latin1') === 'SQLite format 3\0'; } catch { return false; }
};

// Copy a live SQLite database (main file + WAL) and fold the WAL into the copy; retry if the copy is torn.
function snapshotSqlite(src, dest) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    copy(src, dest);
    if (fs.existsSync(src + '-wal')) copy(src + '-wal', dest + '-wal');
    let ok = false;
    try {
      const db = new DatabaseSync(dest);
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      ok = db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok';
      db.exec('PRAGMA journal_mode = DELETE');
      db.close();
    } catch { ok = false; }
    for (const s of ['-wal', '-shm', '-journal']) fs.rmSync(dest + s, { force: true });
    if (ok) return;
  }
  throw new Error(`Could not take a consistent copy of ${src}`);
}

// Stage hubDir/{data,secrets} (minus SKIP) and the hub settings file (as etc/hub.env) into a temp folder and return
// a .tar.gz buffer plus a summary.
export function buildArchive(hubDir, tmpDir, { envFile = null } = {}) {
  const stage = fs.mkdtempSync(path.join(tmpDir, 'stage-'));
  const summary = { files: 0, databases: 0, bytes: 0 };
  try {
    const walk = (rel) => {
      if (SKIP.includes(rel)) return;
      const abs = path.join(hubDir, rel);
      const st = fs.lstatSync(abs);
      const out = path.join(stage, rel);
      if (st.isDirectory()) {
        fs.mkdirSync(out, { recursive: true });
        for (const name of fs.readdirSync(abs).sort()) {
          if (/-(wal|shm|journal)$/.test(name) || name === '.gitkeep') continue;
          walk(path.posix.join(rel, name));
        }
        fs.chmodSync(out, st.mode & 0o777);
        fs.chownSync(out, st.uid, st.gid); // keep owners; hubd's init re-owns anything that differs on another machine
      } else if (st.isFile()) {
        if (isSqlite(abs)) { snapshotSqlite(abs, out); summary.databases++; } else copy(abs, out);
        fs.chmodSync(out, st.mode & 0o777);
        fs.chownSync(out, st.uid, st.gid);
        summary.files++;
        summary.bytes += fs.statSync(out).size;
      }
    };
    for (const top of ['data', 'secrets']) if (fs.existsSync(path.join(hubDir, top))) walk(top);
    if (envFile && fs.existsSync(envFile)) {
      fs.mkdirSync(path.join(stage, 'etc'), { mode: 0o755 });
      copy(envFile, path.join(stage, 'etc/hub.env'));
      fs.chmodSync(path.join(stage, 'etc/hub.env'), 0o644);
      summary.files++;
    }
    const tar = spawnSync('tar', ['-czf', '-', '--numeric-owner', '-C', stage, '.'], { maxBuffer: 2 * 1024 ** 3 });
    if (tar.status !== 0) throw new Error(`tar failed: ${String(tar.stderr).trim()}`);
    return { archive: tar.stdout, summary };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

export const md5 = (buf) => createHash('md5').update(buf).digest('hex');
