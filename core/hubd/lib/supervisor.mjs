// Runs a fixed list of processes: starts them in order, restarts crashed ones with backoff,
// stops them cleanly (modules first, then the core in reverse start order).
// Each process gets its own process group so stopping it also stops anything it started.
import { spawn as nodeSpawn } from 'node:child_process';
import readline from 'node:readline';

export const BACKOFF = [1000, 2000, 5000, 10000, 30000];

export function createSupervisor({
  specs,
  spawn = nodeSpawn,
  kill = (pid, sig) => process.kill(pid, sig),
  log = (line) => process.stdout.write(line + '\n'),
  asRoot = process.getuid?.() === 0,
  backoff = BACKOFF,
  stableMs = 60000, // a process that ran this long starts again from the shortest delay
  stopTimeoutMs = 10000,
  onChange = () => {},
  now = Date.now,
  timers = { setTimeout, clearTimeout },
}) {
  const width = Math.max(...specs.map((s) => s.name.length), 6);
  const procs = new Map(specs.map((s) => [s.name, { spec: s, state: 'stopped', pid: null, restarts: 0, fails: 0, startedAt: null, lastExit: null, timer: null, child: null, waiters: [] }]));
  let shuttingDown = false;
  const say = (name, text) => log(`${name.padEnd(width)} | ${text}`);
  const changed = () => { try { onChange(status()); } catch { /* status file is best effort */ } };

  function pipe(name, stream) {
    if (!stream) return;
    readline.createInterface({ input: stream }).on('line', (line) => say(name, line));
  }

  function start(name) {
    const p = procs.get(name);
    if (!p || p.child) return;
    if (p.timer) { timers.clearTimeout(p.timer); p.timer = null; }
    const s = p.spec;
    const opts = { cwd: s.cwd, env: s.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] };
    if (asRoot && s.user) Object.assign(opts, { uid: s.user.uid, gid: s.user.gid });
    let child;
    try {
      child = spawn(s.cmd, s.args ?? [], opts);
    } catch (err) {
      say(name, `hubd: cannot start: ${err.message}`);
      return exited(p, null, { code: null, signal: null, error: err.message });
    }
    p.child = child;
    p.pid = child.pid ?? null;
    p.state = 'running';
    p.startedAt = now();
    say(name, `hubd: started pid ${p.pid}${s.user && asRoot ? ` as ${s.user.name}` : ''}`);
    pipe(name, child.stdout);
    pipe(name, child.stderr);
    let done = false;
    const finish = (info) => { if (!done) { done = true; exited(p, child, info); } };
    child.on('error', (err) => finish({ code: null, signal: null, error: err.message }));
    child.on('exit', (code, signal) => finish({ code, signal }));
    changed();
  }

  function exited(p, child, info) {
    const name = p.spec.name;
    if (child && p.child !== child) return;
    p.child = null;
    p.pid = null;
    p.lastExit = { ...info, at: now() };
    const ranMs = p.startedAt ? now() - p.startedAt : 0;
    for (const w of p.waiters.splice(0)) w();
    if (p.state === 'stopping' || shuttingDown) {
      p.state = 'stopped';
      say(name, `hubd: stopped (${info.signal ?? `code ${info.code}`})`);
      return changed();
    }
    if (p.state === 'restarting') {
      p.state = 'stopped';
      p.restarts += 1;
      start(name);
      return;
    }
    p.fails = ranMs >= stableMs ? 1 : p.fails + 1;
    const delay = backoff[Math.min(p.fails - 1, backoff.length - 1)];
    p.state = 'backoff';
    say(name, `hubd: exited (${info.error ?? info.signal ?? `code ${info.code}`}), restarting in ${delay / 1000}s`);
    p.timer = timers.setTimeout(() => { p.timer = null; p.restarts += 1; start(name); }, delay);
    changed();
  }

  function signal(p, sig) {
    if (!p.pid) return;
    try { kill(-p.pid, sig); } catch { try { kill(p.pid, sig); } catch { /* already gone */ } }
  }

  // Stop one process; resolves when it has exited (SIGKILL after stopTimeoutMs).
  function stopOne(name, next = 'stopping') {
    const p = procs.get(name);
    if (!p) return Promise.resolve();
    if (p.timer) { timers.clearTimeout(p.timer); p.timer = null; }
    if (!p.child) { p.state = 'stopped'; changed(); return Promise.resolve(); }
    p.state = next;
    changed();
    return new Promise((resolve) => {
      const t = timers.setTimeout(() => { say(name, 'hubd: did not stop in time, killing'); signal(p, 'SIGKILL'); }, stopTimeoutMs);
      p.waiters.push(() => { timers.clearTimeout(t); resolve(); });
      signal(p, 'SIGTERM');
    });
  }

  function status() {
    return specs.map((s) => {
      const p = procs.get(s.name);
      return { name: s.name, module: Boolean(s.module), port: s.port ?? null, user: s.user?.name ?? null, state: p.state, pid: p.pid,
        restarts: p.restarts, startedAt: p.startedAt, lastExit: p.lastExit };
    });
  }

  return {
    status,
    startAll() { for (const s of specs) start(s.name); },
    start(name) { const p = procs.get(name); if (!p) throw new Error(`unknown component ${name}`); p.fails = 0; start(name); },
    stop(name) { if (!procs.has(name)) throw new Error(`unknown component ${name}`); return stopOne(name); },
    restart(name) {
      const p = procs.get(name);
      if (!p) throw new Error(`unknown component ${name}`);
      p.fails = 0;
      if (!p.child) { start(name); return Promise.resolve(); }
      return stopOne(name, 'restarting');
    },
    async stopAll() {
      shuttingDown = true;
      await Promise.all(specs.filter((s) => s.module).map((s) => stopOne(s.name)));
      for (const s of specs.filter((x) => !x.module).reverse()) await stopOne(s.name);
    },
  };
}
