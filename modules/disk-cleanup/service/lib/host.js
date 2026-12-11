// Host access for Disk cleanup: fixed programs run directly as root (started by hubd), never through a shell with
// user input; Docker through its API socket. Linux uses GNU tools and /proc; macOS BSD tools, ps/lsof and Node
// (lib/portable.js).
// Every delete goes through remove(), which only accepts a path strictly inside the folder a rule owns.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { duSizes, homeDirs, isMac, processArgs as allArgs, processes, realpathOrNull, removeOneFilesystem } from './portable.js';

const STD_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

// Never deleted, and never accepted as a rule's folder.
export const PROTECTED = new Set(['/', '/root', '/home', '/etc', '/usr', '/var', '/srv', '/opt', '/boot', '/bin', '/sbin',
  '/lib', '/lib64', '/proc', '/sys', '/dev', '/run', '/tmp', '/mnt', '/media', '/projects', '/root/projects', '/var/lib',
  '/var/lib/docker', '/var/lib/containerd', '/srv/media-data', '/var/www', '/var/log', '/var/cache',
  '/System', '/Library', '/Applications', '/Users', '/Users/Shared', '/private', '/private/var', '/private/tmp', '/Volumes', '/var/root']);
// A rule's folder may not be inside these (project code, databases, media, system files, Docker storage).
export const NO_GO = ['/root/projects', '/projects', '/srv', '/var/lib', '/var/www', '/etc', '/usr', '/boot', '/bin', '/sbin',
  '/lib', '/lib64', '/proc', '/sys', '/dev', '/run', '/root/.ssh', '/root/.config/cloudflare', '/root/.hermes/memories',
  '/root/.hermes/skills', '/root/.hermes/profiles', '/root/knowledge', '/root/backups', '/root/documents',
  // macOS system and app folders
  '/System', '/Applications', '/Library', '/private/etc', '/private/var/db', '/opt/homebrew', '/opt/admin-hub', '/Volumes'];
// Never inside a folder with one of these names (keys, agent memories, user documents and photos).
const NO_GO_NAMES = ['.ssh', '.gnupg', 'Documents', 'Desktop', 'Pictures', 'Photos Library.photoslibrary', 'Mail', 'Keychains'];

const inside = (p, dir) => dir === '/' ? p !== '/' : p.startsWith(dir + '/');

export function checkFolder(p) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || path.posix.normalize(p) !== p || p.endsWith('/')) return `"${p}" must be an absolute folder path`;
  if (p.split('/').length < 3) return `"${p}" is too close to / (needs at least two levels)`;
  if (PROTECTED.has(p)) return `"${p}" is protected`;
  const bad = NO_GO.find((d) => p === d || inside(p, d));
  if (bad) return `"${p}" is inside ${bad}, which Disk cleanup never touches`;
  const name = p.split('/').find((s) => NO_GO_NAMES.includes(s));
  if (name) return `"${p}" is inside a ${name} folder, which Disk cleanup never touches`;
  return null;
}

// Docker Engine / Docker Desktop's /var/run/docker.sock, else a user's Docker Desktop or Colima socket (macOS).
export function findDockerSocket(bases = ['/home', '/Users']) {
  const isSocket = (p) => { try { return fs.statSync(p).isSocket(); } catch { return false; } };
  const homes = bases.flatMap((b) => { try { return fs.readdirSync(b).map((n) => path.join(b, n)); } catch { return []; } });
  return ['/var/run/docker.sock', ...homes.flatMap((h) => [`${h}/.docker/run/docker.sock`, `${h}/.colima/default/docker.sock`])].find(isSocket) ?? '/var/run/docker.sock';
}

export function createHost({ socket = '/var/run/docker.sock', extraPath = '/root/.local/bin', mode = 'on', platform = process.platform } = {}) {
  const home = os.userInfo().homedir;
  const mac = isMac(platform);
  function exec(bin, args, { timeout = 15 * 60000, allowFail = false } = {}) {
    return new Promise((resolve, reject) => {
      execFile(bin, args, { env: { PATH: `${STD_PATH}:${mac ? '/opt/homebrew/sbin:/opt/homebrew/bin:' : ''}${extraPath}`, HOME: home, LANG: 'C.UTF-8' }, timeout, maxBuffer: 64 << 20 },
        (err, stdout, stderr) => {
          if (err && !allowFail) return reject(Object.assign(new Error((stderr || err.message).trim().split('\n').pop() || `${bin} failed`), { status: 502 }));
          resolve({ stdout, stderr, code: err ? (typeof err.code === 'number' ? err.code : 1) : 0 });
        });
    });
  }

  function docker(method, p, { timeout = 10 * 60000 } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: socket, path: p, method, timeout }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          if (res.statusCode >= 400) return reject(Object.assign(new Error(`Docker: ${(() => { try { return JSON.parse(body).message; } catch { return body || res.statusCode; } })()}`), { status: res.statusCode }));
          try { resolve(body ? JSON.parse(body) : null); } catch { resolve(body); }
        });
      });
      req.on('timeout', () => req.destroy(new Error('Docker API timed out')));
      req.on('error', (e) => reject(['ECONNREFUSED', 'ENOENT'].includes(e.code)
        ? Object.assign(new Error('Docker is not running (its socket does not answer)'), { status: 502 }) : e));
      req.end();
    });
  }

  // Allocated bytes per path, one du call (hardlinks inside the set count once). Missing paths are 0.
  const sizes = (paths) => duSizes(exec, paths, platform);
  const size = async (p) => (await sizes([p])).get(p);

  // Children of dir: { path, name, dir: bool, mtimeMs }. Empty when dir is missing.
  async function list(dir, pattern = '*') {
    if (mac) {
      // BSD find has no -printf: names from find (same -name matching), type and time from lstat.
      const { stdout } = await exec('find', [dir, '-mindepth', '1', '-maxdepth', '1', '-name', pattern, '-print0'], { allowFail: true });
      return stdout.split('\0').filter(Boolean).flatMap((p) => {
        try { const st = fs.lstatSync(p); return [{ path: p, name: path.posix.basename(p), dir: st.isDirectory(), link: st.isSymbolicLink(), mtimeMs: st.mtimeMs }]; } catch { return []; }
      });
    }
    const { stdout } = await exec('find', [dir, '-mindepth', '1', '-maxdepth', '1', '-name', pattern, '-printf', '%T@\t%y\t%p\\0'], { allowFail: true });
    return stdout.split('\0').filter(Boolean).map((r) => {
      const [t, y, ...rest] = r.split('\t');
      const p = rest.join('\t');
      return { path: p, name: path.posix.basename(p), dir: y === 'd', link: y === 'l', mtimeMs: Number(t) * 1000 };
    });
  }
  const exists = async (p) => (await exec('test', ['-e', p], { allowFail: true })).code === 0;
  const readText = async (p) => { const r = await exec('cat', ['--', p], { allowFail: true }); return r.code === 0 ? r.stdout : null; };
  const realpath = realpathOrNull;
  const homes = async () => homeDirs(platform);
  // Executables of running processes (host /proc), so a release or tool in use is never removed.
  async function runningExes() {
    if (mac) return (await processes(exec, platform)).map((p) => p.exe).filter((e) => e.startsWith('/'));
    const r = await exec('find', ['/proc', '-mindepth', '2', '-maxdepth', '2', '-name', 'exe', '-printf', '%l\\0'], { allowFail: true });
    return r.stdout.split('\0').filter(Boolean).map((p) => p.replace(/ \(deleted\)$/, ''));
  }
  // Working folders of running processes (PM2 apps, servers), so their node_modules are never offered.
  async function runningCwds() {
    if (mac) return (await processes(exec, platform)).map((p) => p.cwd).filter((c) => c.startsWith('/') && c !== '/');
    const r = await exec('find', ['/proc', '-mindepth', '2', '-maxdepth', '2', '-name', 'cwd', '-printf', '%l\\0'], { allowFail: true });
    return r.stdout.split('\0').filter(Boolean).map((p) => p.replace(/ \(deleted\)$/, ''));
  }
  // Command lines of all running processes as one string (to see whether a browser profile is open).
  const processArgs = () => allArgs(exec, platform);
  async function availBytes() {
    if (mode !== 'on') return 0; // no host access: freed space is not measured
    if (mac) { const { stdout } = await exec('df', ['-k', '/']); return Number(stdout.trim().split('\n').pop().split(/\s+/)[3]) * 1024; }
    const { stdout } = await exec('df', ['-B1', '--output=avail', '/']);
    return Number(stdout.trim().split('\n').pop());
  }

  // Delete p (file or folder). It must be strictly inside `within`, not protected and not reached through a symlink.
  async function remove(p, within) {
    if (typeof within !== 'string' || !path.isAbsolute(within) || path.posix.normalize(within) !== within || within.split('/').length < 3) throw new Error(`Refusing to delete inside ${within}`);
    if (typeof p !== 'string' || path.posix.normalize(p) !== p || !inside(p, within) || PROTECTED.has(p)) throw new Error(`Refusing to delete ${p}`);
    const real = await realpath(p);
    if (real === null) return false; // already gone
    if (real !== p) throw new Error(`Refusing to delete ${p}: it resolves to ${real}`);
    if (mac) removeOneFilesystem(p);
    else await exec('rm', ['-rf', '--one-file-system', '--', p]);
    return true;
  }
  async function truncate(p) { await exec('truncate', ['-s', '0', '--', p]); }

  return { mode, platform, exec, docker, sizes, size, list, exists, readText, realpath, homes, runningExes, runningCwds, processArgs, availBytes, remove, truncate };
}
