// Backup settings (data/backup/settings.json, mode 0600) and schedule maths.
import * as fs from 'node:fs';

export const DEFAULTS = { clientId: '', clientSecret: '', passphrase: '', time: '04:00', timezone: 'Asia/Dhaka', keep: 2, folderName: 'Admin hub backups', google: null };
const bad = (m) => Object.assign(new Error(m), { status: 400 });

export function createSettings(file) {
  let cur;
  const write = (s) => { fs.writeFileSync(`${file}.tmp`, JSON.stringify(s, null, 2), { mode: 0o600 }); fs.renameSync(`${file}.tmp`, file); cur = s; };
  const api = {
    get() {
      if (!cur) { try { cur = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch (e) { if (e.code !== 'ENOENT') throw e; cur = { ...DEFAULTS }; } }
      return cur;
    },
    view() {
      const s = api.get();
      return { clientId: s.clientId, clientSecretSet: Boolean(s.clientSecret), passphraseSet: Boolean(s.passphrase), time: s.time, timezone: s.timezone, keep: s.keep, folderName: s.folderName,
        google: s.google ? { email: s.google.email, folderId: s.google.folderId ?? null, connectedAt: s.google.connectedAt } : null };
    },
    save(input) {
      const s = { ...api.get() };
      if (input.clientId !== undefined) s.clientId = String(input.clientId).trim();
      if (input.clientSecret) s.clientSecret = String(input.clientSecret).trim();
      if (input.passphrase !== undefined && input.passphrase !== '') {
        if (String(input.passphrase).length < 12) throw bad('Use a passphrase of at least 12 characters');
        s.passphrase = String(input.passphrase);
      }
      if (input.time !== undefined) { if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time)) throw bad('Time must look like 04:00'); s.time = input.time; }
      if (input.timezone !== undefined) {
        try { new Intl.DateTimeFormat('en', { timeZone: input.timezone }); } catch { throw bad('Unknown time zone (e.g. Asia/Dhaka)'); }
        s.timezone = input.timezone;
      }
      if (input.keep !== undefined) { const k = Number(input.keep); if (!Number.isInteger(k) || k < 1 || k > 30) throw bad('Keep between 1 and 30 backups'); s.keep = k; }
      if (input.folderName !== undefined) { const f = String(input.folderName).trim(); if (!f || f.length > 100) throw bad('Folder name is required'); if (f !== s.folderName && s.google) s.google = { ...s.google, folderId: null }; s.folderName = f; }
      // A different OAuth client invalidates the existing connection.
      if (input.clientId !== undefined && s.google && s.clientId !== api.get().clientId) s.google = null;
      write(s);
      return api.view();
    },
    setGoogle(g) { write({ ...api.get(), google: g }); },
  };
  return api;
}

// Offset of a time zone from UTC at a given instant, in ms (works without tzdata files; uses Intl).
function offset(at, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(at).filter((x) => x.type !== 'literal').map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(at / 1000) * 1000;
}

// Next instant after `now` when the wall clock in `tz` shows `time` (HH:MM).
export function nextRun(time, tz, now = Date.now()) {
  const [h, m] = time.split(':').map(Number);
  const local = new Date(now + offset(now, tz));
  for (let d = 0; d < 3; d++) {
    const guess = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + d, h, m);
    const at = guess - offset(guess, tz);
    if (at > now) return at;
  }
  throw new Error('Could not compute the next backup time');
}
