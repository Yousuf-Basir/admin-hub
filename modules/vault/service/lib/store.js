// Encrypted credential store shared by the Grafana page service and the MCP server.
// Titles, tags and field labels are plaintext so they can be searched; every
// field value is inside one AES-256-GCM blob per entry, bound to the entry id.
import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';

export const LIMITS = { title: 200, tags: 20, tag: 40, fields: 50, label: 100, value: 20000 };

export class VaultError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function loadKey(file) {
  const key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
  if (key.length !== 32) throw new Error('Vault key must be 32 bytes, base64-encoded');
  return key;
}

function seal(key, id, data) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(id));
  const body = Buffer.concat([c.update(JSON.stringify(data), 'utf8'), c.final()]);
  return Buffer.concat([Buffer.from([1]), iv, c.getAuthTag(), body]);
}

function unseal(key, id, blob) {
  const b = Buffer.from(blob);
  if (b[0] !== 1) throw new Error('Unknown vault record format');
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(1, 13));
  d.setAAD(Buffer.from(id));
  d.setAuthTag(b.subarray(13, 29));
  return JSON.parse(Buffer.concat([d.update(b.subarray(29)), d.final()]).toString('utf8'));
}

// Validate and normalise user input; returns { title, tags, fields }.
export function clean(input, { partial = false } = {}) {
  if (!input || typeof input !== 'object') throw new VaultError('Expected an object');
  const out = {};
  if (!partial || input.title !== undefined) {
    const title = String(input.title ?? '').trim();
    if (!title || title.length > LIMITS.title || /[\r\n]/.test(title)) throw new VaultError(`Title is required, one line, at most ${LIMITS.title} characters`);
    out.title = title;
  }
  if (!partial || input.tags !== undefined) {
    const tags = input.tags ?? [];
    if (!Array.isArray(tags) || tags.length > LIMITS.tags) throw new VaultError(`At most ${LIMITS.tags} tags`);
    out.tags = [...new Set(tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))];
    if (out.tags.some((t) => t.length > LIMITS.tag || /[\r\n,]/.test(t))) throw new VaultError(`Tags are single words or phrases up to ${LIMITS.tag} characters, without commas`);
  }
  if (!partial || input.fields !== undefined) {
    const fields = input.fields;
    if (!Array.isArray(fields) || !fields.length || fields.length > LIMITS.fields) throw new VaultError(`Between 1 and ${LIMITS.fields} fields`);
    out.fields = fields.map((f) => {
      const label = String(f?.label ?? '').trim();
      const value = String(f?.value ?? '');
      if (!label || label.length > LIMITS.label || /[\r\n]/.test(label)) throw new VaultError(`Every field needs a one-line name up to ${LIMITS.label} characters`);
      if (!value.trim()) throw new VaultError(`Field "${label}" has no value`);
      if (value.length > LIMITS.value) throw new VaultError(`Field "${label}" is longer than ${LIMITS.value} characters`);
      return { label, value, secret: f.secret !== false };
    });
  }
  return out;
}

export function openVault({ file, key, actor = 'unknown' }) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  fs.chmodSync(file, 0o600);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS entries (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, tags TEXT NOT NULL, labels TEXT NOT NULL,
      data BLOB NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS audit (
      at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, entry_id TEXT, title TEXT) STRICT;`);

  const meta = (r) => ({ id: r.id, title: r.title, tags: JSON.parse(r.tags), labels: JSON.parse(r.labels), createdAt: r.created_at, updatedAt: r.updated_at });
  const now = () => new Date().toISOString();
  const log = (who, action, id, title) => db.prepare('INSERT INTO audit VALUES (?, ?, ?, ?, ?)').run(now(), who ?? actor, action, id ?? null, title ?? null);
  const row = (id) => {
    const r = db.prepare('SELECT * FROM entries WHERE id = ?').get(String(id));
    if (!r) throw new VaultError('No entry with that id', 404);
    return r;
  };
  const tx = (fn) => { db.exec('BEGIN IMMEDIATE'); try { const v = fn(); db.exec('COMMIT'); return v; } catch (e) { db.exec('ROLLBACK'); throw e; } };

  return {
    // Metadata only: matches every word against title, tags and field names.
    search(query = '', who) {
      const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
      const rows = db.prepare('SELECT id, title, tags, labels, created_at, updated_at FROM entries ORDER BY title COLLATE NOCASE').all().map(meta);
      const hits = words.length ? rows.filter((e) => { const hay = [e.title, ...e.tags, ...e.labels].join('\n').toLowerCase(); return words.every((w) => hay.includes(w)); }) : rows;
      if (who) log(who, words.length ? 'search' : 'list');
      return hits;
    },
    get(id, who) {
      const r = row(id);
      log(who, 'view', r.id, r.title);
      return { ...meta(r), fields: unseal(key, r.id, r.data) };
    },
    add(input, who) {
      const { title, tags, fields } = clean(input);
      const id = randomUUID();
      const t = now();
      tx(() => {
        db.prepare('INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, title, JSON.stringify(tags), JSON.stringify(fields.map((f) => f.label)), seal(key, id, fields), t, t);
        log(who, 'add', id, title);
      });
      return meta(row(id));
    },
    update(id, input, who) {
      const patch = clean(input, { partial: true });
      return tx(() => {
        const r = row(id);
        const fields = patch.fields ?? unseal(key, r.id, r.data);
        const title = patch.title ?? r.title;
        const tags = patch.tags ?? JSON.parse(r.tags);
        db.prepare('UPDATE entries SET title = ?, tags = ?, labels = ?, data = ?, updated_at = ? WHERE id = ?')
          .run(title, JSON.stringify(tags), JSON.stringify(fields.map((f) => f.label)), seal(key, r.id, fields), now(), r.id);
        log(who, 'update', r.id, title);
        return meta(row(r.id));
      });
    },
    remove(id, who) {
      return tx(() => {
        const r = row(id);
        db.prepare('DELETE FROM entries WHERE id = ?').run(r.id);
        log(who, 'delete', r.id, r.title);
        return { id: r.id, title: r.title };
      });
    },
    // Audit an action that touches no entry (e.g. sending a note to the AI formatter).
    note(who, action) { log(who, action); },
    audit(limit = 100) {
      return db.prepare('SELECT * FROM audit ORDER BY rowid DESC LIMIT ?').all(Math.min(Number(limit) || 100, 1000));
    },
    close() { db.close(); },
  };
}
