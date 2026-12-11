#!/usr/bin/env node
// Stdio MCP server giving Hermes search/read/add/update/delete on the vault.
// Newline-delimited JSON-RPC 2.0; stdout carries protocol messages only.
import * as fs from 'node:fs';
import path from 'node:path';
import * as readline from 'node:readline';
import { openVault, loadKey } from './lib/store.js';

// The installed hub keeps its vault in <HUB_STATE>/data/vault (default /var/lib/admin-hub); VAULT_DB / VAULT_KEY_FILE
// point elsewhere (e.g. a development checkout).
const STATE = process.env.HUB_STATE ?? '/var/lib/admin-hub';
const DB = process.env.VAULT_DB ?? `${STATE}/data/vault/vault.sqlite`;
// Started as root (e.g. by an agent running as root): act as the vault's own account, so SQLite's -wal/-shm files
// stay owned by it and the Vault page keeps working.
if (process.getuid?.() === 0) {
  const st = fs.statSync(path.dirname(DB));
  if (st.uid !== 0) { process.setgid(st.gid); process.setuid(st.uid); }
}
const vault = openVault({ file: DB, key: loadKey(process.env.VAULT_KEY_FILE ?? `${STATE}/secrets/vault_key`) });
// Name recorded in the audit log for this agent: `--agent <name>` or VAULT_AGENT, otherwise the
// name the MCP client reports when it connects (e.g. claude-code, codex-mcp-client), else "mcp-agent".
const argAt = process.argv.indexOf('--agent');
const configured = (argAt > 0 ? process.argv[argAt + 1] : process.env.VAULT_AGENT) ?? '';
const clean = (n) => String(n ?? '').trim().replace(/[^A-Za-z0-9._@-]+/g, '-').slice(0, 40);
if (configured && !clean(configured)) throw new Error('--agent needs a name such as claude or codex');
let WHO = clean(configured) || 'mcp-agent';

const fieldSchema = {
  type: 'array', minItems: 1,
  items: { type: 'object', required: ['label', 'value'], properties: {
    label: { type: 'string', description: 'Field name, e.g. Username, Password, API key, Host, Notes' },
    value: { type: 'string' },
    secret: { type: 'boolean', description: 'Hide the value in the Grafana page until revealed (default true). Use false for usernames, URLs, hosts.' },
  } },
};

const TOOLS = [
  { name: 'search', description: 'Search vault entries by words in title, tags or field names. Returns metadata only (id, title, tags, field names), never values. Empty query lists everything.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    run: (a) => ({ entries: vault.search(a.query ?? '', WHO) }) },
  { name: 'get', description: 'Read one entry including all field values. Never repeat values in chat replies to the owner; use them only inside tools (files, commands, logins).',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    run: (a) => ({ entry: vault.get(a.id, WHO) }) },
  { name: 'add', description: 'Create an entry.',
    inputSchema: { type: 'object', required: ['title', 'fields'], properties: { title: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, fields: fieldSchema } },
    run: (a) => ({ entry: vault.add(a, WHO) }) },
  { name: 'update', description: 'Change an entry. Any of title, tags, fields may be given; fields replaces the whole field list, so read the entry first and send every field to keep.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, title: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, fields: fieldSchema } },
    run: ({ id, ...rest }) => ({ entry: vault.update(id, rest, WHO) }) },
  { name: 'delete', description: 'Permanently delete an entry. Only when the owner asked for it.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    run: (a) => ({ deleted: vault.remove(a.id, WHO) }) },
];

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return; // notifications
  if (method === 'initialize') {
    if (!configured && params?.clientInfo?.name) WHO = clean(params.clientInfo.name) || WHO;
    return send({ id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'yousuf-vault', version: '1.0.0' } } });
  }
  if (method === 'ping') return send({ id, result: {} });
  if (method === 'tools/list') return send({ id, result: { tools: TOOLS.map(({ run, ...t }) => t) } });
  if (method === 'tools/call') {
    const tool = TOOLS.find((t) => t.name === params?.name);
    if (!tool) return send({ id, error: { code: -32602, message: `Unknown tool ${params?.name}` } });
    try {
      return send({ id, result: { content: [{ type: 'text', text: JSON.stringify(tool.run(params.arguments ?? {})) }] } });
    } catch (e) {
      return send({ id, result: { isError: true, content: [{ type: 'text', text: e.status ? e.message : 'Vault error' }] } });
    }
  }
  return send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: 'Parse error' } }); }
  handle(msg);
}).on('close', () => { vault.close(); process.exit(0); });
