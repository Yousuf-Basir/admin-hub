import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseOpenRouter, readQuota, quotaMetrics } from '../lib/quota.js';
import { dashboard, validate } from '../lib/disk.js';

const at = Date.UTC(2026, 11, 18);
const capped = { limit: 10, limit_remaining: 9.75, limit_reset: 'monthly', usage: 23.25, usage_monthly: 0.25 };

test('OpenRouter uses key allowance, not lifetime spend, and computes the UTC monthly boundary', () => {
  const sample = parseOpenRouter(capped, at);
  assert.deepEqual(sample.windows.budget, { usedUsd: 0.25, remainingUsd: 9.75, limitUsd: 10, remaining: 97.5, reset: Date.UTC(2027, 0, 1) / 1000, cadence: 3 });
  const metrics = quotaMetrics(['openrouter'], new Map([['openrouter', sample]]), at);
  assert.match(metrics, /hub_ai_quota_used_usd\{source="openrouter",window="budget"\} 0\.25/);
  assert.match(metrics, /hub_ai_quota_reset_seconds/);
  assert.equal(quotaMetrics(['openrouter'], new Map([['openrouter', sample]]), at + 21 * 60000), '');
});

test('uncapped and unreported limits never look like a known remaining balance', () => {
  const budget = parseOpenRouter({ limit: null, limit_remaining: null, usage: 2 }, at).windows.budget;
  assert.equal(budget.usedUsd, 2);
  assert.equal(budget.remaining, null);
  assert.equal(budget.limitUsd, null);
  assert.throws(() => parseOpenRouter({ usage: 2 }, at));
  assert.throws(() => parseOpenRouter({ ...capped, limit_remaining: null }, at));
});

test('collector reads only the named Vault field and sends it only to OpenRouter with redirects disallowed', async () => {
  const key = 'sk-or-v1-' + 'b'.repeat(64);
  const seen = [];
  const source = { type: 'openrouter', vaultEntry: '00000000-0000-0000-0000-000000000000', vaultField: 'target' };
  const result = await readQuota(source, { vaultOrigin: 'http://127.0.0.1:3043', vaultToken: () => 'vault-test', fetcher: async (url, opts) => {
    seen.push([url, opts]);
    return Response.json(url.includes('/api/entries/') ? { entry: { fields: [{ label: 'target', value: key }] } } :
      url.endsWith('/credits') ? { data: { total_credits: 150, total_usage: 0.5 } } : { data: capped });
  } });
  assert.equal(result.windows.budget.remainingUsd, 9.75);
  assert.deepEqual(result.account, { at: result.at, total: 150, used: 0.5, remaining: 149.5 });
  const metrics = quotaMetrics(['openrouter'], new Map([['openrouter', result]]), result.at);
  assert.match(metrics, /hub_ai_quota_remaining_usd\{source="openrouter",window="account"\} 149\.5/);
  assert.deepEqual(seen.map(([url, opts]) => [url, opts.redirect]), [['http://127.0.0.1:3043/api/entries/' + source.vaultEntry, 'error'], ['https://openrouter.ai/api/v1/key', 'error'], ['https://openrouter.ai/api/v1/credits', 'error']]);
  assert.equal(seen[2][1].headers.Authorization, `Bearer ${key}`);
  assert.equal(seen[0][1].headers.Authorization, undefined);
  assert.equal(seen[1][1].headers.Authorization, `Bearer ${key}`);
  assert.equal(seen[1][1].headers['X-Vault-Token'], undefined);
});

test('credits permission errors do not suppress the key budget', async () => {
  const source = { type: 'openrouter', vaultEntry: '00000000-0000-0000-0000-000000000000', vaultField: 'target' };
  const result = await readQuota(source, { vaultOrigin: 'http://127.0.0.1:3043', vaultToken: () => 'vault-test', fetcher: async (url) =>
    url.endsWith('/credits') ? new Response(null, { status: 403 }) : Response.json(url.endsWith('/key') ? { data: capped } :
      { entry: { fields: [{ label: 'target', value: 'sk-or-v1-' + 'b'.repeat(64) }] } }) });
  assert.equal(result.account, undefined);
  assert.equal(result.windows.budget.remainingUsd, 9.75);
});

test('the shared dashboard gives OpenRouter one USD budget ring and separate account credits', () => {
  const base = JSON.parse(fs.readFileSync(new URL('../dashboard-base.json', import.meta.url)));
  const ai = dashboard(validate({ quotaSources: ['codex', 'openrouter'] }), base, new Set(), { openrouter: { type: 'openrouter', label: 'OpenRouter' } }).panels.find(({ id }) => id === 5);
  assert.deepEqual(ai.options.quota.map((tool) => tool.windows.map(({ name }) => name)), [['session', 'weekly'], ['budget']]);
  assert.ok(ai.targets.some(({ refId, expr }) => refId === ai.options.quota[1].account.total && expr.includes('window="account"')));
  assert.equal(new Set(ai.targets.map(({ refId }) => refId)).size, ai.targets.length);
});
