import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createFormatter, extractJson } from '../lib/format.js';
import { openVault } from '../lib/store.js';
import { createApp } from '../server.js';

const reply = (status, body) => async () => ({ ok: status < 400, status, json: async () => body });
const chat = (content) => reply(200, { choices: [{ message: { content } }] });

test('formats a note, keeps values verbatim, and flags values the AI changed', async () => {
  let sent;
  const fetchImpl = async (url, opts) => { sent = { url, opts }; return chat('```json\n' + JSON.stringify({
    title: 'Demo DB', tags: ['DB'], fields: [
      { label: 'Host', value: 'db.example.test', secret: false },
      { label: 'Password', value: 'synthetic-Pa55', secret: true },
      { label: 'Port', value: '9999', secret: false },
      { label: 'Notes', value: 'db host db.example.test\npass: synthetic-Pa55', secret: false },
      { label: 'Empty', value: '  ' },
    ] }) + '\n```')(); };
  const format = createFormatter({ url: 'http://ai', token: 'tok', fetchImpl });
  const r = await format('db host db.example.test\n\nsomething else\npass: synthetic-Pa55');
  assert.equal(sent.url, 'http://ai/v1/chat/completions');
  assert.equal(sent.opts.headers.Authorization, 'Bearer tok');
  const body = JSON.parse(sent.opts.body);
  assert.equal(body.model, 'gpt-6-luna');
  assert.ok(!('temperature' in body) && !('response_format' in body), 'only parameters the gateway accepts');
  assert.equal(r.title, 'Demo DB');
  assert.deepEqual(r.tags, ['db']);
  assert.deepEqual(r.fields.map((f) => [f.label, f.value, f.secret]), [['Host', 'db.example.test', false], ['Password', 'synthetic-Pa55', true], ['Port', '9999', false], ['Notes', 'db host db.example.test\npass: synthetic-Pa55', false]]);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /: Port$/, 'only the invented value is flagged, not lines gathered from different places');
});

test('errors are friendly and nothing is invented on bad output', async () => {
  await assert.rejects(createFormatter({ url: 'u', token: 't', fetchImpl: reply(429, { error: { code: 'busy' } }) })('x'), /busy/);
  await assert.rejects(createFormatter({ url: 'u', token: 't', fetchImpl: chat('sorry, I cannot') })('x'), /usable/);
  await assert.rejects(createFormatter({ url: 'u', token: 't', fetchImpl: chat('{"title":"t","fields":[]}') })('x'), /fields/);
  await assert.rejects(createFormatter({ url: 'u', token: 't', fetchImpl: async () => { throw new Error('down'); } })('x'), /reach/);
  await assert.rejects(createFormatter({ url: 'u', token: 't', fetchImpl: chat('{}') })('   '), /Paste/);
  assert.deepEqual(extractJson('noise {"a":1} tail'), { a: 1 });
});

test('the format endpoint saves nothing and is audited without the note', async () => {
  const v = openVault({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vault-fmt-')), 'v.sqlite'), key: randomBytes(32) });
  const T = 'k'.repeat(48);
  const format = createFormatter({ url: 'u', token: 't', fetchImpl: chat('{"title":"X","fields":[{"label":"Key","value":"synthetic-abc"}]}') });
  const handler = createApp({ token: T, vault: v, format, log: {} });
  const res = await new Promise((resolve) => {
    const req = Object.assign((async function* () { yield Buffer.from(JSON.stringify({ text: 'key synthetic-abc' })); })(), { method: 'POST', url: '/api/format', headers: { 'x-vault-token': T, 'content-type': 'application/json', 'x-grafana-user': 'me' } });
    handler(req, { writeHead(s) { this.s = s; }, end(b) { resolve({ status: this.s, body: JSON.parse(b) }); } });
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.result.fields[0].value, 'synthetic-abc');
  assert.equal(v.search('').length, 0, 'nothing saved');
  const audit = v.audit();
  assert.deepEqual(audit.map((a) => [a.actor, a.action]), [['grafana:me', 'ai-format']]);
  assert.ok(!JSON.stringify(audit).includes('synthetic'));
});
