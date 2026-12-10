// Settings (data/settings.json) and run state (data/state.json).
import * as fs from 'node:fs';
import { KINDS } from './rules.js';

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

// Rules on a fresh install. Each built-in kind appears once; "Old files" can be added more times.
export const DEFAULT_RULES = [
  { id: 'docker-images', kind: 'docker-images', enabled: true },
  { id: 'docker-build-cache', kind: 'docker-build-cache', enabled: true },
  { id: 'docker-volumes-anon', kind: 'docker-volumes-anon', enabled: true },
  { id: 'docker-volumes', kind: 'docker-volumes', enabled: false },
  { id: 'codex-releases', kind: 'codex-releases', enabled: true },
  { id: 'hermes-tools', kind: 'hermes-tools', enabled: true },
  { id: 'uv-cache', kind: 'uv-cache', enabled: true },
  { id: 'npm-cache', kind: 'npm-cache', enabled: true },
  { id: 'bun-cache', kind: 'bun-cache', enabled: true },
  { id: 'claude-versions', kind: 'claude-versions', enabled: true },
  { id: 'browser-cache', kind: 'browser-cache', enabled: true },
  { id: 'pm2-logs', kind: 'pm2-logs', enabled: true },
  { id: 'journal', kind: 'journal', enabled: true },
  { id: 'apt-cache', kind: 'apt-cache', enabled: true },
  { id: 'chrome-headless', kind: 'old-files', name: 'Old headless Chrome profiles', enabled: true, params: { folder: '/root/.config/google-chrome-headless', pattern: 'scoped_dir*', olderThanDays: 2 } },
  { id: 'node-modules', kind: 'node-modules', enabled: false },
  { id: 'next-builds', kind: 'next-builds', enabled: false },
];

// Default time zone: HUB_TIMEZONE or TZ, else the host's /etc/localtime (seen through PID 1), else UTC.
export function hostTimezone() {
  const env = process.env.HUB_TIMEZONE || process.env.TZ;
  if (env && validTz(env)) return env;
  for (const f of ['/proc/1/root/etc/localtime', '/etc/localtime']) {
    try { const z = /zoneinfo\/(.+)$/.exec(fs.readlinkSync(f))?.[1]; if (z && validTz(z)) return z; } catch { /* not a link */ }
  }
  for (const f of ['/proc/1/root/etc/timezone', '/etc/timezone']) {
    try { const z = fs.readFileSync(f, 'utf8').trim(); if (z && validTz(z)) return z; } catch { /* missing */ }
  }
  return 'UTC';
}

function validTz(tz) { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } }

export function validate(input = {}) {
  const sched = input.schedule ?? {};
  const frequency = sched.frequency ?? 'daily';
  if (!['daily', 'weekly', 'off'].includes(frequency)) throw bad('Schedule must be daily, weekly or off');
  const time = String(sched.time ?? '03:00');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw bad('Time must look like 03:00');
  const weekday = sched.weekday ?? 'fri';
  if (!WEEKDAYS.includes(weekday)) throw bad('Weekday must be sun … sat');
  const timezone = String(input.timezone ?? hostTimezone());
  if (!validTz(timezone)) throw bad(`Unknown time zone "${timezone}"`);

  const given = Array.isArray(input.rules) ? input.rules : DEFAULT_RULES;
  const ids = new Set();
  const rules = given.map((r) => {
    const kind = KINDS[r.kind];
    if (!kind) throw bad(`Unknown rule type "${r.kind}"`);
    const id = String(r.id ?? '').trim();
    if (!/^[a-z0-9-]{1,40}$/.test(id) || ids.has(id)) throw bad(`Rule id "${id}" is invalid or repeated`);
    ids.add(id);
    const name = String(r.name ?? kind.label).trim().slice(0, 60) || kind.label;
    const params = kind.validate({ ...kind.defaults, ...(r.params ?? {}) });
    return { id, kind: r.kind, name, enabled: kind.manual ? false : Boolean(r.enabled), params };
  });
  // Built-in kinds added in later versions show up (switched off) in existing settings.
  for (const d of DEFAULT_RULES) {
    if (!KINDS[d.kind].multiple && !rules.some((r) => r.kind === d.kind)) {
      const kind = KINDS[d.kind];
      rules.push({ id: ids.has(d.id) ? `${d.id}-${rules.length}` : d.id, kind: d.kind, name: d.name ?? kind.label, enabled: false, params: kind.validate({ ...kind.defaults, ...(d.params ?? {}) }) });
    }
  }
  if (rules.length > 40) throw bad('At most 40 rules');
  return { schedule: { frequency, time, weekday }, timezone, rules };
}

function jsonFile(file, fallback, check = (x) => x) {
  let current;
  return {
    get() {
      if (!current) {
        try { current = check(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (e) { if (e.code !== 'ENOENT') throw e; current = check(fallback()); }
      }
      return current;
    },
    save(v) {
      const s = check(v);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(s, null, 2), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
      current = s;
      return s;
    },
  };
}
export const createSettings = (file) => jsonFile(file, () => ({}), validate);
export const createState = (file) => jsonFile(file, () => ({ lastScheduled: null, runs: [], freedTotal: 0 }));

// Local date/time parts in a time zone.
const formatters = new Map();
export function localParts(date, timeZone) {
  if (!formatters.has(timeZone)) formatters.set(timeZone, new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' }));
  const p = Object.fromEntries(formatters.get(timeZone).formatToParts(date).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, weekday: p.weekday.toLowerCase().slice(0, 3) };
}

// Is a scheduled run due at `now`? Returns the slot key (local date) or null.
export function dueSlot(settings, now, lastScheduled) {
  const { frequency, time, weekday } = settings.schedule;
  if (frequency === 'off') return null;
  const p = localParts(now, settings.timezone);
  if (frequency === 'weekly' && p.weekday !== weekday) return null;
  if (p.time < time || p.date === lastScheduled) return null;
  // Only within 2 hours after the set time (a restart later in the day does not trigger a run).
  const [h, m] = time.split(':').map(Number), [nh, nm] = p.time.split(':').map(Number);
  if (nh * 60 + nm - (h * 60 + m) > 120) return null;
  return p.date;
}

export function nextRun(settings, now = new Date(), lastScheduled = null) {
  if (settings.schedule.frequency === 'off') return null;
  for (let t = Math.ceil(now.getTime() / 60000) * 60000, end = t + 8 * 86400000; t < end; t += 60000) {
    const d = new Date(t), p = localParts(d, settings.timezone);
    if (p.time === settings.schedule.time && p.date !== lastScheduled && (settings.schedule.frequency === 'daily' || p.weekday === settings.schedule.weekday)) return d.toISOString();
  }
  return null;
}
