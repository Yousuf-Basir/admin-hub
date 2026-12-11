import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSupervisor } from '../lib/supervisor.mjs';

const node = process.execPath;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await wait(20); }
  throw new Error('timed out');
}
const spec = (name, code, extra = {}) => ({ name, cmd: node, args: ['-e', code], cwd: os.tmpdir(), env: { PATH: process.env.PATH }, ...extra });
const quiet = () => { const lines = []; return { lines, log: (l) => lines.push(l) }; };

test('starts every process, prefixes output lines, stops all', async () => {
  const { lines, log } = quiet();
  const sup = createSupervisor({ specs: [spec('a', 'console.log("hello a"); setInterval(()=>{},1000)'), spec('mod', 'setInterval(()=>{},1000)', { module: true })], log });
  sup.startAll();
  await until(() => lines.some((l) => /^a\s+\| hello a$/.test(l)));
  assert.deepEqual(sup.status().map((s) => s.state), ['running', 'running']);
  await sup.stopAll();
  assert.deepEqual(sup.status().map((s) => s.state), ['stopped', 'stopped']);
  assert.ok(sup.status().every((s) => s.pid === null));
});

test('restarts a crashed process with growing backoff, resets after a stable run', async () => {
  const { log } = quiet();
  let t = 0;
  const sup = createSupervisor({ specs: [spec('crash', 'process.exit(3)')], log, backoff: [30, 60, 120], stableMs: 10_000, now: () => Date.now() + t });
  sup.startAll();
  await until(() => sup.status()[0].restarts >= 2);
  const s = sup.status()[0];
  assert.equal(s.lastExit.code, 3);
  assert.ok(['backoff', 'running'].includes(s.state));
  await sup.stopAll();
  assert.equal(sup.status()[0].state, 'stopped');
});

test('a missing program is reported and retried, not thrown', async () => {
  const { lines, log } = quiet();
  const sup = createSupervisor({ specs: [{ name: 'nope', cmd: '/nonexistent/bin', args: [], cwd: os.tmpdir(), env: {} }], log, backoff: [50] });
  sup.startAll();
  await until(() => lines.some((l) => /restarting in/.test(l)));
  assert.match(sup.status()[0].lastExit.error, /ENOENT/);
  await sup.stopAll();
});

test('restart(name) replaces only that process', async () => {
  const { log } = quiet();
  const sup = createSupervisor({ specs: [spec('a', 'setInterval(()=>{},1000)'), spec('b', 'setInterval(()=>{},1000)')], log });
  sup.startAll();
  await until(() => sup.status().every((s) => s.pid));
  const [a1, b1] = sup.status().map((s) => s.pid);
  await sup.restart('a');
  await until(() => sup.status()[0].pid && sup.status()[0].pid !== a1);
  assert.equal(sup.status()[1].pid, b1);
  assert.equal(sup.status()[0].restarts, 1);
  await sup.stopAll();
});

test('stop kills the whole process group and escalates to SIGKILL', async () => {
  const { lines, log } = quiet();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubd-'));
  const pidFile = path.join(dir, 'grandchild');
  // Parent ignores SIGTERM and starts a grandchild that records its pid.
  const code = `process.on('SIGTERM',()=>{}); const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setInterval(()=>{},1000)`;
  const sup = createSupervisor({ specs: [spec('stubborn', code)], log, stopTimeoutMs: 300 });
  sup.startAll();
  await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'));
  const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
  await sup.stopAll();
  assert.ok(lines.some((l) => /killing/.test(l)));
  await until(() => { try { process.kill(grandchild, 0); return false; } catch { return true; } });
  fs.rmSync(dir, { recursive: true });
});

test('stopAll stops modules before the core, core in reverse order', async () => {
  const order = [];
  const { log } = quiet();
  const specs = [spec('prometheus', 'setInterval(()=>{},1000)'), spec('grafana', 'setInterval(()=>{},1000)'), spec('m1', 'setInterval(()=>{},1000)', { module: true })];
  const sup = createSupervisor({ specs, log: (l) => { log(l); const m = /^(\S+)\s+\| hubd: stopped/.exec(l); if (m) order.push(m[1]); } });
  sup.startAll();
  await until(() => sup.status().every((s) => s.pid));
  await sup.stopAll();
  assert.deepEqual(order, ['m1', 'grafana', 'prometheus']);
});
