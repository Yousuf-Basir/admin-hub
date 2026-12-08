// HTTP API for the Grafana Vault page. Reached only through Grafana's
// Admin-only plugin proxy, which adds X-Vault-Token and X-Grafana-User.
import http from 'node:http';
import * as fs from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { openVault, loadKey } from './lib/store.js';
import { createFormatter } from './lib/format.js';

export function createApp({ token, vault, format, log = console }) {
  const expected = Buffer.from(token);
  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify(body));
  };
  async function readJson(req) {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw Object.assign(new Error('JSON body required'), { status: 415 });
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 1_200_000) throw Object.assign(new Error('Request too large'), { status: 413 });
      chunks.push(c);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
  }

  return async function handler(req, res) {
    try {
      const given = Buffer.from(String(req.headers['x-vault-token'] ?? ''));
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return send(res, 401, { error: 'Not authorised' });
      const who = `grafana:${String(req.headers['x-grafana-user'] ?? 'unknown').slice(0, 100)}`;
      const url = new URL(req.url, 'http://local');
      const route = url.pathname.replace(/\/+$/, '');
      if (req.method === 'GET' && route === '/api/health') return send(res, 200, { ok: true });
      if (req.method === 'GET' && route === '/api/entries') return send(res, 200, { entries: vault.search(url.searchParams.get('q') ?? ''), ai: Boolean(format) });
      if (req.method === 'POST' && route === '/api/entries') return send(res, 201, { entry: vault.add(await readJson(req), who) });
      if (req.method === 'POST' && route === '/api/format') {
        if (!format) return send(res, 503, { error: 'AI formatting is not configured' });
        const body = await readJson(req);
        const result = await format(body.text);
        vault.note?.(who, 'ai-format');
        return send(res, 200, { result });
      }
      if (req.method === 'GET' && route === '/api/audit') return send(res, 200, { audit: vault.audit(url.searchParams.get('limit')) });
      const m = route.match(/^\/api\/entries\/([0-9a-f-]{36})$/);
      if (m && req.method === 'GET') return send(res, 200, { entry: vault.get(m[1], who) });
      if (m && req.method === 'PUT') return send(res, 200, { entry: vault.update(m[1], await readJson(req), who) });
      if (m && req.method === 'DELETE') return send(res, 200, { deleted: vault.remove(m[1], who) });
      return send(res, 404, { error: 'Not found' });
    } catch (e) {
      // Errors we raise ourselves (with a status) carry safe, user-facing text; anything else stays generic.
      const status = e.status ?? 500;
      if (status >= 500) log.error?.(`vault: ${e.status ? e.message : 'internal error'}`); // never log bodies or values
      return send(res, status, { error: e.status ? e.message : 'Vault error' });
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const token = fs.readFileSync(process.env.TOKEN_FILE ?? '/run/secrets/vault_api_token', 'utf8').trim();
  if (token.length < 32) throw new Error('Service token is missing or too short');
  const vault = openVault({ file: process.env.VAULT_DB ?? '/data/vault.sqlite', key: loadKey(process.env.VAULT_KEY_FILE ?? '/run/secrets/vault_key') });
  const codexToken = process.env.CODEX_TOKEN_FILE && fs.existsSync(process.env.CODEX_TOKEN_FILE) ? fs.readFileSync(process.env.CODEX_TOKEN_FILE, 'utf8').trim() : '';
  const format = codexToken && process.env.CODEX_URL ? createFormatter({ url: process.env.CODEX_URL.replace(/\/+$/, ''), token: codexToken, model: process.env.CODEX_MODEL || 'gpt-6-luna' }) : null;
  const server = http.createServer(createApp({ token, vault, format }));
  server.requestTimeout = 200000;
  const host = process.env.HOST ?? '127.0.0.1', port = Number(process.env.PORT ?? 3043);
  server.listen(port, host, () => console.log(`vault listening on ${host}:${port}`));
}
