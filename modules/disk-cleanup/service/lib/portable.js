// Portable host helpers (Linux + macOS) for the features that used GNU-only options or /proc.
// Linux keeps the GNU tools (du -B1, rm --one-file-system, /proc); macOS uses BSD du, lsof/ps and Node.
// Same file in modules/hosted-apps/service/lib and modules/disk-cleanup/service/lib (modules stay self-contained).
import fs from 'node:fs';
import path from 'node:path';

export const isMac = (platform = process.platform) => platform === 'darwin';

// Allocated bytes per path in one du run (hardlinks inside the set count once). Missing paths are 0.
// exec(bin, args, opts) -> { stdout, code }.
export async function duSizes(exec, paths, platform = process.platform) {
  const out = new Map(paths.map((p) => [p, 0]));
  if (!paths.length) return out;
  if (!isMac(platform)) {
    const { stdout } = await exec('du', ['-s', '-B1', '-x', '--null', '--', ...paths], { allowFail: true });
    for (const rec of stdout.split('\0')) { const t = rec.indexOf('\t'); if (t > 0 && out.has(rec.slice(t + 1))) out.set(rec.slice(t + 1), Number(rec.slice(0, t))); }
    return out;
  }
  // BSD du: KiB, one "size<TAB>path" line per argument (no --null; paths with a newline count as 0).
  const { stdout } = await exec('du', ['-s', '-k', '-x', '--', ...paths], { allowFail: true });
  for (const line of stdout.split('\n')) { const t = line.indexOf('\t'); if (t > 0 && out.has(line.slice(t + 1))) out.set(line.slice(t + 1), Number(line.slice(0, t)) * 1024); }
  return out;
}

// Resolved path of an existing p, else null (realpath -e).
export async function realpathOrNull(p) {
  try { return await fs.promises.realpath(p); } catch { return null; }
}

// rm -rf --one-file-system for macOS: refuses (deleting nothing) when a folder below p is another filesystem.
export function removeOneFilesystem(p) {
  const st = fs.lstatSync(p);
  if (st.isDirectory()) {
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const f = path.join(d, e.name);
        if (fs.lstatSync(f).dev !== st.dev) throw Object.assign(new Error(`Refusing to delete ${p}: ${f} is another filesystem`), { status: 500 });
        walk(f);
      }
    };
    walk(p);
  }
  fs.rmSync(p, { recursive: true, force: true });
}

// Running processes: [{ pid, ppid, comm (base name), exe (full path on macOS), cwd, cgroup }].
export async function processes(exec, platform = process.platform) {
  if (!isMac(platform)) {
    const r = await exec('sh', ['-c', 'for p in /proc/[0-9]*; do c=$(readlink "$p/cwd" 2>/dev/null) || continue; s=$(cut -d" " -f4 "$p/stat" 2>/dev/null); g=$(grep -m1 -o "[^/]*\\.\\(service\\|scope\\)$" "$p/cgroup" 2>/dev/null); n=$(cat "$p/comm" 2>/dev/null); e=$(readlink "$p/exe" 2>/dev/null); printf "%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "${p#/proc/}" "$s" "$g" "$n" "$e" "$c"; done'], { allowFail: true });
    return r.stdout.split('\n').filter(Boolean).map((l) => {
      const [pid, ppid, cgroup, comm, exe, ...c] = l.split('\t');
      return { pid: Number(pid), ppid: Number(ppid), cgroup, comm, exe: exe.replace(/ \(deleted\)$/, ''), cwd: c.join('\t').replace(/ \(deleted\)$/, '') };
    });
  }
  // macOS: ps for parent and executable (comm is the full path), lsof for working folders.
  const ps = await exec('ps', ['-axo', 'pid=,ppid=,comm='], { allowFail: true });
  const lsof = await exec('lsof', ['-nP', '-a', '-d', 'cwd', '-F', 'pn'], { allowFail: true });
  const cwd = new Map();
  let pid = null;
  for (const line of lsof.stdout.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    else if (line[0] === 'n' && pid) cwd.set(pid, line.slice(1));
  }
  return ps.stdout.split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => {
    const p = Number(m[1]), exe = m[3].trim();
    return { pid: p, ppid: Number(m[2]), cgroup: '', comm: path.basename(exe), exe, cwd: cwd.get(p) ?? '' };
  });
}

// Command lines of every process as one string (to see whether a browser profile is open).
export async function processArgs(exec, platform = process.platform) {
  if (!isMac(platform)) return (await exec('sh', ['-c', "cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' ' '"], { allowFail: true })).stdout;
  return (await exec('ps', ['-axww', '-o', 'args='], { allowFail: true })).stdout;
}

// Home folders: root's and every user's.
export function homeDirs(platform = process.platform) {
  const mac = isMac(platform);
  const base = mac ? '/Users' : '/home';
  let names = [];
  try { names = fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'Shared').map((e) => e.name); } catch { /* none */ }
  return [mac ? '/var/root' : '/root', ...names.sort().map((n) => path.join(base, n))];
}

// Default project folders: /root/projects and /projects on Linux; on macOS each user's Projects / Developer / code
// folder that exists (case-insensitive disks: one entry per real folder).
export function defaultProjectRoots(platform = process.platform) {
  if (!isMac(platform)) return ['/root/projects', '/projects'];
  const seen = new Set(), out = [];
  for (const home of homeDirs(platform).filter((h) => h.startsWith('/Users/'))) {
    for (const n of ['Projects', 'Developer', 'Code', 'src', 'dev', 'GitHub']) {
      const p = path.join(home, n);
      let real;
      try { real = fs.realpathSync.native(p); if (!fs.statSync(real).isDirectory()) continue; } catch { continue; }
      if (seen.has(real.toLowerCase())) continue;
      seen.add(real.toLowerCase()); out.push(real);
    }
  }
  return out;
}
