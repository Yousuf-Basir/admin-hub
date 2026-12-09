// Media cleanup settings, kept in /data/settings.json (mode 0600). Secrets
// (API keys, the qBittorrent password) are never sent back to the browser.
import * as fs from 'node:fs';
import path from 'node:path';

const APPS = ['radarr', 'sonarr', 'qbittorrent', 'jellyfin', 'seerr'];
const SECRET = { radarr: 'apiKey', sonarr: 'apiKey', jellyfin: 'apiKey', seerr: 'apiKey', qbittorrent: 'password' };

export const DEFAULTS = {
  // Folders (inside the mounted media folder) that hold media and may be cleaned.
  roots: [],
  // The path the media apps use for the mounted media folder (e.g. /data in *arr containers).
  appPathPrefix: '/data',
  // Radarr/Sonarr quality profile used for new downloads from Search.
  qualityProfile: 'HD-1080p',
  apps: Object.fromEntries(APPS.map((a) => [a, { url: '' }])),
};

function validate(s) {
  if (!Array.isArray(s.roots) || s.roots.length > 50) throw Object.assign(new Error('Pick up to 50 media folders'), { status: 400 });
  s.roots = [...new Set(s.roots.map((r) => String(r).trim().replace(/^\/+|\/+$/g, '')).filter(Boolean))];
  for (const r of s.roots) if (r.split('/').some((p) => p === '..' || p === '.')) throw Object.assign(new Error(`Invalid folder: ${r}`), { status: 400 });
  // A root inside another root would make the outer one delete the inner one's media.
  for (const a of s.roots) for (const b of s.roots) if (a !== b && b.startsWith(a + '/')) throw Object.assign(new Error(`"${b}" is inside "${a}"; keep only one of them`), { status: 400 });
  s.appPathPrefix = '/' + String(s.appPathPrefix ?? '/data').trim().replace(/^\/+|\/+$/g, '');
  s.qualityProfile = String(s.qualityProfile ?? '').trim().slice(0, 60) || DEFAULTS.qualityProfile;
  for (const a of APPS) {
    const url = String(s.apps[a]?.url ?? '').trim();
    if (url && !/^https?:\/\/[^\s/]+/.test(url)) throw Object.assign(new Error(`${a}: address must start with http:// or https://`), { status: 400 });
    s.apps[a].url = url.replace(/\/+$/, '');
  }
  return s;
}

export function createSettings(file) {
  let current;
  const load = () => {
    if (current) return current;
    try { current = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; current = structuredClone(DEFAULTS); }
    current = { ...structuredClone(DEFAULTS), ...current, apps: { ...structuredClone(DEFAULTS.apps), ...current.apps } };
    return current;
  };
  return {
    get: load,
    // What the page sees: secrets replaced by whether they are set.
    view() {
      const s = load();
      return {
        roots: s.roots,
        appPathPrefix: s.appPathPrefix,
        qualityProfile: s.qualityProfile,
        apps: Object.fromEntries(APPS.map((a) => {
          const { [SECRET[a]]: secret, ...rest } = s.apps[a] ?? {};
          return [a, { ...rest, [SECRET[a] + 'Set']: Boolean(secret) }];
        })),
      };
    },
    // Partial update; a secret left empty keeps the stored one.
    save(input) {
      const s = structuredClone(load());
      if (input.roots !== undefined) s.roots = input.roots;
      if (input.appPathPrefix !== undefined) s.appPathPrefix = input.appPathPrefix;
      if (input.qualityProfile !== undefined) s.qualityProfile = input.qualityProfile;
      for (const a of APPS) {
        const inApp = input.apps?.[a];
        if (!inApp) continue;
        s.apps[a] = { ...s.apps[a], url: inApp.url ?? s.apps[a].url };
        if (a === 'qbittorrent' && inApp.username !== undefined) s.apps[a].username = String(inApp.username);
        const secret = inApp[SECRET[a]];
        if (typeof secret === 'string' && secret) s.apps[a][SECRET[a]] = secret;
        if (inApp.clear) delete s.apps[a][SECRET[a]];
      }
      validate(s);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
      current = s;
      return this.view();
    },
  };
}
