import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const exec = promisify(execFile);
const names = ['session', 'weekly', 'budget'];
const usd = (v) => Number.isFinite(v) && v >= 0;
const vaultEntryId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function parseOpenRouter(data, at = Date.now()) {
  const { limit, limit_remaining: left, limit_reset: period, usage } = data ?? {};
  const date = new Date(at), y = date.getUTCFullYear(), m = date.getUTCMonth(), d = date.getUTCDate();
  const cadence = period === 'daily' ? 1 : period === 'weekly' ? 2 : period === 'monthly' ? 3 : 0;
  let reset = null;
  if (cadence === 1) reset = Date.UTC(y, m, d + 1) / 1000;
  if (cadence === 2) reset = Date.UTC(y, m, d + (8 - (date.getUTCDay() || 7))) / 1000;
  if (cadence === 3) reset = Date.UTC(y, m + 1, 1) / 1000;
  if (limit === null && left === null && usd(usage)) return { at, windows: { budget: { usedUsd: usage, remainingUsd: null, limitUsd: null, remaining: null, reset: null, cadence: 0 } } };
  if (!usd(limit) || !Number.isFinite(left) || left > limit || (!cadence && period != null)) throw Error('Invalid OpenRouter budget');
  const usedUsd = limit - left;
  return { at, windows: { budget: { usedUsd, remainingUsd: Math.max(0, left), limitUsd: limit, remaining: limit ? Math.max(0, left) / limit * 100 : 0, reset, cadence } } };
}

async function readOpenRouter(source, { vaultOrigin, vaultToken, fetcher = fetch } = {}) {
  if (!vaultEntryId.test(source.vaultEntry) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(vaultOrigin ?? '') || !vaultToken) throw Error('OpenRouter needs the local Vault');
  const get = async (url, headers) => {
    const r = await fetcher(url, { headers, redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw Error(`Quota source HTTP ${r.status}`);
    return r.json();
  };
  const saved = await get(`${vaultOrigin}/api/entries/${source.vaultEntry}`, { 'X-Vault-Token': await vaultToken(), 'X-Grafana-User': 'ai-quota' });
  const matches = saved.entry?.fields?.filter(({ label }) => label === source.vaultField);
  const key = matches?.length === 1 && typeof matches[0].value === 'string' ? matches[0].value.trim() : null;
  if (!key || !/^sk-or-v1-[a-f0-9]{64}$/i.test(key)) throw Error('OpenRouter key missing or malformed');
  const headers = { Authorization: `Bearer ${key}` };
  const [budget, wallet] = await Promise.allSettled([
    get('https://openrouter.ai/api/v1/key', headers).then(({ data }) => parseOpenRouter(data)),
    get('https://openrouter.ai/api/v1/credits', headers),
  ]);
  const result = budget.status === 'fulfilled' ? budget.value : { at: Date.now(), windows: {} };
  const data = wallet.status === 'fulfilled' ? wallet.value?.data : null;
  if (usd(data?.total_credits) && usd(data?.total_usage)) {
    result.account = { at: result.at, total: data.total_credits, used: data.total_usage, remaining: data.total_credits - data.total_usage };
  }
  if (!result.account && budget.status === 'rejected') throw budget.reason;
  return result;
}
const months = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
export const quotaId = /^[a-z0-9][a-z0-9_-]{0,39}$/;

function window(used, reset) {
  if (!Number.isFinite(used) || used < 0 || used > 100) return null;
  return { remaining: 100 - used, reset: Number.isFinite(reset) && reset > 0 ? reset : null };
}

export function parseCodex(result) {
  const data = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  if (data?.limitId && data.limitId !== 'codex') return {};
  const out = {};
  for (const row of [data?.primary, data?.secondary]) {
    const key = row?.windowDurationMins === 300 ? 'session' : row?.windowDurationMins === 10080 ? 'weekly' : null;
    const value = window(row?.usedPercent, row?.resetsAt);
    if (key && value) out[key] = value;
  }
  return out;
}

function resetUtc(text, now) {
  const m = text.match(/^Resets\s+(?:([A-Za-z]{3})\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*\((?:UTC|GMT)\)(?:\s*·.*)?$/i);
  if (!m) return null;
  const [, mon, day, h, min, ap] = m;
  if (+h > (ap ? 12 : 23) || (ap && +h < 1) || +(min ?? 0) > 59 || (mon && !months.includes(mon.toLowerCase()))) return null;
  const d = new Date(now);
  const year = d.getUTCFullYear(), month = mon ? months.indexOf(mon.toLowerCase()) : d.getUTCMonth();
  const hour = ap ? +h % 12 + (ap.toLowerCase() === 'pm' ? 12 : 0) : +h;
  let at = Date.UTC(year, month, day ? +day : d.getUTCDate(), hour, +(min ?? 0));
  if (at < now) at = mon ? Date.UTC(year + 1, month, +day, hour, +(min ?? 0)) : at + 86400000;
  return at - now <= 8 * 86400000 && at >= now ? at / 1000 : null;
}

export function parseClaude(screen, now = Date.now()) {
  const out = {};
  let key;
  for (const raw of screen.split('\n')) {
    const line = raw.trim();
    if (/^Current session\s*$/i.test(line)) { key = 'session'; continue; }
    if (/^Current week \(all models\)\s*(?:·.*)?$/i.test(line)) { key = 'weekly'; continue; }
    if (/^(Current |Usage credits|Extra usage|Esc to)/i.test(line)) key = null;
    if (!key) continue;
    const percent = line.match(/(\d+(?:\.\d+)?)\s*%\s*(used|left|remaining)\s*$/i);
    if (percent) {
      const v = window(percent[2].toLowerCase() === 'used' ? +percent[1] : 100 - +percent[1], null);
      if (v) out[key] = v;
    }
    if (out[key] && /^Resets\s/i.test(line)) out[key].reset = resetUtc(line, now);
  }
  return out;
}

export function loadQuotaSources(file) {
  if (!file) return {};
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length > 16) throw Error('Invalid quota source file');
  return Object.fromEntries(Object.entries(data).map(([id, source]) => {
    const absolute = (p) => typeof p === 'string' && path.isAbsolute(p);
    if (!quotaId.test(id) || !source || !['codex', 'claude', 'file', 'openrouter'].includes(source.type) ||
        (source.type === 'openrouter' ? !vaultEntryId.test(source.vaultEntry) || typeof source.vaultField !== 'string' || !source.vaultField.trim() :
          source.type === 'file' ? !absolute(source.file) : !absolute(source.bin) || !absolute(source.home)) ||
        (source.type === 'claude' && (!absolute(source.cwd) || !absolute(source.tmux)))) throw Error('Invalid quota source');
    const label = source.label ?? id;
    if (typeof label !== 'string' || !label.trim() || label.length > 50 || /[\x00-\x1f]/.test(label)) throw Error('Invalid quota source label');
    if (source.sessionLimit !== undefined && typeof source.sessionLimit !== 'boolean') throw Error('Invalid quota source sessionLimit');
    return [id, { ...source, label: label.trim() }];
  }));
}

async function readCodex({ bin, home }) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ['app-server', '--listen', 'stdio://'], { cwd: home, env: cliEnv(home), stdio: ['pipe', 'pipe', 'ignore'] });
    let finished = false, buf = '';
    const timer = setTimeout(() => finish(Error('Codex quota timed out')), 12000);
    function finish(err, result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      p.stdin.destroy(); p.kill();
      if (err) reject(err); else resolve(result);
    }
    const send = (body) => p.stdin.write(JSON.stringify(body) + '\n');
    p.once('error', finish); p.once('close', () => finish(Error('Codex exited')));
    p.stdin.on('error', finish);
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (chunk) => {
      if (finished) return;
      buf += chunk;
      if (buf.length > 512000) return finish(Error('Oversized Codex response'));
      let i;
      while (!finished && (i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg?.id === 1 && msg.result) {
          send({ method: 'initialized' }); send({ id: 2, method: 'account/rateLimits/read' });
        } else if (msg?.id === 2 || (msg?.id === 1 && msg.error)) {
          if (!msg.result) finish(Error('Codex quota unavailable')); else finish(null, parseCodex(msg.result));
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'admin-hub-quota', version: '1.0.0' } } });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const cliEnv = (HOME) => ({ HOME, PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', TZ: 'UTC', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', DISABLE_AUTOUPDATER: '1' });
async function readClaude({ bin, home, cwd, tmux }) {
  if ((await fs.promises.readdir(cwd)).length) throw Error('Claude monitoring directory must be empty');
  const env = cliEnv(home);
  const socket = 'hub-quota-' + randomUUID();
  const call = async (...args) => (await exec(tmux, ['-L', socket, '-f', '/dev/null', ...args], { env, timeout: 2200, maxBuffer: 100000 })).stdout;
  try {
    await call('new-session', '-d', '-x', '145', '-y', '65', '-c', cwd, bin, '--safe-mode', '--permission-mode', 'plan', '--no-chrome');
    let ready = false;
    for (let i = 0; i < 18; i++) {
      const screen = await call('capture-pane', '-p');
      if (/trust this folder|trust this directory|Quick safety check/i.test(screen)) throw Error('Claude monitoring directory is not trusted');
      if (screen.includes('❯')) { ready = true; break; }
      await sleep(250);
    }
    if (!ready) return {};
    await call('send-keys', '-l', '/usage'); await sleep(450); await call('send-keys', 'Enter');
    for (let i = 0; i < 24; i++) {
      const screen = await call('capture-pane', '-p');
      const windows = parseClaude(screen);
      if (Object.keys(windows).length) return windows;
      if (/failed to load usage|rate limited|log in to claude/i.test(screen)) return {};
      await sleep(300);
    }
    return {};
  } finally { await call('kill-server').catch(() => {}); }
}

export async function readQuota(source, options) {
  if (source.type === 'openrouter') return readOpenRouter(source, options);
  if (source.type === 'codex') return { at: Date.now(), windows: await readCodex(source) };
  if (source.type === 'claude') return { at: Date.now(), windows: await readClaude(source) };
  // Custom collectors atomically replace a normalized JSON file; the hub never runs a command supplied from settings.
  const f = await fs.promises.open(source.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await f.stat();
    if (!stat.isFile() || stat.size > 16384) throw Error('Invalid quota sample file');
    const buf = Buffer.alloc(16385);
    const { bytesRead } = await f.read(buf);
    if (bytesRead > 16384) throw Error('Oversized quota sample file');
    return JSON.parse(buf.toString('utf8', 0, bytesRead));
  } finally { await f.close(); }
}

export function quotaMetrics(ids, samples, now = Date.now()) {
  return ids.flatMap((id) => {
    const sample = samples.get(id);
    if (!quotaId.test(id) || !Number.isFinite(sample?.at) || sample.at > now + 30000 || now - sample.at > 20 * 60000) return [];
    const a = sample.account;
    const accountTags = `{source="${id}",window="account"}`;
    const accountMetrics = usd(a?.total) && usd(a?.used) ? [
      `hub_ai_quota_checked_seconds${accountTags} ${Math.floor(sample.at / 1000)}\n`,
      `hub_ai_quota_limit_usd${accountTags} ${a.total}\n`,
      `hub_ai_quota_used_usd${accountTags} ${a.used}\n`,
      `hub_ai_quota_remaining_usd${accountTags} ${a.total - a.used}\n`,
    ] : [];
    return accountMetrics.concat(names.flatMap((name) => {
      const w = sample.windows?.[name];
      if (name === 'budget') {
        if (!usd(w?.usedUsd) || (w.reset != null && (!Number.isFinite(w.reset) || w.reset * 1000 <= now))) return [];
        const budgetTags = `{source="${id}",window="budget"}`;
        return [`hub_ai_quota_checked_seconds${budgetTags} ${Math.floor(sample.at / 1000)}\n`, `hub_ai_quota_used_usd${budgetTags} ${w.usedUsd}\n`,
          ...(usd(w.remainingUsd) && usd(w.limitUsd) && usd(w.remaining) && w.remaining <= 100 ? [
            `hub_ai_quota_remaining_usd${budgetTags} ${w.remainingUsd}\n`, `hub_ai_quota_limit_usd${budgetTags} ${w.limitUsd}\n`,
            `hub_ai_quota_remaining_percent${budgetTags} ${w.remaining}\n`] : []),
          ...(w.reset ? [`hub_ai_quota_reset_seconds${budgetTags} ${w.reset}\n`] : []),
          `hub_ai_quota_cadence${budgetTags} ${[1, 2, 3].includes(w.cadence) ? w.cadence : 0}\n`];
      }
      if (!Number.isFinite(w?.remaining) || w.remaining < 0 || w.remaining > 100 ||
          (w.reset != null && (!Number.isFinite(w.reset) || w.reset * 1000 <= now || w.reset * 1000 > now + 8 * 86400000))) return [];
      const tags = `{source="${id}",window="${name}"}`;
      return [`hub_ai_quota_remaining_percent${tags} ${w.remaining}\n`, `hub_ai_quota_checked_seconds${tags} ${Math.floor(sample.at / 1000)}\n`,
        ...(w.reset ? [`hub_ai_quota_reset_seconds${tags} ${w.reset}\n`] : [])];
    }));
  }).join('');
}
