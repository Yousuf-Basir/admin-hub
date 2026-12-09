// Google sign-in (OAuth 2.0 + PKCE, drive.file scope) and the few Drive calls backups need.
import { createHash, randomBytes } from 'node:crypto';

export const SCOPES = 'openid email https://www.googleapis.com/auth/drive.file';
const TOKEN = 'https://oauth2.googleapis.com/token';
const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';

const b64url = (b) => b.toString('base64url');

export function authUrl({ clientId, redirectUri }) {
  const state = b64url(randomBytes(24));
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const q = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES,
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true',
    state, code_challenge: challenge, code_challenge_method: 'S256',
  });
  return { url: `https://accounts.google.com/o/oauth2/v2/auth?${q}`, state, verifier };
}

async function json(res, what) {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = body.error_description || body.error?.message || body.error || `HTTP ${res.status}`;
    throw Object.assign(new Error(`${what}: ${reason}`), { status: res.status === 401 || body.error === 'invalid_grant' ? 401 : 502 });
  }
  return body;
}

export async function exchangeCode({ clientId, clientSecret, redirectUri, code, verifier, fetchImpl = fetch }) {
  const t = await json(await fetchImpl(TOKEN, {
    method: 'POST',
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: verifier }),
    signal: AbortSignal.timeout(20000),
  }), 'Google sign-in failed');
  if (!t.refresh_token) throw new Error('Google did not return a refresh token; remove the app at myaccount.google.com/permissions and connect again');
  if (!String(t.scope ?? '').split(' ').includes('https://www.googleapis.com/auth/drive.file')) throw new Error('Drive access was not granted; tick the Drive permission when connecting');
  // The ID token comes straight from Google's token endpoint over TLS; read the email from its payload.
  const email = t.id_token ? JSON.parse(Buffer.from(t.id_token.split('.')[1], 'base64url').toString('utf8')).email : '';
  return { refreshToken: t.refresh_token, email };
}

export function createDrive({ clientId, clientSecret, refreshToken, fetchImpl = fetch }) {
  let access = null, expires = 0;
  async function token() {
    if (access && Date.now() < expires - 60000) return access;
    const t = await json(await fetchImpl(TOKEN, {
      method: 'POST',
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }),
      signal: AbortSignal.timeout(20000),
    }), 'Google access expired or was revoked; connect Google Drive again');
    access = t.access_token; expires = Date.now() + t.expires_in * 1000;
    return access;
  }
  const call = async (url, opts = {}, what = 'Google Drive request failed') => json(await fetchImpl(url, {
    ...opts, headers: { Authorization: `Bearer ${await token()}`, ...opts.headers }, signal: AbortSignal.timeout(opts.timeoutMs ?? 30000),
  }), what);
  const q = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

  return {
    // Find (or create) the backup folder. drive.file only sees folders this app created.
    async folder(name, knownId) {
      if (knownId) {
        const f = await fetchImpl(`${DRIVE}/files/${knownId}?fields=id,trashed`, { headers: { Authorization: `Bearer ${await token()}` } });
        if (f.ok && !(await f.json()).trashed) return knownId;
      }
      const found = await call(`${DRIVE}/files?${new URLSearchParams({ q: `name='${q(name)}' and mimeType='${FOLDER}' and trashed=false`, fields: 'files(id)', spaces: 'drive' })}`);
      if (found.files?.[0]) return found.files[0].id;
      return (await call(`${DRIVE}/files?fields=id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, mimeType: FOLDER }) }, 'Could not create the Drive folder')).id;
    },
    async upload(folderId, name, buf) {
      const start = await fetchImpl(`${UPLOAD}/files?uploadType=resumable&fields=id,name,size,md5Checksum,createdTime`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'application/octet-stream', 'X-Upload-Content-Length': String(buf.length) },
        body: JSON.stringify({ name, parents: [folderId], mimeType: 'application/octet-stream' }),
        signal: AbortSignal.timeout(30000),
      });
      if (!start.ok) await json(start, 'Upload could not start');
      const res = await fetchImpl(start.headers.get('location'), { method: 'PUT', headers: { 'Content-Length': String(buf.length) }, body: buf, signal: AbortSignal.timeout(600000) });
      return json(res, 'Upload failed');
    },
    async list(folderId) {
      const r = await call(`${DRIVE}/files?${new URLSearchParams({ q: `'${q(folderId)}' in parents and trashed=false and name contains 'admin-hub-backup-'`, orderBy: 'createdTime desc', fields: 'files(id,name,size,createdTime,md5Checksum)', pageSize: '100' })}`);
      return r.files ?? [];
    },
    async remove(id) {
      const res = await fetchImpl(`${DRIVE}/files/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${await token()}` }, signal: AbortSignal.timeout(30000) });
      if (!res.ok && res.status !== 404) await json(res, 'Could not delete an old backup');
    },
  };
}

export async function revoke(refreshToken, fetchImpl = fetch) {
  await fetchImpl(`https://oauth2.googleapis.com/revoke?${new URLSearchParams({ token: refreshToken })}`, { method: 'POST', signal: AbortSignal.timeout(15000) }).catch(() => {});
}
