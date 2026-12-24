import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseClaude, parseCodex, quotaMetrics } from '../lib/quota.js';
import { dashboard, validate } from '../lib/disk.js';
import fs from 'node:fs';

const now = Date.UTC(2026, 11, 31, 23);
test('dashboard keeps existing panels and puts selected quotas in one new panel', () => {
  const base = JSON.parse(fs.readFileSync(new URL('../dashboard-base.json', import.meta.url)));
  assert.equal(dashboard(validate({}), base).panels.length, 4);
  assert.throws(() => validate({ quotaSources: ['codex', 'codex'] }), /distinct/);
  const panels = dashboard(validate({ quotaSources: ['codex', 'claude'] }), base, new Set(), { codex: { label: 'Codex' }, claude: { label: 'Claude Code' } }).panels;
  assert.equal(panels.length, 5);
  assert.deepEqual(panels.map((p) => p.id), [4, 5, 1, 2, 3]);
  assert.deepEqual(panels[1].options.quota.map((t) => t.name), ['Codex', 'Claude Code']);
  assert.equal(panels[1].targets.length, 12);
  assert.deepEqual(panels.map((p) => p.gridPos.y), [0, 13, 25, 25, 25]);
});
test('Claude reads only account-wide windows, distinguishes a missing session, and handles year rollover', () => {
  const s = 'Current week (all models)\n █ 99% used\n Resets Jan 1, 8pm (UTC)\nCurrent week (Fable)\n 71% used';
  assert.deepEqual(parseClaude(s, now), { weekly: { remaining: 1, reset: Date.UTC(2027, 0, 1, 20) / 1000 } });
  assert.deepEqual(parseClaude('Current session\n10% used\nResets 11:45pm (UTC)\n'+s, now).session, { remaining: 90, reset: Date.UTC(2026,11,31,23,45)/1000 });
  assert.deepEqual(parseClaude('Usage: 0 input, 0 output', now), {});
});

test('Codex windows follow duration and expired or stale data is not exported', () => {
  const future = now / 1000 + 3600;
  const windows = parseCodex({ rateLimits: { primary: { windowDurationMins: 10080, usedPercent: 100, resetsAt: future }, secondary: { windowDurationMins: 300, usedPercent: 19, resetsAt: now / 1000 - 1 } } });
  const samples = new Map([['codex', { at: now, windows }]]);
  assert.match(quotaMetrics(['codex'], samples, now), /window="weekly"\} 0/);
  assert.doesNotMatch(quotaMetrics(['codex'], samples, now), /window="session"/);
  assert.equal(quotaMetrics(['codex'], samples, now + 30 * 60 * 1000), '');
});

test('parses Claude usage lines with promo and day suffixes', () => {
  const screen = `Current week (all models) · Up to 2x
  ████▌  67% used
  Resets Dec 27, 8pm (UTC) · day 4 of 7
  Current week (Fable)
  65% used`;
  assert.deepEqual(parseClaude(screen, Date.UTC(2026, 11, 24)), { weekly: { remaining: 33, reset: Date.UTC(2026, 11, 27, 20) / 1000 } });
});
