// Clients for the media-stack APIs. Addresses and keys come from the module's
// settings (data/media-cleanup/settings.json); they never reach the browser.
// Apps without an address are treated as not installed.
const NAME = { radarr: 'radarr', sonarr: 'sonarr', qb: 'qbittorrent', jellyfin: 'jellyfin', seerr: 'seerr' };

export function createUpstream({ settings, timeoutMs = 15000 }) {
  let qbCookie = '';
  let qbFor = '';
  const conf = (app) => settings().apps?.[NAME[app]] ?? {};
  const has = (app) => Boolean(conf(app).url);

  async function qbLogin(c, base) {
    const r = await fetch(base + '/api/v2/auth/login', {
      method: 'POST',
      headers: { Referer: base },
      body: new URLSearchParams({ username: c.username ?? '', password: c.password ?? '' }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    qbCookie = r.headers.getSetCookie().map((x) => x.split(';')[0]).join('; ');
    qbFor = [base, c.username, c.password].join('\n');
    if (!r.ok || !qbCookie) throw new Error('qBittorrent sign-in failed');
  }

  async function request(app, route, options = {}) {
    const c = conf(app);
    if (!c.url) throw new Error(`${NAME[app]} is not set up (Media Manager → Settings)`);
    const base = c.url.replace(/\/+$/, '');
    if (app === 'qb' && (!qbCookie || qbFor !== [base, c.username, c.password].join('\n'))) await qbLogin(c, base);
    const auth = {
      qb: { Cookie: qbCookie, Referer: base },
      jellyfin: { Authorization: `MediaBrowser Token="${c.apiKey ?? ''}"` },
      radarr: { 'X-Api-Key': c.apiKey ?? '' },
      sonarr: { 'X-Api-Key': c.apiKey ?? '' },
      seerr: { 'X-Api-Key': c.apiKey ?? '' },
    }[app];
    const headers = { ...auth, ...(options.json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...options.headers };
    const body = options.json !== undefined ? JSON.stringify(options.json) : options.body;
    const res = await fetch(base + route, { method: options.method ?? 'GET', headers, body, signal: AbortSignal.timeout(options.timeoutMs ?? timeoutMs) });
    // qBittorrent sessions expire; re-authenticate once for reads only, never replay a mutation.
    if (app === 'qb' && [401, 403].includes(res.status) && (options.method ?? 'GET') === 'GET' && !options.retried) {
      await res.body?.cancel();
      qbCookie = '';
      return request(app, route, { ...options, retried: true });
    }
    if (options.allow404 && res.status === 404) { await res.body?.cancel(); return null; }
    if (!res.ok) { await res.body?.cancel(); throw new Error(`${NAME[app]} ${options.method ?? 'GET'} ${route.split('?')[0]} failed (HTTP ${res.status})`); }
    const text = await res.text();
    if (options.text) return text; // qBittorrent answers some calls with plain text ("Ok.", "2.11.4")
    return text ? JSON.parse(text) : null;
  }

  // Settings page "Test connections": one cheap authenticated call per app.
  async function test() {
    const probes = { radarr: '/api/v3/system/status', sonarr: '/api/v3/system/status', jellyfin: '/System/Info', seerr: '/api/v1/settings/main' };
    const out = {};
    for (const app of Object.keys(NAME)) {
      if (!has(app)) { out[NAME[app]] = { ok: null, message: 'Not set up' }; continue; }
      try {
        if (app === 'qb') { const c = conf(app); await qbLogin(c, c.url.replace(/\/+$/, '')); }
        else await request(app, probes[app], { timeoutMs: 8000 });
        out[NAME[app]] = { ok: true, message: 'Connected' };
      } catch (e) {
        const text = `${e.message} ${e.cause?.code ?? ''}`;
        out[NAME[app]] = { ok: false, message: /HTTP 40[13]|sign-in failed/.test(text) ? 'Wrong API key or password' : /fetch failed|aborted|timeout|ENOTFOUND|ECONNREFUSED|EAI_AGAIN/i.test(text) ? 'Cannot reach this address' : e.message };
      }
    }
    return out;
  }

  return { request, has, test };
}
